import { Injectable } from '@nestjs/common';
import { count, desc, eq, inArray, isNull } from 'drizzle-orm';

import { ORDERS_EXCHANGE } from '@/core/consts/messaging.consts';
import {
  FindManyOrdersParams,
  FindManyOrdersResult,
  OrdersRepository,
} from '@/domain/application/Order/repositories/orders.repository';
import { DomainEvents } from '@/domain/application/shared/events/domain-events';
import { Order } from '@/domain/enterprise/entities/order';

import { DrizzleService } from '../drizzle.service';
import { OrderMapper } from '../mappers/order.mapper';
import { OutboxEventMapper } from '../mappers/outbox-event.mapper';
import { orders } from '../schemas/order.schema';
import { orderItems } from '../schemas/order-item.schema';
import { outboxEvents } from '../schemas/outbox-event.schema';

const ORDER_AGGREGATE_TYPE = 'Order';

@Injectable()
export class DrizzleOrdersRepository implements OrdersRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async create(order: Order): Promise<void> {
    // Captura ANTES de persistir: `DomainEvents.dispatchEventsForAggregate`
    // (chamado depois, fora da transação) limpa `order.domainEvents` como
    // efeito colateral.
    const pendingEvents = [...order.domainEvents];
    const { order: orderRow, items } = OrderMapper.toPersistence(order);
    const outboxRows = OutboxEventMapper.toPersistence(pendingEvents, ORDER_AGGREGATE_TYPE, ORDERS_EXCHANGE);

    await this.drizzle.transaction(async (tx) => {
      await tx.insert(orders).values(orderRow);
      await tx.insert(orderItems).values(items);

      // Transactional Outbox (README seção 8.3): os eventos são gravados
      // na MESMA transação do agregado. A publicação de fato no broker é
      // feita depois, fora do caminho da request, por `OutboxDispatcherService`.
      if (outboxRows.length > 0) {
        await tx.insert(outboxEvents).values(outboxRows);
      }
    });

    DomainEvents.dispatchEventsForAggregate(order.id);
  }

  async findById(id: string): Promise<Order | null> {
    // Não filtra `deletedAt`: soft-deleted só fica oculto em listagens
    // (`findManyWithFilters`). Uma busca direta por id precisa continuar
    // encontrando o pedido mesmo deletado — é o que permite tanto
    // `FindOrderByIdUseCase` exibir detalhes de um pedido já deletado quanto
    // `DeleteOrderUseCase`/`Order.delete()` lançarem o erro correto
    // ("Order is already deleted") em vez de um falso `OrderNotFoundError`.
    const [orderRow] = await this.drizzle.db.select().from(orders).where(eq(orders.id, id)).limit(1);

    if (!orderRow) return null;

    const itemRows = await this.drizzle.db.select().from(orderItems).where(eq(orderItems.orderId, id));

    return OrderMapper.toDomain(orderRow, itemRows);
  }

  async findManyWithFilters({ pagination }: FindManyOrdersParams): Promise<FindManyOrdersResult> {
    const { page, itemsPerPage } = pagination;
    const offset = (page - 1) * itemsPerPage;

    const [orderRows, [{ total }]] = await Promise.all([
      this.drizzle.db
        .select()
        .from(orders)
        .where(isNull(orders.deletedAt))
        .orderBy(desc(orders.createdAt))
        .limit(itemsPerPage)
        .offset(offset),

      this.drizzle.db.select({ total: count() }).from(orders).where(isNull(orders.deletedAt)),
    ]);

    if (orderRows.length === 0) {
      return { orders: [], total, hasMore: false };
    }

    const orderIds = orderRows.map((row) => row.id);

    const itemRows = await this.drizzle.db
      .select()
      .from(orderItems)
      .where(inArray(orderItems.orderId, orderIds));

    const itemsByOrderId = new Map<string, typeof itemRows>();

    for (const item of itemRows) {
      const existing = itemsByOrderId.get(item.orderId) ?? [];
      existing.push(item);
      itemsByOrderId.set(item.orderId, existing);
    }

    const resultOrders = orderRows.map((row) => OrderMapper.toDomain(row, itemsByOrderId.get(row.id) ?? []));

    return {
      orders: resultOrders,
      total,
      hasMore: offset + resultOrders.length < total,
    };
  }

  async update(order: Order): Promise<void> {
    // Mesma lógica de `create`: captura antes do dispatch limpar o array.
    const pendingEvents = [...order.domainEvents];
    const { order: orderRow, items } = OrderMapper.toPersistence(order);
    const { id, ...orderValues } = orderRow;
    const outboxRows = OutboxEventMapper.toPersistence(pendingEvents, ORDER_AGGREGATE_TYPE, ORDERS_EXCHANGE);

    await this.drizzle.transaction(async (tx) => {
      // Atualiza a order em si
      await tx.update(orders).set(orderValues).where(eq(orders.id, id));

      // Primeiro, removemos todos os itens da order
      await tx.delete(orderItems).where(eq(orderItems.orderId, id));

      // agora, inserimos os novos itens criando do zero todos eles
      if (items.length > 0) {
        await tx.insert(orderItems).values(items);
      }

      // Transactional Outbox — ver nota em `create`.
      if (outboxRows.length > 0) {
        await tx.insert(outboxEvents).values(outboxRows);
      }
    });

    DomainEvents.dispatchEventsForAggregate(order.id);
  }

  async delete(id: string): Promise<void> {
    // Remoção física — order_items cai via onDelete: 'cascade'. Reservado
    // para a rotina de purge futura (ver OrdersRepository.delete).
    await this.drizzle.db.delete(orders).where(eq(orders.id, id));
  }
}
