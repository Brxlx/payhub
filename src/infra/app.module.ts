import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';

import { GlobalHttpExceptionFilter } from './http/filters/global-http-exception.filter';
import { UseCaseErrorFilter } from './http/filters/use-case-error.filter';
import { HttpModule } from './http/http.module';
import { MessagingModule } from './messaging/messaging.module';

@Module({
  // `MessagingModule` precisa estar aqui (não só dentro de `OrderModule`):
  // depois do PRD outbox-and-order-placed-consumer, nenhum módulo HTTP a
  // importa mais diretamente, mas o `OutboxDispatcherService` e o
  // `OrderPlacedNotificationConsumer` precisam ser instanciados (e seus
  // `onModuleInit` chamados) no boot da aplicação para o worker/consumer
  // existirem de fato.
  imports: [HttpModule, MessagingModule],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalHttpExceptionFilter,
    },
    {
      provide: APP_FILTER,
      useClass: UseCaseErrorFilter,
    },
  ],
})
export class AppModule {}
