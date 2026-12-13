import { createHmac, timingSafeEqual } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import type { PaymentDto, PaymentInstructionsDto, PaymentMethod } from '@catering/contracts';
import { payments, webhookEvents } from './schema';
import type { Executor } from '../../db/client';
import { AppError, randomToken } from '../../lib/ids';
import { getEnv } from '../../env';
import type { PaymentGateway } from './gateways/types';
import { MockPaymentGateway } from './gateways/mock';
import { XenditPaymentGateway } from './gateways/xendit';
import { MidtransPaymentGateway } from './gateways/midtrans';
import { DokuPaymentGateway } from './gateways/doku';
import { assertPaymentMethodAllowed } from './policy';
import { toPaymentPresentationDto } from './presentation';
/** Bentuk minimal order yang dibutuhkan modul payment (tanpa impor modul order). */
export interface PayableOrder {
  id: string;
  orderNo: string;
  total: number;
  holdExpiresAt: Date | null;
}

export type PaymentRow = typeof payments.$inferSelect;

export function verifyHmacSignature(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.replace(/^sha256=/, ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signWebhookPayload(rawBody: string, secret = getEnv().PAYMENT_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

let gateway: PaymentGateway | null = null;

export function getPaymentGateway(): PaymentGateway {
  if (gateway) return gateway;

  const configured = getEnv().PAYMENT_GATEWAY;
  const providers: Record<typeof configured, () => PaymentGateway> = {
    mock: () => new MockPaymentGateway(),
    xendit: () => new XenditPaymentGateway(),
    midtrans: () => new MidtransPaymentGateway(),
    doku: () => new DokuPaymentGateway(),
  };

  gateway = providers[configured]();
  return gateway;
}

export function resetPaymentGateway(): void {
  gateway = null;
}

export function toPaymentDto(row: PaymentRow): PaymentDto {
  return {
    id: row.id,
    gatewayRef: row.gatewayRef,
    method: row.method,
    status: row.status,
    amount: row.amount,
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
    reference: row.reference,
    presentation: toPaymentPresentationDto(row.method, row.payload),
  };
}

export function toInstructionsDto(row: PaymentRow): PaymentInstructionsDto {
  return {
    gatewayRef: row.gatewayRef,
    method: row.method,
    amount: row.amount,
    expiresAt: row.expiresAt.toISOString(),
    reference: row.reference ?? row.gatewayRef,
    instructions: row.instructions ?? '',
    presentation: toPaymentPresentationDto(row.method, row.payload),
  };
}

export async function getLatestPaymentForOrder(exec: Executor, orderId: string): Promise<PaymentRow | null> {
  const [row] = await exec
    .select()
    .from(payments)
    .where(eq(payments.orderId, orderId))
    .orderBy(desc(payments.createdAt))
    .limit(1);
  return row ?? null;
}

export async function getPaymentByGatewayRef(exec: Executor, gatewayRef: string): Promise<PaymentRow | null> {
  const [row] = await exec.select().from(payments).where(eq(payments.gatewayRef, gatewayRef)).limit(1);
  return row ?? null;
}

export async function listPaymentsForOrder(exec: Executor, orderId: string): Promise<PaymentRow[]> {
  return exec.select().from(payments).where(eq(payments.orderId, orderId)).orderBy(desc(payments.createdAt));
}

/**
 * Membuat tagihan. Bila sudah ada tagihan pending yang masih berlaku,
 * tagihan itu dikembalikan (idempoten) — tidak menumpuk tagihan ganda.
 */
export async function createPaymentForOrder(
  exec: Executor,
  order: PayableOrder,
  options: { method?: PaymentMethod } = {},
): Promise<{ payment: PaymentRow; instructions: PaymentInstructionsDto }> {
  const existing = await getLatestPaymentForOrder(exec, order.id);
  if (existing && existing.status === 'pending' && existing.expiresAt.getTime() > Date.now()) {
    return { payment: existing, instructions: toInstructionsDto(existing) };
  }

  const method = options.method ?? existing?.method ?? 'qris';
  const paymentGateway = getPaymentGateway();
  assertPaymentMethodAllowed(paymentGateway, method);
  const expiresAt = order.holdExpiresAt ?? new Date(Date.now() + 10 * 60_000);
  const charge = await paymentGateway.createCharge({
    orderId: order.id,
    orderNo: order.orderNo,
    amount: order.total,
    method,
    expiresAt,
    customerName: '',
  });

  const [payment] = await exec
    .insert(payments)
    .values({
      orderId: order.id,
      gatewayRef: charge.gatewayRef,
      method,
      status: 'pending',
      amount: order.total,
      reference: charge.reference,
      instructions: charge.instructions,
      payload: charge.payload,
      expiresAt: charge.expiresAt,
    })
    .returning();

  if (!payment) throw new AppError('PAYMENT_ERROR', 'Gagal membuat tagihan pembayaran.');
  return { payment, instructions: toInstructionsDto(payment) };
}

/** Batas pembayaran parsial per invoice/order (ADR 0002 O4, ADR 0004 T1). */
export const MAX_PARTIAL_PAYMENTS_PER_ORDER = 2;

const PARTIAL_PAYMENT_KIND = 'partial';

export interface RecordPartialPaymentInput {
  orderId: string;
  amount: number;
  /** Bukti pembayaran, mis. URL nota atau nomor referensi kas. */
  proof: string;
  method?: PaymentMethod;
  paidAt?: Date;
}

/**
 * Catat pembayaran parsial untuk satu order/invoice.
 *
 * ADR 0002 O4: maksimal dua pembayaran parsial per order dan tiap pembayaran
 * wajib punya bukti. Bukti disimpan di `payload` jsonb agar tidak perlu kolom
 * atau migrasi baru. Fungsi ini **belum** mengubah status order — alur
 * pelunasan menyusul terpisah.
 */
export async function recordPartialPayment(
  exec: Executor,
  input: RecordPartialPaymentInput,
): Promise<PaymentRow> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new AppError('VALIDATION_ERROR', 'Nominal pembayaran parsial harus lebih dari 0.');
  }
  const proof = input.proof?.trim();
  if (!proof) {
    throw new AppError('VALIDATION_ERROR', 'Bukti pembayaran parsial wajib diisi.');
  }

  // Hitung dan simpan dalam satu transaksi, dikunci per order (SELECT ... FOR UPDATE)
  // agar dua request bersamaan tidak sama-sama lolos batas dan menyimpan pembayaran ke-3.
  return exec.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM orders WHERE id = ${input.orderId} FOR UPDATE`);

    const partialCount = (await listPaymentsForOrder(tx, input.orderId)).filter(
      (row) => (row.payload as { kind?: unknown } | null)?.kind === PARTIAL_PAYMENT_KIND,
    ).length;
    if (partialCount >= MAX_PARTIAL_PAYMENTS_PER_ORDER) {
      throw new AppError(
        'INVALID_STATE',
        `Order ini sudah punya ${MAX_PARTIAL_PAYMENTS_PER_ORDER} pembayaran parsial.`,
      );
    }

    const paidAt = input.paidAt ?? new Date();
    const [payment] = await tx
      .insert(payments)
      .values({
        orderId: input.orderId,
        gatewayRef: `PARTIAL-${randomToken(12)}`,
        method: input.method ?? 'cash',
        status: 'paid',
        amount: input.amount,
        reference: proof,
        instructions: 'Pembayaran parsial dicatat oleh admin.',
        payload: { kind: PARTIAL_PAYMENT_KIND, proof },
        expiresAt: paidAt,
        paidAt,
      })
      .returning();

    if (!payment) throw new AppError('PAYMENT_ERROR', 'Gagal mencatat pembayaran parsial.');
    return payment;
  });
}

export async function markPaymentPaid(
  exec: Executor,
  paymentId: string,
  options: { paidAt?: Date; payload?: Record<string, unknown> } = {},
): Promise<void> {
  await exec
    .update(payments)
    .set({
      status: 'paid',
      paidAt: options.paidAt ?? new Date(),
      updatedAt: new Date(),
      ...(options.payload ? { payload: options.payload } : {}),
    })
    .where(eq(payments.id, paymentId));
}

export async function markPaymentStatus(
  exec: Executor,
  paymentId: string,
  status: PaymentRow['status'],
): Promise<void> {
  await exec.update(payments).set({ status, updatedAt: new Date() }).where(eq(payments.id, paymentId));
}

/** true bila event ini belum pernah diproses (insert berhasil). */
export async function recordWebhookEvent(
  exec: Executor,
  input: { eventId: string; gatewayRef: string; eventType: string; payload: Record<string, unknown> | null },
): Promise<boolean> {
  const inserted = await exec
    .insert(webhookEvents)
    .values({
      eventId: input.eventId,
      gatewayRef: input.gatewayRef,
      eventType: input.eventType,
      payload: input.payload,
    })
    .onConflictDoNothing({ target: webhookEvents.eventId })
    .returning({ id: webhookEvents.id });
  return inserted.length > 0;
}

export async function markWebhookProcessed(exec: Executor, eventId: string): Promise<void> {
  await exec.update(webhookEvents).set({ processedAt: new Date() }).where(eq(webhookEvents.eventId, eventId));
}

export async function listWebhookEvents(
  exec: Executor,
  limit = 50,
): Promise<Array<typeof webhookEvents.$inferSelect>> {
  return exec.select().from(webhookEvents).orderBy(desc(webhookEvents.createdAt)).limit(limit);
}
