import { Module } from '@nestjs/common';

import { OrdersRepository } from '@/domain/application/Order/repositories/orders.repository';
import { EnvModule } from '@/infra/shared/env/env.module';

import { DrizzleService } from './drizzle/drizzle.service';
import { DrizzleOrdersRepository } from './drizzle/repositories/drizzle-orders.repository';

@Module({
  imports: [EnvModule],
  providers: [
    // A conexão é testada no `onModuleInit` do serviço.
    DrizzleService,
    {
      provide: OrdersRepository,
      useClass: DrizzleOrdersRepository,
    },
  ],
  exports: [DrizzleService, OrdersRepository],
})
export class DatabaseModule {}
