import { and, asc, count, desc, eq, gte, inArray, isNull, lt, lte } from 'drizzle-orm';
import type { RefundDto } from '@catering/contracts';
import { refunds } from './schema';
import type { Database, Executor } from '../../db/client';
import { AppError } from '../../lib/ids';
import { getOrderNoMap } from '../orders/index';
import { getOrderRowById } from '../orders/index';
import { recordAudit } from '../audit/index';
import { enqueueNotification } from '../notifications/index';
import { getCustomerById } from '../customers/index';
import { getPaymentById, markPaymentStatus } from '../payments/index';

export type RefundRow = typeof refunds.$inferSelect;

export interface CreateRefundInput {
  orderId: string;
  paymentId: string;
  amount: number;
  reason: string;
  channel?: RefundRow['channel'];
  note?: string;
}

/**
 * Kebijakan soft launch (PRD §2 butir 7): refund manual lewat dashboard
 * gateway. Baris refund dibuat otomatis & berstatus queued; penyelesaian
 * dicatat admin setelah dana dikembalikan.
 */
export async function createRefund(exec: Executor, input: CreateRefundInput): Promise<RefundRow> {
  const [row] = await exec
    .insert(refunds)
    .values({
      orderId: input.orderId,
      paymentId: input.paymentId,
      amount: input.amount,
      reason: input.reason,
      channel: input.channel ?? 'gateway_manual',
      note: input.note ?? null,
      status: 'queued',
    })
    .onConflictDoNothing({ target: refunds.paymentId })
    .returning();
  if (!row) {
    const [existing] = await exec.select().from(refunds).where(eq(refunds.paymentId, input.paymentId)).limit(1);
    if (!existing) throw new AppError('INTERNAL_ERROR', 'Gagal membuat catatan refund.');
    return existing;
  }

  const order = await getOrderRowById(exec, input.orderId);
  const customer = order ? await getCustomerById(exec, order.customerId) : null;
  if (customer) {
    const payload = { orderNo: order?.orderNo ?? '', amount: input.amount, reason: input.reason };
    if (customer.email) {
      await enqueueNotification(exec, {
        channel: 'email',
        recipient: customer.email,
        template: 'refund_queued',
        payload,
      });
    }
    await enqueueNotification(exec, {
      channel: 'whatsapp',
      recipient: customer.phone,
      template: 'refund_queued',
      payload,
    });
  }

  await recordAudit(exec, {
    actor: { type: 'system', label: 'refund-policy' },
    entity: 'refund',
    entityId: row.id,
    action: 'refund_queued',
    after: { orderId: input.orderId, amount: input.amount, reason: input.reason },
  });

  return row;
}

export interface RefundReconciliationSummary {
  scannedCompleted: number;
  synchronizedPayments: number;
  alreadySynchronized: number;
  inconsistentPayments: number;
  queuedAwaitingManualAction: number;
}

/**
 * Memperbaiki payment yang belum tersinkron setelah refund selesai.
 *
 * Marker payment_reconciled_at membuat batch berkelanjutan: refund yang sudah
 * sinkron tidak terus mengambil slot batch dan tidak membuat refund lama
 * menutupi record baru. Refund queued tetap manual dan hanya dihitung untuk
 * monitoring; worker tidak pernah menganggap dana sudah dikembalikan.
 */
export async function reconcileCompletedRefunds(
  exec: Database,
  options: { limit?: number; manualReviewAfterMs?: number } = {},
): Promise<RefundReconciliationSummary> {
  const limit = options.limit ?? 50;
  const manualReviewCutoff = new Date(Date.now() - (options.manualReviewAfterMs ?? 24 * 60 * 60_000));

  const completedRows = await exec
    .select({ id: refunds.id, paymentId: refunds.paymentId })
    .from(refunds)
    .where(and(eq(refunds.status, 'completed'), isNull(refunds.paymentReconciledAt)))
    .orderBy(asc(refunds.completedAt))
    .limit(limit);

  let synchronizedPayments = 0;
  let alreadySynchronized = 0;
  let inconsistentPayments = 0;

  for (const refund of completedRows) {
    const outcome = await exec.transaction(async (tx) => {
      const payment = await getPaymentById(tx, refund.paymentId);
      if (!payment) return 'inconsistent' as const;

      if (payment.status === 'refunded') {
        await tx
          .update(refunds)
          .set({ paymentReconciledAt: new Date() })
          .where(and(eq(refunds.id, refund.id), isNull(refunds.paymentReconciledAt)));
        return 'already_synchronized' as const;
      }

      if (payment.status !== 'paid' && payment.status !== 'partially_refunded') {
        return 'inconsistent' as const;
      }

      const updated = await markPaymentStatus(tx, refund.paymentId, 'refunded');
      if (!updated) {
        const latestPayment = await getPaymentById(tx, refund.paymentId);
        if (latestPayment?.status !== 'refunded') return 'inconsistent' as const;
      } else {
        await recordAudit(tx, {
          actor: { type: 'system', label: 'refund-reconciliation' },
          entity: 'refund',
          entityId: refund.id,
          action: 'refund_payment_reconciled',
          after: { paymentId: refund.paymentId, paymentStatus: 'refunded' },
        });
      }

      await tx
        .update(refunds)
        .set({ paymentReconciledAt: new Date() })
        .where(and(eq(refunds.id, refund.id), isNull(refunds.paymentReconciledAt)));
      return updated ? 'synchronized' as const : 'already_synchronized' as const;
    });

    if (outcome === 'synchronized') synchronizedPayments += 1;
    else if (outcome === 'already_synchronized') alreadySynchronized += 1;
    else inconsistentPayments += 1;
  }

  const [queuedResult] = await exec
    .select({ value: count() })
    .from(refunds)
    .where(and(eq(refunds.status, 'queued'), lt(refunds.createdAt, manualReviewCutoff)));

  return {
    scannedCompleted: completedRows.length,
    synchronizedPayments,
    alreadySynchronized,
    inconsistentPayments,
    queuedAwaitingManualAction: Number(queuedResult?.value ?? 0),
  };
}

export async function listRefunds(
  exec: Executor,
  filter: { status?: RefundRow['status']; from?: Date; to?: Date; limit?: number } = {},
): Promise<RefundDto[]> {
  const conditions = [];
  if (filter.status) conditions.push(eq(refunds.status, filter.status));
  if (filter.from) conditions.push(gte(refunds.createdAt, filter.from));
  if (filter.to) conditions.push(lte(refunds.createdAt, filter.to));

  const rows = await exec
    .select()
    .from(refunds)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(refunds.createdAt))
    .limit(filter.limit ?? 100);

  const orderNoMap = await getOrderNoMap(exec, [...new Set(rows.map((row) => row.orderId))]);

  return rows.map((row) => ({
    id: row.id,
    orderNo: orderNoMap.get(row.orderId) ?? '—',
    amount: row.amount,
    channel: row.channel,
    status: row.status,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  }));
}

export async function completeRefund(
  exec: Executor,
  id: string,
  options: { channel: RefundRow['channel']; reference?: string; note?: string },
  actor: { id: string; label: string },
): Promise<RefundRow> {
  const [refund] = await exec.select().from(refunds).where(eq(refunds.id, id)).limit(1);
  if (!refund) throw new AppError('NOT_FOUND', 'Refund tidak ditemukan.');
  if (refund.status === 'completed') {
    await markPaymentStatus(exec, refund.paymentId, 'refunded');
    return refund;
  }

  const [updated] = await exec
    .update(refunds)
    .set({
      status: 'completed',
      channel: options.channel,
      reference: options.reference ?? refund.reference,
      note: options.note ?? refund.note,
      completedAt: new Date(),
    })
    .where(and(eq(refunds.id, id), eq(refunds.status, 'queued')))
    .returning();
  if (!updated) {
    const [latest] = await exec.select().from(refunds).where(eq(refunds.id, id)).limit(1);
    if (latest?.status === 'completed') {
      await markPaymentStatus(exec, latest.paymentId, 'refunded');
      return latest;
    }
    throw new AppError('INTERNAL_ERROR', 'Gagal menyelesaikan refund.');
  }
  await markPaymentStatus(exec, refund.paymentId, 'refunded');

  await recordAudit(exec, {
    actor: { type: 'staff', id: actor.id, label: actor.label },
    entity: 'refund',
    entityId: id,
    action: 'refund_completed',
    before: { status: refund.status },
    after: {
      status: 'completed',
      channel: options.channel,
      reference: options.reference ?? null,
      amount: refund.amount,
    },
  });

  const order = await getOrderRowById(exec, refund.orderId);
  const customer = order ? await getCustomerById(exec, order.customerId) : null;
  if (customer && order) {
    const payload = { orderNo: order.orderNo, amount: refund.amount };
    if (customer.email) {
      await enqueueNotification(exec, {
        channel: 'email',
        recipient: customer.email,
        template: 'refund_completed',
        payload,
      });
    }
    await enqueueNotification(exec, {
      channel: 'whatsapp',
      recipient: customer.phone,
      template: 'refund_completed',
      payload,
    });
  }

  return updated;
}

export async function getRefundsForOrder(exec: Executor, orderId: string): Promise<RefundRow[]> {
  return exec.select().from(refunds).where(eq(refunds.orderId, orderId)).orderBy(desc(refunds.createdAt));
}

export async function getRefundsByOrderIds(exec: Executor, orderIds: string[]): Promise<RefundRow[]> {
  if (orderIds.length === 0) return [];
  return exec.select().from(refunds).where(inArray(refunds.orderId, orderIds));
}

export async function getRefundDtosForOrder(exec: Executor, orderId: string): Promise<RefundDto[]> {
  const rows = await getRefundsForOrder(exec, orderId);
  if (rows.length === 0) return [];
  const orderNoMap = await getOrderNoMap(exec, [orderId]);
  return rows.map((row) => ({
    id: row.id,
    orderNo: orderNoMap.get(orderId) ?? '—',
    amount: row.amount,
    channel: row.channel,
    status: row.status,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  }));
}
