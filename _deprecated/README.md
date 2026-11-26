# Código morto — pode deletar

Estes arquivos foram orfanados pelo PRD `prds/outbox-and-order-placed-consumer.md`
(seção "Decisões técnicas", item 2): com a publicação movida para fora do
caminho da request (via outbox + worker), `MakeOrderUseCase`/
`CancelOrderUseCase` não dependem mais de `Queue`/`Logger`, e nada mais no
projeto importa estes arquivos.

Movidos para fora de `src/`/`test/` (em vez de apagados) porque esta sessão
não tem uma ferramenta de exclusão de arquivos no dispositivo. Pode apagar
esta pasta inteira com segurança — nada no código a referencia.

- `logger.ts` — port `Logger` (`@/domain/application/shared/gateways/logger`)
- `nest-logger.adapter.ts` + spec — implementação NestJS do port acima
- `fake-logger.ts` + spec — test double do port acima
- `publish-domain-events.ts` + spec — função que publicava eventos
  síncronamente a partir do use case, substituída pelo
  `OutboxDispatcherService`
