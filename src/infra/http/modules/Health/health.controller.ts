import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';

/**
 * Probes do Kubernetes. `live` não consulta dependências (reiniciar o pod não
 * conserta um banco fora do ar); `ready` só checa o Postgres, porque com o
 * outbox a API continua aceitando pedidos se o RabbitMQ cair.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly drizzle: DrizzleService) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    if (!(await this.drizzle.isHealthy())) {
      throw new ServiceUnavailableException('Banco de dados indisponível');
    }

    return { status: 'ok' };
  }
}
