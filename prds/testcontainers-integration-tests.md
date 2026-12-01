# PRD — Testes de integração reais (Testcontainers: Postgres + RabbitMQ)

## Contexto

Os dois PRDs de mensageria (`rabbitmq-infra-wiring.md`,
`outbox-and-order-placed-consumer.md`) implementaram outbox + worker +
primeiro consumer com DLQ, mas **toda** a cobertura de teste até aqui é
unitária, contra fakes/mocks (`FakeQueue`, `InMemoryOrdersRepository`,
`FakeOutboxEventsRepository`, `FakeConsumedMessagesRepository`, mock de
`AmqpConnection`). Isso prova a lógica de cada peça isoladamente, mas
nunca provou:

- Que a sintaxe `.for('update', { skipLocked: true })` do
  `DrizzleOutboxEventsRepository` realmente compila para SQL válido e
  tem o comportamento de concorrência esperado contra um Postgres de
  verdade.
- Que `DrizzleOrdersRepository.create`/`update` realmente grava
  `orders`/`order_items`/`outbox_events` na MESMA transação (atomicidade
  de verdade, não simulada por um `Map` em memória).
- Que a topologia declarada em `MessagingModule` (exchange `orders.events`,
  DLX `orders.events.dlx`, filas `notifications.order-placed`/
  `orders.events.dlq`, `deadLetterExchange` via `options.deadLetterExchange`)
  é aceita pelo RabbitMQ e cria os bindings esperados.
- Que o retorno `Nack(false)`/`Nack(true)` do `RabbitMqQueueGateway.consume`
  realmente resulta em "vai pra DLQ" / "é redelivered" num broker real —
  isso depende de comportamento do `@golevelup/nestjs-rabbitmq` e do
  próprio RabbitMQ que nenhum mock reproduz fielmente.
- Que as migrações já geradas (`0000_create-orders.sql`,
  `0001_create-outbox-events-and-consumed-message.sql`) de fato criam um
  schema compatível com o que os repositórios Drizzle esperam.

Escopo deste PRD: fechar esse gap com testes de integração usando
Testcontainers (Postgres real + RabbitMQ real, ambos efêmeros, subidos
via Docker só durante os testes), cobrindo exatamente os pontos acima —
sem reescrever nenhuma lógica de produção, só adicionar a camada de
teste que falta (README, seção 10, já previa isto desde o início do
projeto).

## Fora de escopo (explicitamente)

- **E2E HTTP real** (Supertest batendo em `/orders`, ver README seção
  10, linha "E2E"). Este PRD cobre a camada de integração
  (repositório + mensageria), não o fluxo HTTP completo. Fica para um
  PRD futuro, se/quando fizer sentido.
- **CI (GitHub Actions)**. O projeto não tem nenhum workflow hoje
  (`.github/workflows` não existe). Rodar `pnpm test:integration`
  continua manual/local por enquanto — ver "Em aberto". Não envolve
  mudança de comportamento de produção, então não é bloqueante.
- **Escalonamento horizontal do worker da outbox** (múltiplas réplicas
  da aplicação). O teste de concorrência do `SKIP LOCKED` aqui prova
  que duas chamadas concorrentes a `claimPending` dentro do MESMO
  processo não disputam a mesma linha — não sobe duas instâncias do
  `OutboxDispatcherService` nem simula múltiplos containers de app.
- **Segundo consumer, bounded context de Notifications real,
  reprocessamento de DLQ, health check** — todos já listados como "Em
  aberto" nos PRDs anteriores e continuam fora daqui.
- **Testes de carga/performance.** Isto é correção funcional, não
  benchmark.

## Decisões técnicas

### 1. Novas dependências (devDependencies apenas)

```
pnpm add -D testcontainers @testcontainers/postgresql @testcontainers/rabbitmq
```

Nenhuma dependência de produção muda. **Esta sessão não tem acesso a
shell no dispositivo do usuário** (mesma limitação dos PRDs anteriores)
— o `package.json` é editado para listar as novas devDependencies, mas
quem precisa rodar o `pnpm add` de fato (ou `pnpm install` depois de eu
editar o `package.json`) é o usuário, antes de tentar rodar a suíte
nova. Sem versão fixada no texto deste PRD — `pnpm add` resolve a
última versão compatível com o `testcontainers` core; o `pnpm-lock.yaml`
resultante é que fixa isso de fato.

### 2. Config de teste separada, sem Docker na suíte unitária padrão

`pnpm test`/`pnpm test:watch` (config atual, `vitest.config.mjs`)
**continuam exatamente como estão** — rápidos, sem Docker, rodando só
specs unitários (`src/**/*.spec.ts`). Testes de integração vivem numa
suíte própria, para nunca forçar quem só quer rodar a suíte unitária a
ter Docker disponível:

- [ ] Novo `test/integration/` (paralelo ao `test/` atual, que guarda
      as "Fakes"/factories dos testes unitários).
- [ ] Novo `vitest.config.integration.mjs` (mesma base do
      `vitest.config.mjs` — `swc.vite`, `tsconfigPaths` — mas
      `include: ['test/integration/**/*.integration.spec.ts']`,
      `testTimeout`/`hookTimeout` bem mais altos — subir dois
      containers Docker custa segundos, não milissegundos — e
      `globalSetup` apontando para o helper do item 3).
- [ ] `package.json`: novo script `"test:integration": "vitest run
      --config ./vitest.config.integration.mjs"`. O script
      `"test:e2e"` existente **é removido** — ele já referenciava um
      `vitest.config.e2e.mjs` que nunca chegou a ser criado (resíduo de
      um scaffold anterior; nada depende dele hoje). Quando um PRD de
      E2E HTTP real existir, ele recria o conceito do zero com o nome
      que fizer sentido na hora (não necessariamente o mesmo).
- [ ] `vitest.config.mjs` ganha `exclude: ['test/integration/**']`
      (defensivo — hoje já não bateria no `include` implícito de specs
      unitários, mas evita qualquer ambiguidade futura).

### 3. `globalSetup`: um único par de containers para toda a suíte

Subir Postgres + RabbitMQ custa alguns segundos cada; fazer isso por
arquivo de teste (em vez de uma vez por execução da suíte) tornaria a
suíte de integração lenta sem necessidade. Decisão: **um único par de
containers, compartilhado por todos os arquivos de
`test/integration/**`**, subido/derrubado uma vez via `globalSetup` do
Vitest.

- [ ] `test/integration/setup/global-setup.ts` (apontado pelo
      `globalSetup` do `vitest.config.integration.mjs`):
  1. Sobe `PostgreSqlContainer` (`@testcontainers/postgresql`, imagem
     `postgres:16` — mesma do README seção 2/10) e `RabbitMQContainer`
     (`@testcontainers/rabbitmq`, imagem `rabbitmq:4-management` —
     mesma do `docker-compose.yml`).
  2. Roda as migrações já existentes (`src/infra/database/drizzle/migrations/`)
     contra o Postgres do container via
     `migrate(db, { migrationsFolder })` (`drizzle-orm/node-postgres/migrator`
     — API runtime, não `drizzle-kit` CLI) — prova, de quebra, que as
     migrações já geradas aplicam limpo do zero.
  3. Escreve `process.env.DATABASE_URL`/`process.env.RABBITMQ_URL` com
     as URLs de conexão dos containers **antes** de qualquer teste
     bootar um módulo Nest. Isso funciona sem precisar sobrescrever
     `EnvService`/`ConfigModule` via DI: `ConfigModule.forRoot` (via
     `dotenv`) nunca sobrescreve uma variável que já existe em
     `process.env` — então o `.env` real do projeto (apontando para o
     Postgres/RabbitMQ de desenvolvimento) é ignorado nesta suíte sem
     precisar editá-lo.
  4. Retorna a função de teardown (chamada automaticamente pelo Vitest
     ao final de toda a suíte) que para os dois containers.
- [ ] `test/integration/setup/truncate-tables.ts`: helper chamado num
      `afterEach` global (`setupFiles` do config) que roda `TRUNCATE
      orders, order_items, outbox_events, consumed_messages RESTART
      IDENTITY CASCADE` — cada teste começa com as tabelas vazias, sem
      precisar de um container novo por teste.

### 4. Dois níveis de teste

**Nível 1 — Repositório Postgres puro** (sem bootar um app Nest
inteiro; mesmo estilo dos specs unitários de hoje, só que contra um
banco real):

- [ ] Instancia `DrizzleService` diretamente (`new DrizzleService(stubEnvService)`,
      chamando `onModuleInit()` manualmente — `stubEnvService.get('DATABASE_URL')`
      devolve a URL do container), depois os repositórios (`DrizzleOrdersRepository`,
      `DrizzleOutboxEventsRepository`, `DrizzleConsumedMessagesRepository`)
      recebendo essa instância.
- [ ] Cobre: `create`/`update` gravando outbox atomicamente;
      `claimPending` com `SKIP LOCKED` sob concorrência real; upsert
      atômico de `consumed_messages.attempts`.

**Nível 2 — Round-trip de mensageria completo** (este sim bootando um
`Nest` real, único jeito de validar a topologia declarada no módulo):

- [ ] `Test.createTestingModule({ imports: [DatabaseModule, MessagingModule] }).compile()`
      seguido de `.init()` — isso executa de fato
      `RabbitMQModule.forRootAsync` (exchange/filas/DLX declaradas),
      `OutboxDispatcherService.onModuleInit` e
      `OrderPlacedNotificationConsumer.onModuleInit`.
- [ ] Reaproveita as mesmas constantes de produção
      (`NOTIFICATION_QUEUES.ORDER_PLACED`, `ORDERS_EXCHANGE`,
      `ORDERS_DLQ`) — não cria fila "fake só de teste": o objetivo
      explícito é provar que a topologia de produção funciona de
      verdade contra um broker real.
- [ ] Para controlar quando a mensagem deve falhar (e cair na DLQ), o
      teste faz `vi.spyOn(orderPlacedConsumer as any, 'notify')` —
      mesmo mecanismo já usado em `order-placed-notification.consumer.spec.ts`
      — já que não existe (nem deveria existir só para teste) um gancho
      de falha controlável a partir de fora da classe.
- [ ] Para confirmar que uma mensagem rejeitada permanentemente chegou
      na DLQ, o teste consome diretamente de `orders.events.dlq` via
      `amqpConnection.channel.get(ORDERS_DLQ, { noAck: true })` (API
      crua do `amqplib`, exposta por `AmqpConnection.channel`) — não
      reusa `OrderPlacedNotificationConsumer` para isso, já que ele só
      escuta a fila principal.
- [ ] Como só existe UM par de containers pra suíte inteira, e specs de
      round-trip dentro do mesmo arquivo já rodam seriais (comportamento
      padrão do Vitest), não há necessidade de nomes de fila efêmeros
      por teste — basta o `afterEach` do item 3 limpar as tabelas, e
      cada teste usar um `orderId`/`messageId` novo (`new ID()`).

### 5. `OutboxDispatcherService`/consumers chamados diretamente, não via timer real

Os specs de integração chamam `outboxDispatcherService.run()`
diretamente (igual o spec unitário já faz) em vez de esperar o
`setInterval` real de 1s — determinístico e rápido. O `onModuleInit`
dos dois (`OutboxDispatcherService`, `OrderPlacedNotificationConsumer`)
continua rodando normalmente ao `.init()` do módulo (é isso que registra
o consumer na fila de verdade); só o *polling automático* da outbox não
é esperado passivamente pelo teste.

### 6. Scripts e arquivos de ambiente

- [ ] `package.json`: `"test:integration"` novo (ver item 2);
      `"test:e2e"` removido.
- [ ] Nenhuma mudança em `.env`/`.env.example`/`.env.production.example`
      — a suíte de integração nunca lê o `.env` real (ver item 3.3).
- [ ] `README.md`, seção 10 (tabela de testes): linha "Integração" já
      existe na tabela e já cita Testcontainers — só adicionar uma nota
      de que isso agora está implementado (`test/integration/`,
      `pnpm test:integration`), sem mudar o conteúdo da tabela em si.

## Escopo (checklist)

- [ ] Dependências: `testcontainers`, `@testcontainers/postgresql`,
      `@testcontainers/rabbitmq` em `devDependencies`.
- [ ] `vitest.config.integration.mjs` + script `test:integration`;
      script `test:e2e` removido.
- [ ] `test/integration/setup/global-setup.ts` (sobe os 2 containers +
      roda migrações reais + exporta `DATABASE_URL`/`RABBITMQ_URL`).
- [ ] `test/integration/setup/truncate-tables.ts` (+ wiring no
      `setupFiles`).
- [ ] `test/integration/database/drizzle-orders-repository.integration.spec.ts`.
- [ ] `test/integration/database/drizzle-outbox-events-repository.integration.spec.ts`
      (inclui o teste de concorrência do `SKIP LOCKED`).
- [ ] `test/integration/database/drizzle-consumed-messages-repository.integration.spec.ts`.
- [ ] `test/integration/messaging/order-placed-round-trip.integration.spec.ts`.
- [ ] `README.md` seção 10 atualizada (nota de "implementado").

## Requisitos funcionais

### Nível 1 — repositórios

- [ ] `DrizzleOrdersRepository.create`: order + items + outbox event
      aparecem nas 3 tabelas depois da chamada; nenhuma linha em
      `outbox_events` se a chamada falhar (ex.: forçar uma violação de
      constraint e verificar que nada foi commitado).
- [ ] `DrizzleOrdersRepository.update`: idem, para o caminho de
      cancelamento (outbox recebe o `OrderCancelledEvent`).
- [ ] `DrizzleOutboxEventsRepository.claimPending`: duas chamadas
      concorrentes (`Promise.all([repo.claimPending(5), repo.claimPending(5)])`)
      com 10 linhas pendentes no banco retornam, juntas, 10 linhas
      distintas (nenhuma duplicada entre as duas chamadas) — prova que
      o `SKIP LOCKED` real evita que duas "instâncias" peguem a mesma
      linha.
- [ ] `DrizzleOutboxEventsRepository.markProcessed`/`recordFailure`:
      refletem no banco (`processedAt`/`lastError` lidos de volta numa
      query separada).
- [ ] `DrizzleConsumedMessagesRepository.recordAttempt`: chamado duas
      vezes para o mesmo `(queueName, messageId)` incrementa `attempts`
      para 2 (não sobrescreve para 1) — prova o `onConflictDoUpdate`
      com `sql\`attempts + 1\`` real.

### Nível 2 — round-trip de mensageria

- [ ] Publicar via `OutboxDispatcherService.run()` depois de criar um
      pedido: a mensagem chega de fato em `notifications.order-placed`
      e é consumida por `OrderPlacedNotificationConsumer` (idempotência:
      `consumed_messages` tem `processedAt` preenchido ao final).
- [ ] Reentrega da mesma mensagem (publicar de novo com o mesmo
      `messageId`) não duplica o efeito (`notify` chamado só uma vez no
      total, conferido pelo spy).
- [ ] Falha simulada (`notify` lança) por `MAX_CONSUME_ATTEMPTS` vezes
      seguidas: a mensagem some da fila principal e aparece na DLQ
      (`orders.events.dlq`) — lida diretamente de lá para confirmar.
- [ ] Falha simulada só nas primeiras tentativas (menos que
      `MAX_CONSUME_ATTEMPTS`), sucesso depois: mensagem processada com
      sucesso, nunca cai na DLQ, `consumed_messages.attempts` reflete o
      número real de tentativas.

## Impacto em testes existentes

- [ ] Nenhum. Specs unitários (`src/**/*.spec.ts`) e seus fakes/mocks
      continuam exatamente como estão — esta suíte nova é 100% aditiva,
      roda num comando/config separado.

## Novos testes

(ver "Requisitos funcionais" acima — a lista completa de specs já está
descrita lá; não repetida aqui para não duplicar.)

## Arquivos envolvidos

### Testes de integração (a criar)

- `test/integration/setup/global-setup.ts`
- `test/integration/setup/truncate-tables.ts`
- `test/integration/database/drizzle-orders-repository.integration.spec.ts`
- `test/integration/database/drizzle-outbox-events-repository.integration.spec.ts`
- `test/integration/database/drizzle-consumed-messages-repository.integration.spec.ts`
- `test/integration/messaging/order-placed-round-trip.integration.spec.ts`
- `vitest.config.integration.mjs`

### Alterados

- `package.json` (devDependencies + scripts `test:integration`/remove `test:e2e`)
- `vitest.config.mjs` (`exclude: ['test/integration/**']`, defensivo)
- `README.md` (seção 10 — nota de "implementado")

### Já prontos, sem alteração

- `src/infra/database/drizzle/migrations/*.sql` (+ `meta/`) — consumidos
  como estão pela migração runtime do `globalSetup`.
- Todos os repositórios/serviços de mensageria já implementados
  (`DrizzleOrdersRepository`, `DrizzleOutboxEventsRepository`,
  `DrizzleConsumedMessagesRepository`, `OutboxDispatcherService`,
  `RabbitMqQueueGateway`, `OrderPlacedNotificationConsumer`,
  `MessagingModule`, `DatabaseModule`) — nenhuma mudança de produção
  prevista neste PRD; só a camada de teste é nova.

## Em aberto (fora deste PRD)

- [ ] CI (GitHub Actions) rodando `pnpm test:integration` em todo PR —
      precisa de um Docker daemon disponível no runner (`ubuntu-latest`
      do GitHub Actions já traz um; hospedagem própria precisaria
      confirmar). README seção 13 já tem um esqueleto de pipeline que
      serve de ponto de partida.
- [ ] E2E HTTP real (Supertest) — README seção 10, linha "E2E".
- [ ] Testes de integração para os módulos que ainda não existem
      (segundo consumer, bounded context de Notifications real) —
      quando esses PRDs existirem, replicam o padrão do Nível 2 aqui.
- [ ] Reuso de containers entre execuções locais consecutivas (Testcontainers
      suporta "reuse" via label, para não re-subir containers a cada
      `pnpm test:integration` durante desenvolvimento ativo) — otimização
      de developer experience, não correção; avaliar depois se o tempo
      de boot incomodar no dia a dia.
