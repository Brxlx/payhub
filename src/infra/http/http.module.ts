import { Module } from '@nestjs/common';

import { HealthModule } from './modules/Health/health.module';
import { OrderModule } from './modules/Order/order.module';

@Module({
  imports: [HealthModule, OrderModule],
})
export class HttpModule {}
