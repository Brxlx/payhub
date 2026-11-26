# PRD — Transactional Outbox + primeiro consumer real (`notifications.order-placed`) com retry e DLQ

## Contexto

`prds/rabbitmq-infra-wiring.md` deixou a mensageria publicando de ponta a
ponta (`MakeOrderUseCase`/`CancelOrderUseCase` → `Queue.publish()` →
`RabbitMqQueueGateway` → broker real), mas com duas lacunas conhecidas e
documentadas:

1. **Sem outbox**: o use case publica direto, dentro da própria chamada
   HTTP. Se `queue.publish()` for lento ou o broker estiver instável, a
   request do cliente espera por isso — exatamente o acoplamento que
   mensageria deveria evitar. Pior: se o processo cair entre persistir o
   pedido e publicar, o evento se perde (gap aceito em
   `prds/publish-order-domain-events.md`).
2. **Sem consumer**: `orders.events` não tem nenhuma fila vinculada. Um
   topic exchange sem binding descarta a mensagem — a publicação
   "funciona" no código, mas nada a recebe de fato (ver Status de
   `prds/rabbitmq-infra-wiring.md`).

Escopo deste PRD: fechar as duas lacunas, implementando o padrão
Transactional Outbox (README, seção 8.3) de ponta a ponta — tabela
`outbox_events`, gravação atômica na mesma transação do agregado, e um
worker de polling separado que lê a outbox e publica — mais o primeiro
consumer real (`notifications.order-placed`), com idempotência, retry
limitado e DLQ (README, seção 8.1 e 8.4).

**Decisões confirmadas com o usuário** (ver seção "Decisões técnicas"
para o detalhe de cada uma):

- O use case deixa de chamar `Queue`/`Logger` diretamente — volta a só
  persistir. Quem publica é o worker da outbox.
- O worker é um loop simples (`setInterval` num provider Nest), sem nova
  dependência de scheduling.
- O primeiro consumer é um stub de infra (idempotência + log) — não
  existe ainda nenhum bounded context de notificações para chamar.
- Falha no consumer tem retry limitado (com delay) antes de cair na DLQ
  definitiva (`orders.events.dlq`, já nomeada no README).

## Fora de escopo (explicitamente)

- **Segundo/terceiro consumer** (`analytics.order-placed`,
  `notifications.order-cancelled`). O objetivo aqui é validar a
  topologia (outbox → publish → broker → consume → ack/nack → DLQ) uma
  vez, de ponta a ponta; replicar o padrão para as outras filas do
  README (seção 8.1) é mecânico e fica para quando esses bounded
  contexts existirem de fato.
- **Bounded context de Notifications de verdade** (enviar e-mail/push).
  O consumer deste PRD só prova a entrega — a ação de negócio é um
  stub (log). Ver "Decisões técnicas", item 5.
- **Alertas/operação sobre a outbox ou a DLQ** (dashboard, alerta de
  linha presa, reprocessamento manual da DLQ). As colunas de
  observabilidade (`attempts`, `lastError`) existem para permitir isso
  depois, via query manual — nenhuma ferramenta é construída agora.
- **Escala horizontal do worker** (múltiplas réplicas da aplicação
  disputando a mesma outbox). `docker-compose.yml` só sobe um serviço
  `app`. O `SELECT ... FOR UPDATE SKIP LOCKED` usado para reivindicar
  linhas é adicionado por ser barato e correto mesmo hoje (protege
  contra dois ciclos do próprio worker se sobrepondo), mas a transação
  do worker fica aberta durante a chamada de rede ao broker — aceitável
  no volume/escala atual, não o ideal para múltiplas réplicas. Ver "Em
  aberto".
- **Testes de integração reais (Testcontainers + RabbitMQ)**: continua
  não existindo devDependency de Testcontainers no projeto (ver PRD
  anterior). Este PRD cobre testes unitários com fakes/mocks.
- **Health check do RabbitMQ/outbox** (`@nestjs/terminus`): fora de
  escopo de mensageria em si (já listado como "Em aberto" no PRD
  anterior).

## Decisões técnicas

### 1. O use case volta a só persistir — publish sai do caminho da request

Hoje `MakeOrderUseCase`/`CancelOrderUseCase` recebem `queue: Queue` e
`logger: Logger` no construtor e, em `persistOrder`, capturam
`order.domainEvents` **antes** de `ordersRepository.create()/update()`
(porque o repositório limpa o array como efeito colateral — ver
"Armadilha de ordenação" em `prds/publish-order-domain-events.md`) e
publicam depois.

Com a outbox, é o **repositório** quem grava os eventos pendentes (não
mais quem os publica — só grava na tabela, dentro da própria transação
que já está aberta para salvar o agregado). Isso elimina a necessidade
do use case capturar/repassar nada:

- [x] `MakeOrderUseCase`/`CancelOrderUseCase` voltam a ter construtor com
      só `ordersRepository: OrdersRepository` — removendo `queue`/
      `logger`.
- [x] `persistOrder`/trecho equivalente em `CancelOrderUseCase` voltam a
      ser só `await this.ordersRepository.create(order)` /
      `await this.orderRepository.update(order)`, sem capturar
      `domainEvents` nem chamar `publishDomainEvents`.
- [x] `MakeOrderService`/`CancelOrderService` (`*.service.ts`) voltam a
      só repassar `ordersRepository` ao `super()`.
- [x] `order.module.ts` não precisa mais importar `MessagingModule`
      (nenhum provider do módulo `Order` depende de `Queue`/`Logger`
      agora).

Isso é exatamente o que garante **não bloquear a chamada HTTP esperando
a mensagem ser enviada ou consumida**: o único custo que a request paga
é uma linha a mais de `INSERT` na mesma transação local que já ia
acontecer — nenhuma chamada de rede ao broker entra no caminho da
request.

### 2. Remoção de código morto: port `Logger`, `NestLoggerAdapter`, `publishDomainEvents`

O port `Logger` (`src/domain/application/shared/gateways/logger.ts`)
existe, pelo seu próprio JSDoc, só para "uma falha ao publicar um domain
event na Queue" — o exato mecanismo que a decisão acima aposenta. Depois
desta mudança, nada no projeto chama `Logger`/`NestLoggerAdapter`.
Seguindo o mesmo YAGNI já declarado no port ("se essa necessidade
aparecer, adicionar then"), a decisão simétrica é remover agora que a
necessidade desapareceu, em vez de manter um port órfão:

- [x] Remove `src/domain/application/shared/gateways/logger.ts`.
- [x] Remove `src/infra/logging/` (adapter + spec).
- [x] Remove `test/gateways/fake-logger.ts`.
- [x] Remove `src/domain/application/shared/events/publish-domain-events.ts`
      (+ spec) — função não tem mais chamador depois da mudança 1.
- [x] `MessagingModule` deixa de registrar o binding `LoggerPort`.

O worker e o consumer novos (ver itens 3 e 5) usam o `Logger` do próprio
NestJS via `prefixedLogger` — o mesmo padrão já usado por
`DrizzleService`/`App` — e não o port de domínio: eles são infra pura
(não é código de use case), então não precisam da abstração que o port
existe para fornecer.

### 3. Tabela `outbox_events`

Novo schema `src/infra/database/drizzle/schemas/outbox-event.schema.ts`:

```ts
export const outboxEvents = pgTable('outbox_events', {
  id: text('id').primaryKey(), // reaproveitado como messageId na publicação (ver item 4)
  aggregateType: varchar('aggregate_type', { length: 100 }).notNull(),
  aggregateId: text('aggregate_id').notNull(),
  eventType: varchar('event_type', { length: 100 }).notNull(), // routing key
  exchange: varchar('exchange', { length: 100 }).notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
});
```

`attempts`/`lastAttemptAt`/`lastError` não existiam no esboço do README
(seção 6.2) — adicionados aqui para dar visibilidade mínima sobre uma
linha que está falhando repetidamente, sem exigir nenhuma ferramenta de
alerta (consulta manual: `SELECT * FROM outbox_events WHERE
processed_at IS NULL AND attempts > 0 ORDER BY attempts DESC`).

### 4. `OutboxEventMapper` + `DrizzleOrdersRepository` grava a outbox na própria transação

- [x] `src/infra/database/drizzle/mappers/outbox-event.mapper.ts`:
      `OutboxEventMapper.toPersistence(events: readonly DomainEvent[],
      aggregateType: string, exchange: string): OutboxEventInsert[]` —
      função pura, um `DomainEvent` vira uma linha (`id = new
      ID().toValue()`, `aggregateId = event.getAggregateId().toValue()`,
      `eventType = event.eventName`, `payload = event.toPayload()`).
      Extraído como mapper isolado (em vez de inline no repositório)
      justamente para ter cobertura de teste unitário sem precisar de
      banco — mesmo motivo de existir `OrderMapper`.
- [x] `DrizzleOrdersRepository.create`/`update`: capturam
      `[...order.domainEvents]` **no início do método, antes de
      qualquer coisa** (o array só é limpo depois, pela chamada a
      `DomainEvents.dispatchEventsForAggregate` no fim do método — isso
      já é verdade hoje, só não estava sendo aproveitado), e inserem
      `OutboxEventMapper.toPersistence(pendingEvents, 'Order',
      ORDERS_EXCHANGE)` via `tx.insert(outboxEvents).values(...)`
      **dentro da mesma transação** que já grava `orders`/`order_items`.
      Resolve o `TODO` já existente em `create()` e adiciona o
      equivalente (antes ausente) em `update()`.
  - Nenhuma mudança de assinatura em `OrdersRepository` (o port): a
    captura acontece inteiramente dentro da implementação Drizzle,
    porque o port já garante (JSDoc existente) que `order.domainEvents`
    ainda está populado no momento da chamada.
- [x] `InMemoryOrdersRepository` (double de teste) ganha um array público
      `outboxEvents: OutboxEventInsert[]`, preenchido com a mesma lógica
      (via `OutboxEventMapper`), para specs de use case continuarem
      conseguindo afirmar "o evento foi registrado para publicação" sem
      precisar de `FakeQueue`.

Isso também fecha a observação feita no Status do PRD anterior: o JSDoc
de `QueueMessage.messageId` dizia que quem publica deveria reaproveitar
"o id da linha de origem" — agora existe de fato uma linha de origem
(`outbox_events.id`), e o worker (item 6) usa exatamente esse id como
`messageId`.

### 5. Tabela `consumed_messages` (idempotência + contagem de tentativas do consumer)

README seção 8.4 pede uma tabela "`processed_messages` ou similar" para
idempotência do lado consumidor. Em vez de duas tabelas separadas (uma
para idempotência, outra para contar tentativas — necessário para o
retry limitado do item 7), uma tabela única cobre os dois propósitos:

```ts
// src/infra/database/drizzle/schemas/consumed-message.schema.ts
export const consumedMessages = pgTable(
  'consumed_messages',
  {
    queueName: text('queue_name').notNull(),
    messageId: text('message_id').notNull(),
    attempts: integer('attempts').notNull().default(0),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (table) => [primaryKey({ columns: [table.queueName, table.messageId] })],
);
```

`processedAt` preenchido = idempotência (mensagem já processada com
sucesso, entrega repetida é só confirmada sem reprocessar).
`attempts`/`lastError` = base para a decisão de retry vs. DLQ do item 7.

### 6. `OutboxDispatcherService` — worker de polling

Novo diretório `src/infra/messaging/outbox/`.

- [x] `outbox-events.repository.ts`: classe abstrata (seam de DI/teste,
      não é port de domínio — é só a mesma técnica de `OrdersRepository`
      aplicada a uma necessidade de infra) com `claimPending(batchSize):
      Promise<OutboxEventRow[]>`, `markProcessed(id): Promise<void>`,
      `recordFailure(id, error): Promise<void>`.
- [x] `src/infra/database/drizzle/repositories/drizzle-outbox-events.repository.ts`:
      implementação. `claimPending` roda `SELECT ... FROM outbox_events
      WHERE processed_at IS NULL ORDER BY created_at ASC LIMIT
      :batchSize FOR UPDATE SKIP LOCKED` dentro de uma transação que
      **permanece aberta** enquanto o worker publica cada linha (ver
      "Fora de escopo" sobre o trade-off de não liberar a trava antes de
      falar com o broker). Sintaxe confirmada contra os tipos de
      `drizzle-orm@0.45.4` instalados: `.for('update', { skipLocked:
      true })` (ver `pg-core/query-builders/select.types.d.ts`,
      `LockStrength`/`LockConfig`). O incremento de `attempts` no claim
      usa `sql\`${outboxEvents.attempts} + 1\`` (nunca "lê e soma em
      memória") para incrementar cada linha do lote a partir do próprio
      valor dela.
- [x] `outbox-dispatcher.service.ts`: `OutboxDispatcherService implements
      OnModuleInit, OnModuleDestroy`, injeta `OutboxEventsRepository` +
      `Queue` (+ `EnvService`, para o `prefixedLogger` seguir o mesmo
      padrão de `DrizzleService`/`App`).
  - `onModuleInit`: `setInterval(() => void this.run(), OUTBOX_POLL_INTERVAL_MS)`.
  - `onModuleDestroy`: `clearInterval`.
  - `run()`: guard `isRunning` (ignora o tick se o ciclo anterior ainda
    não terminou — proteção contra sobreposição mesmo numa única
    instância, se um lote demorar mais que o intervalo). Reivindica até
    `OUTBOX_BATCH_SIZE` linhas via `claimPending`, publica cada uma
    sequencialmente (nunca `Promise.all` — mesma razão de
    `publishDomainEvents` original: ordem causal), chama
    `markProcessed`/`recordFailure` por linha. Nunca propaga erro de uma
    linha para as seguintes do lote, nem para fora de `run()`.
- [x] `src/core/consts/messaging.consts.ts` ganha `OUTBOX_POLL_INTERVAL_MS`
      (1000) e `OUTBOX_BATCH_SIZE` (50).

### 7. `OrderPlacedNotificationConsumer` + contrato de rejeição permanente no port `Queue`

Novo diretório `src/infra/messaging/consumers/`.

O port `Queue.consume(queueName, handler)` não expõe metadados do AMQP
(`x-death`, contagem de redelivery) — de propósito, para continuar
broker-agnóstico. A contagem de tentativas, então, vive em
`consumed_messages` (item 5), não em cabeçalhos do broker. Para o
handler conseguir dizer "não adianta tentar de novo, manda pra DLQ" sem
vazar conceito de AMQP para fora do adapter, o port ganha um contrato
novo, mínimo:

- [x] Novo `src/domain/application/shared/errors/queue-message-rejected.error.ts`:
      `QueueMessageRejectedError extends Error` — "rejeição permanente,
      não tentar de novo".
- [x] JSDoc de `Queue.consume` (`queue.ts`) documenta o contrato: handler
      que lança `QueueMessageRejectedError` → implementação **não deve
      fazer requeue** (vai para a DLQ, se a fila tiver uma configurada).
      Qualquer outro erro lançado → falha transitória, requeue padrão.
- [x] `RabbitMqQueueGateway.consume`: **implementado via o mecanismo de
      retorno `Nack` do `@golevelup/nestjs-rabbitmq@9.1.2`** (não via um
      `errorHandler` customizado, como o rascunho original deste PRD
      previa) — descoberto ao ler os `.d.ts` instalados
      (`lib/amqp/handlerResponses.d.ts`): o callback passado a
      `createSubscriber` pode resolver com `SubscribeResponse = Nack |
      undefined | void`. O callback agora captura qualquer erro do
      `handler` num `try/catch` interno e retorna `new Nack(false)`
      para `QueueMessageRejectedError` (nack sem requeue) ou `new
      Nack(true)` para qualquer outro erro (nack com requeue) — nunca
      deixa a promise rejeitar para fora do `createSubscriber`, o que
      evitaria essa diferenciação (o comportamento default da lib para
      uma promise rejeitada não distingue rejeição permanente de falha
      transitória). O contrato observável é idêntico ao originalmente
      especificado (permanente → sem requeue → DLQ; transitório →
      requeue), só a técnica de implementação mudou para a mais
      idiomática da versão instalada da lib. Também passa
      `createQueueIfNotExists: false`: a topologia da fila (incluindo o
      `deadLetterExchange`) agora é declarada de forma centralizada em
      `MessagingModule` (item 8) — deixar o `createSubscriber` tentar
      reafirmar a fila com argumentos diferentes causaria
      `PRECONDITION_FAILED` do RabbitMQ.

`order-placed-notification.consumer.ts`:

- [x] `OrderPlacedNotificationConsumer implements OnModuleInit`, injeta
      `Queue` + `ConsumedMessagesRepository` (+ `EnvService`, mesmo
      padrão de logging do item 6).
- [x] `onModuleInit`: `this.queue.consume(NOTIFICATION_QUEUES.ORDER_PLACED, this.handle.bind(this))`.
- [x] `handle(message: QueueMessage)` — implementado com uma correção em
      relação ao desenho original deste PRD: `recordAttempt` é chamado
      **uma única vez por entrega, depois de tentar a ação** (nunca
      antes + de novo depois, o que contaria a mesma entrega duas
      vezes). Fluxo final:
  1. Busca a linha em `consumed_messages` para `(queueName, messageId)`.
     Se `processedAt` já preenchido → retorna (idempotente).
  2. Executa a ação de negócio (stub — item abaixo), capturando um
     eventual erro sem relançar ainda.
  3. Chama `recordAttempt(queueName, messageId, errorMessage?)` — upsert
     atômico que incrementa `attempts` e, se houve erro, grava
     `lastError`. Isso garante que a linha sempre existe ao final,
     inclusive quando a primeira tentativa já teve sucesso.
  4. Sem erro: marca `processedAt`, retorna.
  5. Com erro:
     - `attempts < MAX_CONSUME_ATTEMPTS`: espera `CONSUME_QUEUE_TIMEOUT`
       ms e relança o erro original (→ requeue).
     - `attempts >= MAX_CONSUME_ATTEMPTS`: lança
       `QueueMessageRejectedError` sem esperar o delay (→ nack sem
       requeue → DLQ).
- [x] Ação de negócio (stub, ver "Fora de escopo" item 2): só loga via
      `prefixedLogger` (infra, não o port `Logger` removido) com
      `payload.orderId`/`payload.customerId`. Nenhuma regra de negócio
      real de notificação é implementada.
- [x] `src/core/consts/messaging.consts.ts` ganha
      `NOTIFICATION_QUEUES = { ORDER_PLACED: 'notifications.order-placed' } as const`.
- [x] `src/core/consts/queue.consts.ts`: `MAX_CONSUME_ATTEMPTS`/
      `CONSUME_QUEUE_TIMEOUT` ganham JSDoc fixando o significado
      decidido aqui (tentativas de processamento antes da rejeição
      permanente / delay em ms entre tentativas).

### 8. Topologia declarada em `MessagingModule`: fila + DLX/DLQ

`RabbitMQModule.forRootAsync` ganha, além da exchange `orders.events`
já existente:

```
orders.events (topic, já existe)
 └── routing key: order.placed → queue: notifications.order-placed
       options: { deadLetterExchange: 'orders.events.dlx' }

orders.events.dlx (fanout, novo)
 └── queue: orders.events.dlq (novo)
```

Sem fila/exchange de retry intermediária: o delay entre tentativas é
responsabilidade do consumer (item 7, `await delay(CONSUME_QUEUE_TIMEOUT)`
antes de relançar), não da topologia do broker — evita uma fila+exchange
extra só para TTL, ao custo de manter o canal daquele consumer ocupado
durante a espera (aceitável no volume atual, ver "Em aberto").

- [x] `ORDERS_EXCHANGE`/`ORDER_ROUTING_KEYS` continuam como estão.
      Novas consts em `messaging.consts.ts`: `ORDERS_DLX =
      'orders.events.dlx'`, `ORDERS_DLQ = 'orders.events.dlq'`.
- [x] `messaging.module.ts`: `exchanges` ganha `{ name: ORDERS_DLX, type:
      'fanout' }`. Novo `queues`: declara `notifications.order-placed`
      (durable, bind em `ORDERS_EXCHANGE`/`ORDER_ROUTING_KEYS.PLACED`,
      `options.deadLetterExchange: ORDERS_DLX` — campo de topo amigável
      de `Options.AssertQueue`, confirmado contra `@types/amqplib@0.10.8`,
      não `arguments['x-dead-letter-exchange']`) e `orders.events.dlq`
      (durable, bind em `ORDERS_DLX` com routing key vazia — fanout
      ignora routing key).
- [x] `messaging.module.ts` registra como providers:
      `OutboxEventsRepository`/`DrizzleOutboxEventsRepository`,
      `OutboxDispatcherService`, `ConsumedMessagesRepository`/
      `DrizzleConsumedMessagesRepository`, `OrderPlacedNotificationConsumer`.
      Importa `DatabaseModule` (os dois novos repositórios Drizzle
      precisam de `DrizzleService`).
- [x] `src/infra/app.module.ts` importa `MessagingModule` diretamente
      (antes só chegava via `OrderModule`, que depois deste PRD não
      depende mais dele — sem isso, o worker/consumer nunca seriam
      instanciados).

## Escopo (checklist)

- [x] `MakeOrderUseCase`/`CancelOrderUseCase` sem `Queue`/`Logger`;
      `persistOrder` só persiste.
- [x] `MakeOrderService`/`CancelOrderService` sem `queue`/`logger`;
      `order.module.ts` sem `MessagingModule`.
- [x] Removidos (movidos para `_deprecated/`, ver nota abaixo): port
      `Logger`, `NestLoggerAdapter` (+spec), `FakeLogger`,
      `publishDomainEvents` (+spec).
- [x] Schema `outbox_events` (migração pendente — ver "Status").
- [x] Schema `consumed_messages` (migração pendente — ver "Status").
- [x] `OutboxEventMapper` (+spec).
- [x] `DrizzleOrdersRepository.create`/`update` gravam outbox na mesma
      transação; `TODO` resolvido.
- [x] `InMemoryOrdersRepository` ganha `outboxEvents` para specs de use
      case.
- [x] `OutboxEventsRepository` (abstrato) + `DrizzleOutboxEventsRepository`.
- [x] `OutboxDispatcherService` (+spec) com fake repository.
- [x] `QueueMessageRejectedError`; `Queue.consume` JSDoc atualizado.
- [x] `RabbitMqQueueGateway.consume`: retorno `Nack` (nack com/sem
      requeue) + `createQueueIfNotExists: false` (+testes novos no spec
      existente).
- [x] `ConsumedMessagesRepository` (abstrato) + `DrizzleConsumedMessagesRepository`.
- [x] `OrderPlacedNotificationConsumer` (+spec) com fakes.
- [x] `MessagingModule`: exchange `orders.events.dlx` + filas
      `notifications.order-placed`/`orders.events.dlq` declaradas;
      novos providers registrados; importa `DatabaseModule`.
- [x] `app.module.ts` importa `MessagingModule`.
- [x] Novas consts em `messaging.consts.ts`/`queue.consts.ts` (ver itens
      6, 7 e 8).

## Requisitos funcionais

### `OutboxEventMapper.toPersistence`

- [x] Um `DomainEvent` → uma linha (`id` novo, `aggregateId` de
      `event.getAggregateId()`, `eventType` de `event.eventName`,
      `payload` de `event.toPayload()`, `exchange`/`aggregateType`
      recebidos como parâmetro, não deduzidos do evento).
- [x] Lista vazia → lista vazia (sem erro, sem insert).

### `DrizzleOrdersRepository.create`/`update`

- [x] Captura `order.domainEvents` antes de qualquer `await` (ordem:
      capturar → transação com insert do agregado + insert da outbox →
      `DomainEvents.dispatchEventsForAggregate`, como hoje).
- [x] Nenhuma linha em `outbox_events` é gravada se a transação do
      agregado falhar (mesma transação — atomicidade garantida pelo
      Postgres, não por lógica da aplicação).
- [x] Pedido sem eventos pendentes: nenhum insert na outbox (guard
      `if (outboxRows.length > 0)`).

### `OutboxDispatcherService.run`

- [x] Não inicia um novo ciclo enquanto o anterior não terminou.
- [x] Publica as linhas reivindicadas em ordem, sequencialmente.
- [x] Linha publicada com sucesso: `markProcessed`, `messageId` enviado
      ao `Queue.publish` é o `id` da própria linha da outbox.
- [x] Linha que falha ao publicar: `recordFailure` (grava
      `lastError`; `attempts`/`lastAttemptAt` já foram atualizados pelo
      próprio `claimPending`), segue para a próxima linha do lote —
      nunca aborta o lote inteiro por uma falha.
- [x] Uma falha de publish nunca lança para fora de `run()` (worker
      continua rodando no próximo tick mesmo se o broker estiver fora
      do ar agora).

### `OrderPlacedNotificationConsumer.handle`

- [x] `messageId` já com `processedAt` em `consumed_messages`: retorna
      sem reprocessar (idempotência) e sem incrementar `attempts`.
- [x] Primeira falha (`attempts` chega a 1, `< MAX_CONSUME_ATTEMPTS`):
      espera `CONSUME_QUEUE_TIMEOUT`, relança o erro original (não
      `QueueMessageRejectedError`).
- [x] Falha na última tentativa permitida (`attempts === MAX_CONSUME_ATTEMPTS`):
      lança `QueueMessageRejectedError`, não espera o delay.
- [x] Sucesso em qualquer tentativa (inclusive depois de falhas
      anteriores): marca `processedAt`, não lança.

### `RabbitMqQueueGateway.consume`

- [x] Handler que lança `QueueMessageRejectedError`: callback do
      `createSubscriber` retorna `new Nack(false)` (sem requeue).
- [x] Handler que lança qualquer outro erro: retorna `new Nack(true)`
      (com requeue).
- [x] `createSubscriber` é chamado com `createQueueIfNotExists: false`.

## Impacto em testes existentes

- [x] `make-order-use-case.spec.ts`/`cancel-order-use-case.spec.ts`:
      removido `FakeQueue`/`FakeLogger` do `beforeEach` e do construtor
      do `sut`. Os testes "should publish..."/"should still return
      right() even when publishing fails" foram removidos e
      substituídos por testes equivalentes contra
      `inMemoryOrdersRepository.outboxEvents` (ver "Novos testes"). O
      teste de regressão da "armadilha de ordenação" continua
      existindo, verificando `outboxEvents` em vez de
      `fakeQueue.publishedMessages`.
- [x] `rabbitmq-queue.gateway.spec.ts`: testes de `publish` continuam
      valendo sem mudança. Testes de `consume` existentes ajustados
      para `createQueueIfNotExists: false` na asserção de
      `toHaveBeenCalledWith`.
- [x] Nenhum teste de `Order.place()`/`Order.cancel()` (camada de
      entidade) muda — eles nunca souberam de `Queue`/`Logger`.

## Novos testes

- [x] `outbox-event.mapper.spec.ts`: mapeia eventos para linhas
      corretamente; lista vazia não quebra; preserva ordem; gera id
      válido por linha.
- [x] `outbox-dispatcher.service.spec.ts`: usando `FakeOutboxEventsRepository`
      (novo double) + `FakeQueue` — publica em ordem, marca
      sucesso/falha por linha corretamente, não aborta o lote numa
      falha no meio, não inicia um segundo `run()` sobreposto, no-op
      sem linhas pendentes.
- [x] `order-placed-notification.consumer.spec.ts`: usando `FakeQueue.deliverTo`
      + `FakeConsumedMessagesRepository` (novo double) — registro no
      `onModuleInit`, idempotência, retry com delay antes de
      `MAX_CONSUME_ATTEMPTS`, `QueueMessageRejectedError` na última
      tentativa.
- [x] `make-order-use-case.spec.ts`/`cancel-order-use-case.spec.ts`:
      novos casos gravando um evento pendente na outbox (via
      `inMemoryOrdersRepository.outboxEvents`) com `aggregateType`/
      `eventType`/`payload` corretos, substituindo os antigos testes de
      publish direto.
- [x] `rabbitmq-queue.gateway.spec.ts`: três novos casos em `consume` —
      ack (`undefined`) em sucesso, `Nack(false)` para
      `QueueMessageRejectedError`, `Nack(true)` para qualquer outro
      erro.

## Arquivos envolvidos

### Domínio (criados)

- `src/domain/application/shared/errors/queue-message-rejected.error.ts`

### Domínio (alterados)

- `src/domain/application/Order/use-cases/make-order-use-case.ts`
- `src/domain/application/Order/use-cases/cancel-order-use-case.ts`
- `src/domain/application/shared/gateways/queue.ts` (JSDoc de `consume`)

### Domínio (removidos — movidos para `_deprecated/`)

- `src/domain/application/shared/gateways/logger.ts`
- `src/domain/application/shared/events/publish-domain-events.ts` (+ spec)

### Infra (criados)

- `src/infra/database/drizzle/schemas/outbox-event.schema.ts`
- `src/infra/database/drizzle/schemas/consumed-message.schema.ts`
- `src/infra/database/drizzle/mappers/outbox-event.mapper.ts` (+ spec)
- `src/infra/database/drizzle/repositories/drizzle-outbox-events.repository.ts`
- `src/infra/database/drizzle/repositories/drizzle-consumed-messages.repository.ts`
- `src/infra/messaging/outbox/outbox-events.repository.ts`
- `src/infra/messaging/outbox/outbox-dispatcher.service.ts` (+ spec)
- `src/infra/messaging/consumed-messages/consumed-messages.repository.ts`
- `src/infra/messaging/consumers/order-placed-notification.consumer.ts` (+ spec)

### Infra (alterados)

- `src/infra/database/drizzle/schemas/index.ts` (registra os 2 novos schemas)
- `src/infra/database/drizzle/repositories/drizzle-orders.repository.ts`
- `src/infra/messaging/messaging.module.ts`
- `src/infra/messaging/rabbitmq-queue.gateway.ts` (+ spec)
- `src/infra/http/modules/Order/order.module.ts`
- `src/infra/http/modules/Order/make-order.service.ts`
- `src/infra/http/modules/Order/cancel-order.service.ts`
- `src/infra/app.module.ts`
- `src/core/consts/messaging.consts.ts`
- `src/core/consts/queue.consts.ts`

### Infra (removidos — movidos para `_deprecated/`)

- `src/infra/logging/` (`nest-logger.adapter.ts` + spec)

### Testes (criados)

- `test/repositories/fake-outbox-events-repository.ts`
- `test/repositories/fake-consumed-messages-repository.ts`

### Testes (alterados)

- `test/repositories/in-memory-orders-repository.ts` (+ `outboxEvents`)
- `src/domain/application/Order/use-cases/make-order-use-case.spec.ts`
- `src/domain/application/Order/use-cases/cancel-order-use-case.spec.ts`
- `src/infra/messaging/rabbitmq-queue.gateway.spec.ts`

### Testes (removidos — movidos para `_deprecated/`)

- `test/gateways/fake-logger.ts` (+ spec)
- `src/infra/logging/nest-logger.adapter.spec.ts`

### Já prontos, sem alteração

- `src/domain/application/shared/errors/queue.error.ts`
- `test/gateways/fake-queue.ts` (já tinha `deliverTo`/`setPublishFailure`
  pensados exatamente para este cenário)
- `test/factories/make-queue-message.ts`
- `docker-compose.yml` (`rabbitmq:4-management` já suporta fanout/DLX
  sem configuração extra)

## Status

Implementado em código em 2026-11-24, nesta sessão (sem acesso a shell
no dispositivo do usuário — ver ressalvas abaixo). Todos os itens de
"Decisões técnicas", "Escopo", "Requisitos funcionais", "Impacto em
testes existentes" e "Novos testes" foram escritos em
`src/domain/...`, `src/infra/...` e `test/...` conforme descrito acima.

Duas ressalvas importantes, pela falta de shell/terminal nesta sessão:

1. **Migração do banco não foi gerada.** Os dois novos schemas
   (`outbox-event.schema.ts`, `consumed-message.schema.ts`) existem em
   TypeScript e estão registrados em `schemas/index.ts`, mas a migração
   SQL real (e os arquivos `meta/_journal.json`/`meta/NNNN_snapshot.json`
   que o `drizzle-kit` mantém) **precisam ser gerados rodando
   `pnpm db:generate` localmente** antes de aplicar em qualquer
   ambiente. Não tentei escrever esse SQL à mão para não arriscar
   corromper o estado de diffing do `drizzle-kit`.
2. **Suíte de testes não foi executada.** Todo o código (incluindo os
   specs novos/alterados) foi revisado manualmente (tipos, imports,
   assinaturas), mas **`pnpm test` precisa ser rodado localmente** para
   confirmar que tudo compila e passa — nenhuma ferramenta de execução
   esteve disponível nesta sessão.

Além disso, dois ajustes em relação ao texto original deste PRD (ambos
documentados inline nos itens 7 acima, mas repetidos aqui por
visibilidade):

- `RabbitMqQueueGateway.consume` usa o retorno `Nack` do
  `createSubscriber` (`@golevelup/nestjs-rabbitmq@9.1.2`), não um
  `errorHandler` customizado — mesmo contrato observável, implementação
  mais idiomática para a versão instalada da lib.
- `OrderPlacedNotificationConsumer.handle` chama `recordAttempt` uma
  única vez por entrega (depois de tentar a ação), não duas — evita
  contar a mesma tentativa duas vezes e garante que a linha de
  `consumed_messages` sempre existe, mesmo quando a primeira tentativa
  já tem sucesso.

Arquivos órfãos (Logger/NestLoggerAdapter/FakeLogger/publishDomainEvents)
foram movidos para `_deprecated/` na raiz do projeto, em vez de
apagados — esta sessão não tem uma ferramenta de exclusão de arquivos
no dispositivo do usuário. `_deprecated/README.md` explica o porquê e
confirma que nada mais importa esses arquivos; a pasta pode ser apagada
com segurança.

## Em aberto (fora deste PRD)

- [ ] Segundo/terceiro consumer (`analytics.order-placed`,
      `notifications.order-cancelled`) — mecânico depois que a topologia
      deste PRD existir; cada um precisa de sua própria fila (e pode
      compartilhar a mesma `orders.events.dlx`/`orders.events.dlq`).
- [ ] Bounded context de Notifications real (ação de negócio de
      verdade no lugar do stub de log).
- [ ] Escala horizontal do worker da outbox: trocar "reivindicar e
      processar dentro da mesma transação" por um padrão de duas fases
      (reivindicar com timestamp de lock, liberar a transação, publicar,
      depois marcar processado) se a aplicação passar a rodar em mais de
      uma réplica.
- [ ] Delay de retry do consumer hoje é um `await` dentro do próprio
      handler (ocupa o canal daquele consumer durante a espera). Se o
      volume de mensagens crescer, avaliar uma fila de retry com TTL
      (sem bloquear o canal) em vez do delay in-process.
- [ ] Reprocessamento manual de mensagens em `orders.events.dlq` —
      hoje é só uma fila de "estacionamento"; não há endpoint/ferramenta
      para inspecionar ou reenviar.
- [ ] Alertas sobre outbox/consumed_messages com `attempts` alto —
      hoje só dá pra saber via query manual.
- [ ] Health check do RabbitMQ (`@nestjs/terminus`) — já listado como
      pendente desde o PRD anterior.
- [ ] Rodar `pnpm db:generate` e `pnpm test` localmente (ver "Status").
