# PRD — Testes de integração reais (Testcontainers: Postgres + RabbitMQ)

## Status

**Implementado e verificado.** `pnpm test:integration` roda verde no
ambiente do usuário (4 arquivos, 14 testes, ~14s, com Docker local).
Todos os itens do escopo e dos requisitos funcionais abaixo estão
marcados `[x]`. Nenhuma mudança de código de produção foi necessária.

O que mudou em relação ao rascunho original (descoberto ao rodar contra
contêineres reais — ver "Lições aprendidas" no fim):

- `process.env` no `globalSetup` não chega aos workers — trocado por
  `provide`/`inject` + novo `inject-env.ts` (item 3).
- `getConnectionUri()` devolve `postgres://`; o `envSchema` exige
  `postgresql://` — normalizado no `globalSetup`.
- O teste de `SKIP LOCKED` via `Promise.all` era não-determinístico —
  trocado por um lock manual em transação aberta.
- No round-trip, o `messageId` é o id da linha da outbox, não o id do
  pedido — os testes passaram a lê-lo da outbox.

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
  da aplicação). O teste do `SKIP LOCKED` aqui prova que
  `claimPending` pula linhas travadas por outra transação — não sobe
  duas instâncias do `OutboxDispatcherService` nem simula múltiplos
  containers de app.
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

Nenhuma dependência de produção muda. Instaladas pelo usuário
(`^12.2.2` os três pacotes); o `pnpm-lock.yaml` fixa as versões.

### 2. Config de teste separada, sem Docker na suíte unitária padrão

`pnpm test`/`pnpm test:watch` (config atual, `vitest.config.mjs`)
**continuam exatamente como estão** — rápidos, sem Docker, rodando só
specs unitários (`src/**/*.spec.ts`). Testes de integração vivem numa
suíte própria, para nunca forçar quem só quer rodar a suíte unitária a
ter Docker disponível:

- [x] Novo `test/integration/` (paralelo ao `test/` atual, que guarda
      as "Fakes"/factories dos testes unitários).
- [x] Novo `vitest.config.integration.mjs` (mesma base do
      `vitest.config.mjs` — `swc.vite`, `tsconfigPaths` — mas
      `include: ['test/integration/**/*.integration.spec.ts']`,
      `testTimeout`/`hookTimeout` bem mais altos — subir dois
      containers Docker custa segundos, não milissegundos — e
      `globalSetup` apontando para o helper do item 3).
- [x] `package.json`: novo script `"test:integration": "vitest run
      --config ./vitest.config.integration.mjs"`. O script
      `"test:e2e"` existente **é removido** — ele já referenciava um
      `vitest.config.e2e.mjs` que nunca chegou a ser criado (resíduo de
      um scaffold anterior; nada depende dele hoje). Quando um PRD de
      E2E HTTP real existir, ele recria o conceito do zero com o nome
      que fizer sentido na hora (não necessariamente o mesmo).
- [x] `vitest.config.mjs` ganha `exclude: ['test/integration/**']`
      (defensivo — hoje já não bateria no `include` implícito de specs
      unitários, mas evita qualquer ambiguidade futura).

### 3. `globalSetup`: um único par de containers para toda a suíte

Subir Postgres + RabbitMQ custa alguns segundos cada; fazer isso por
arquivo de teste (em vez de uma vez por execução da suíte) tornaria a
suíte de integração lenta sem necessidade. Decisão: **um único par de
containers, compartilhado por todos os arquivos de
`test/integration/**`**, subido/derrubado uma vez via `globalSetup` do
Vitest.

- [x] `test/integration/setup/global-setup.ts` (apontado pelo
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
  3. Repassa as URLs dos containers aos workers via
     `provide('integrationEnv', { databaseUrl, rabbitmqUrl, baseUrl })`
     — **não** por mutação de `process.env` aqui: o `globalSetup` roda no
     processo principal e cada worker tem seu próprio `process.env`
     (a versão original deste PRD fazia isso e todos os testes acabaram
     rodando contra o `.env` real/Postgres de desenvolvimento).
     `getConnectionUri()` devolve `postgres://`, mas o `envSchema` exige
     `postgresql://` — a URL é normalizada antes de ser repassada.
     `getAmqpUrl()` não inclui credenciais (`amqp://host:porta`); o
     amqplib usa `guest/guest` por padrão, o mesmo do container.
  4. Retorna a função de teardown (chamada automaticamente pelo Vitest
     ao final de toda a suíte) que para os dois containers.
- [x] `test/integration/setup/inject-env.ts` (primeiro item de
      `setupFiles`): lê `inject('integrationEnv')` e só então seta
      `process.env.DATABASE_URL`/`RABBITMQ_URL`/`BASE_URL`/`NODE_ENV`
      DENTRO do worker. Com isso `ConfigModule.forRoot` (dotenv não
      sobrescreve variável já presente) ignora o `.env` real sem precisar
      mockar `EnvService`. A ordem em `setupFiles` importa: precisa vir
      antes de `truncate-tables.ts`.
- [x] `test/integration/setup/truncate-tables.ts`: helper chamado num
      `afterEach` global (`setupFiles` do config) que roda `TRUNCATE
      orders, order_items, outbox_events, consumed_messages RESTART
      IDENTITY CASCADE` — cada teste começa com as tabelas vazias, sem
      precisar de um container novo por teste.

### 4. Dois níveis de teste

**Nível 1 — Repositório Postgres puro** (sem bootar um app Nest
inteiro; mesmo estilo dos specs unitários de hoje, só que contra um
banco real):

- [x] Instancia `DrizzleService` diretamente (`new DrizzleService(stubEnvService)`,
      chamando `onModuleInit()` manualmente — `stubEnvService.get('DATABASE_URL')`
      devolve a URL do container), depois os repositórios (`DrizzleOrdersRepository`,
      `DrizzleOutboxEventsRepository`, `DrizzleConsumedMessagesRepository`)
      recebendo essa instância.
- [x] Cobre: `create`/`update` gravando outbox atomicamente;
      `claimPending` com `SKIP LOCKED` contra linhas travadas de verdade
      (lock manual, ver Requisitos funcionais); upsert atômico de
      `consumed_messages.attempts`.

**Nível 2 — Round-trip de mensageria completo** (este sim bootando um
`Nest` real, único jeito de validar a topologia declarada no módulo):

- [x] `Test.createTestingModule({ imports: [DatabaseModule, MessagingModule] }).compile()`
      seguido de `.init()` — isso executa de fato
      `RabbitMQModule.forRootAsync` (exchange/filas/DLX declaradas),
      `OutboxDispatcherService.onModuleInit` e
      `OrderPlacedNotificationConsumer.onModuleInit`.
- [x] Reaproveita as mesmas constantes de produção
      (`NOTIFICATION_QUEUES.ORDER_PLACED`, `ORDERS_EXCHANGE`,
      `ORDERS_DLQ`) — não cria fila "fake só de teste": o objetivo
      explícito é provar que a topologia de produção funciona de
      verdade contra um broker real.
- [x] Para controlar quando a mensagem deve falhar (e cair na DLQ), o
      teste faz `vi.spyOn(orderPlacedConsumer as any, 'notify')` —
      mesmo mecanismo já usado em `order-placed-notification.consumer.spec.ts`
      — já que não existe (nem deveria existir só para teste) um gancho
      de falha controlável a partir de fora da classe.
- [x] Para confirmar que uma mensagem rejeitada permanentemente chegou
      na DLQ, o teste consome diretamente de `orders.events.dlq` via
      `amqpConnection.channel.get(ORDERS_DLQ, { noAck: true })` (API
      crua do `amqplib`, exposta por `AmqpConnection.channel`) — não
      reusa `OrderPlacedNotificationConsumer` para isso, já que ele só
      escuta a fila principal. O retorno de `channel.get` é
      `GetMessage | false` (não `ConsumeMessage`).
- [x] Como só existe UM par de containers pra suíte inteira, e specs de
      round-trip dentro do mesmo arquivo já rodam seriais (comportamento
      padrão do Vitest), não há necessidade de nomes de fila efêmeros
      por teste — basta o `afterEach` do item 3 limpar as tabelas, e
      cada teste usar um `messageId` novo.

### 5. `OutboxDispatcherService`/consumers chamados diretamente, não via timer real

Os specs de integração chamam `outboxDispatcherService.run()`
diretamente (igual o spec unitário já faz) e depois esperam o efeito
com `waitFor`. O `onModuleInit` dos dois (`OutboxDispatcherService`,
`OrderPlacedNotificationConsumer`) continua rodando normalmente ao
`.init()` do módulo — inclusive o `setInterval` automático de 1s do
dispatcher, que segue ativo em paralelo (sem mudança em produção para
desligar isso). Isso é inofensivo: o `claimPending` usa `SKIP LOCKED` e a
guarda `isRunning` evita sobreposição.

**Cuidado com o `messageId`:** mensagens publicadas via outbox usam o
id da LINHA da outbox (`OutboxEventMapper` gera um id novo;
`messageId: row.id`), não o id do pedido. `consumed_messages` é
indexada por esse id — os testes o leem de `outbox_events` pelo
`aggregateId` (via `DrizzleService`, sem ampliar o port de produção).

### 6. Scripts e arquivos de ambiente

- [x] `package.json`: `"test:integration"` novo (ver item 2);
      `"test:e2e"` removido.
- [x] Nenhuma mudança em `.env`/`.env.example`/`.env.production.example`
      — a suíte de integração nunca lê o `.env` real (ver item 3.3).
- [x] `README.md`, seção 10 (tabela de testes): linha "Integração" já
      existe na tabela e já cita Testcontainers — só adicionar uma nota
      de que isso agora está implementado (`test/integration/`,
      `pnpm test:integration`), sem mudar o conteúdo da tabela em si.

## Escopo (checklist)

- [x] Dependências: `testcontainers`, `@testcontainers/postgresql`,
      `@testcontainers/rabbitmq` em `devDependencies` (instaladas pelo
      usuário, `^12.2.2`).
- [x] `vitest.config.integration.mjs` + script `test:integration`;
      script `test:e2e`/`test:e2e:watch` removidos (apontavam para um
      `vitest.config.e2e.mjs` que nunca existiu).
- [x] `test/integration/setup/global-setup.ts` (sobe os 2 containers +
      roda migrações reais + exporta `DATABASE_URL`/`RABBITMQ_URL`).
- [x] `test/integration/setup/truncate-tables.ts` (+ wiring no
      `setupFiles`).
- [x] `test/integration/database/drizzle-orders-repository.integration.spec.ts`.
- [x] `test/integration/database/drizzle-outbox-events-repository.integration.spec.ts`
      (inclui o teste de concorrência do `SKIP LOCKED`).
- [x] `test/integration/database/drizzle-consumed-messages-repository.integration.spec.ts`.
- [x] `test/integration/messaging/order-placed-round-trip.integration.spec.ts`.
- [x] `README.md` seção 10 atualizada (nota de "implementado").

## Requisitos funcionais

### Nível 1 — repositórios

- [x] `DrizzleOrdersRepository.create`: order + items + outbox event
      aparecem nas 3 tabelas depois da chamada; nenhuma linha em
      `outbox_events` se a chamada falhar (ex.: forçar uma violação de
      constraint e verificar que nada foi commitado).
- [x] `DrizzleOrdersRepository.update`: idem, para o caminho de
      cancelamento (outbox recebe o `OrderCancelledEvent`).
- [x] `DrizzleOutboxEventsRepository.claimPending`: com 10 linhas
      pendentes, uma transação manual (cliente `pg` dedicado) trava 5 via
      `FOR UPDATE SKIP LOCKED` sem commitar; `claimPending(10)` então
      devolve só as outras 5, nunca as travadas — prova o `SKIP LOCKED`
      real de forma determinística. (A versão original, com `Promise.all`
      de duas chamadas, era não-determinística: a segunda conexão do pool
      demora a abrir, a primeira transação já commitou e as duas
      chamadas devolviam as mesmas 5 linhas.)
- [x] `DrizzleOutboxEventsRepository.markProcessed`/`recordFailure`:
      refletem no banco (`processedAt`/`lastError` lidos de volta numa
      query separada).
- [x] `DrizzleConsumedMessagesRepository.recordAttempt`: chamado duas
      vezes para o mesmo `(queueName, messageId)` incrementa `attempts`
      para 2 (não sobrescreve para 1) — prova o `onConflictDoUpdate`
      com `sql\`attempts + 1\`` real.

### Nível 2 — round-trip de mensageria

- [x] Publicar via `OutboxDispatcherService.run()` depois de criar um
      pedido: a mensagem chega de fato em `notifications.order-placed`
      e é consumida por `OrderPlacedNotificationConsumer` (idempotência:
      `consumed_messages` — chaveada pelo id da linha da outbox — tem
      `processedAt` preenchido ao final) e a linha da outbox também fica
      com `processedAt` (`markProcessed`).
- [x] Reentrega da mesma mensagem (publicar de novo com o mesmo
      `messageId`) não duplica o efeito (`notify` chamado só uma vez no
      total, conferido pelo spy; espera fixa de 3s antes de checar,
      pois não há estado novo para fazer polling).
- [x] Falha simulada (`notify` lança) por `MAX_CONSUME_ATTEMPTS` vezes
      seguidas: a mensagem some da fila principal e aparece na DLQ
      (`orders.events.dlq`) — lida diretamente de lá para confirmar.
- [x] Falha simulada só nas primeiras tentativas (menos que
      `MAX_CONSUME_ATTEMPTS`), sucesso depois: mensagem processada com
      sucesso, nunca cai na DLQ, `consumed_messages.attempts` reflete o
      número real de tentativas.

## Impacto em testes existentes

- [x] Nenhum. Specs unitários (`src/**/*.spec.ts`) e seus fakes/mocks
      continuam exatamente como estão — esta suíte nova é 100% aditiva,
      roda num comando/config separado.

## Novos testes

(ver "Requisitos funcionais" acima — a lista completa de specs já está
descrita lá; não repetida aqui para não duplicar.)

## Arquivos envolvidos

### Testes de integração (criados)

- `test/integration/setup/global-setup.ts`
- `test/integration/setup/inject-env.ts`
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

## Lições aprendidas

- **Vitest `globalSetup` roda no processo principal.** Mutar
  `process.env` ali não é visto pelos workers; use `provide`/`inject` e
  aplique no worker via `setupFiles` (ordem importa).
- **Confira o formato das URLs dos Testcontainers** contra o schema de
  env do projeto (`postgres://` vs `postgresql://`; AMQP sem credenciais).
- **Não teste `SKIP LOCKED` com `Promise.all`** — é uma corrida real que
  quase sempre serializa. Segure o lock numa transação manual.
- **Chave de idempotência ≠ id do agregado.** Em testes fim a fim,
  derive o `messageId` da linha da outbox.
- Se `beforeAll` falha, `afterAll` ainda roda: proteja com
  `moduleRef?.close()` para não mascarar o erro real.
- Tipos do amqplib: `channel.get` → `GetMessage | false`.

## Em aberto (fora deste PRD)

- [ ] Rodar `pnpm test:integration` fora do ambiente do desenvolvedor
      (não validado em outra máquina/CI ainda).
- [ ] Pré-existente em produção, notado durante a investigação e fora do
      escopo deste PRD: o `useFactory` de `DatabaseModule` cria um
      `DrizzleService` só para checar `isHealthy()` antes de `onModuleInit`
      (o `pool` ainda é `undefined`, então o check sempre retorna `true`)
      e descarta essa instância sem fechar — vale revisar.
- [ ] Ruído de log: com `NODE_ENV=test` o `DrizzleService` loga cada
      query nos testes de round-trip; avaliar silenciar em `test`.
- [ ] Testar o dispatcher sob falha real do broker (`publish` falhando →
      `recordFailure` → nova tentativa no próximo ciclo), hoje coberto
      só no unitário.
- [x] CI (GitHub Actions): `.github/workflows/ci.yml` criado (jobs `check`
      — lint/build/unit — e `integration`, em PR e push na `main`); falta
      só ver a primeira execução real no GitHub. Contexto original:
      rodar `pnpm test:integration` em todo PR —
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
