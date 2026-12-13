import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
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
import { recordAudit } from '../audit/index';
/** Bentuk minimal order yang dibutuhkan modul payment (tanpa impor modul order). */
export interface PayableOrder {
  id: string;
  orderNo: string;
  total: number;
  holdExpiresAt: Date | null;
}

export type PaymentRow = typeof payments.$inferSelect;

/** Status payment yang sudah final dan tidak boleh diturunkan oleh event terlambat. */
const SETTLED_PAYMENT_STATUSES: readonly PaymentRow['status'][] = ['paid', 'refunded', 'partially_refunded'];

export function isSettledPayment(status: PaymentRow['status']): boolean {
  return SETTLED_PAYMENT_STATUSES.includes(status);
}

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
    createdAt: row.createdAt.toISOString(),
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

async function closePendingAttempt(
  exec: Executor,
  paymentGateway: PaymentGateway,
  attempt: PaymentRow,
  reason: string,
  options: { requireProviderCancel?: boolean; providerCancel?: boolean } = {},
): Promise<boolean> {
  if (attempt.status !== 'pending') return true;

  const shouldCancelProvider = options.providerCancel ?? true;
  let providerCancelConfirmed = false;
  if (shouldCancelProvider && paymentGateway.cancelCharge) {
    let cancelled = false;
    try {
      cancelled = await paymentGateway.cancelCharge({
        gatewayRef: attempt.gatewayRef,
        reason,
      });
    } catch (error) {
      if (options.requireProviderCancel) {
        throw new AppError('PAYMENT_ERROR', 'Gateway gagal membatalkan tagihan sebelumnya.', {
          hint: 'Coba lagi setelah tagihan lama kedaluwarsa.',
          details: { message: (error as Error).message },
        });
      }
    }
    providerCancelConfirmed = cancelled;
    if (!cancelled && options.requireProviderCancel) {
      throw new AppError('PAYMENT_ERROR', 'Gateway gagal membatalkan tagihan sebelumnya.', {
        hint: 'Coba lagi setelah tagihan lama kedaluwarsa.',
      });
    }
  } else if (options.requireProviderCancel) {
    throw new AppError(
      'INVALID_STATE',
      `Gateway "${paymentGateway.name}" tidak bisa membatalkan tagihan lama yang masih aktif.`,
      { hint: 'Tunggu tagihan lama kedaluwarsa sebelum membuat metode pembayaran baru.' },
    );
  }

  const closed = await exec
    .update(payments)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(and(eq(payments.id, attempt.id), eq(payments.status, 'pending')))
    .returning({ id: payments.id });
  if (closed.length === 0) return false;

  await recordAudit(exec, {
    actor: { type: 'system', label: 'payment-lifecycle' },
    entity: 'payment',
    entityId: attempt.id,
    action: 'payment_attempt_closed',
    before: { status: attempt.status, gatewayRef: attempt.gatewayRef },
    after: { status: 'expired', reason, providerCancelConfirmed },
  });
  return true;
}

/**
 * Membuat tagihan baru untuk sebuah order.
 *
 * Invarian:
 * - Maksimal satu attempt `pending` yang masih berlaku per order.
 * - Attempt lama tidak dihapus; barisnya dipertahankan sebagai histori.
 * - Dua request bersamaan diserialisasi dengan lock baris order.
 */
export async function createPaymentForOrder(
  exec: Executor,
  order: PayableOrder,
  options: { method?: PaymentMethod } = {},
): Promise<{ payment: PaymentRow; instructions: PaymentInstructionsDto }> {
  const paymentGateway = getPaymentGateway();
  if (options.method) assertPaymentMethodAllowed(paymentGateway, options.method);

  return exec.transaction(async (tx) => {
    // Kunci order agar regenerate bersamaan tidak membuat dua tagihan aktif.
    await tx.execute(sql`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`);

    const attempts = await listPaymentsForOrder(tx, order.id);
    const now = Date.now();
    const activeAttempts: PaymentRow[] = [];

    for (const attempt of attempts) {
      if (attempt.status !== 'pending') continue;
      if (attempt.expiresAt.getTime() <= now) {
        await closePendingAttempt(tx, paymentGateway, attempt, 'payment_expired', {
          providerCancel: false,
        });
        continue;
      }
      activeAttempts.push(attempt);
    }

    const active = activeAttempts[0] ?? null;

    // Data lama bisa memiliki lebih dari satu pending; pertahankan yang terbaru
    // dan tutup sisanya sebagai histori.
    for (const duplicate of activeAttempts.slice(1)) {
      await closePendingAttempt(tx, paymentGateway, duplicate, 'duplicate_active_attempt');
    }

    const latest = attempts[0] ?? null;
    const method = options.method ?? active?.method ?? latest?.method ?? 'qris';
    assertPaymentMethodAllowed(paymentGateway, method);

    if (active) {
      if (!options.method || options.method === active.method) {
        return { payment: active, instructions: toInstructionsDto(active) };
      }
      // Pengguna meminta metode lain. Tagihan lama wajib ditutup lebih dulu
      // agar tidak ada dua tagihan aktif.
      await closePendingAttempt(tx, paymentGateway, active, 'payment_method_changed', {
        requireProviderCancel: true,
      });
    }

    const expiresAt = order.holdExpiresAt ?? new Date(now + 10 * 60_000);
    const charge = await paymentGateway.createCharge({
      orderId: order.id,
      orderNo: order.orderNo,
      amount: order.total,
      method,
      expiresAt,
      customerName: '',
    });

    const [payment] = await tx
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

    await recordAudit(tx, {
      actor: { type: 'system', label: 'payment-lifecycle' },
      entity: 'payment',
      entityId: payment.id,
      action: 'payment_attempt_created',
      after: {
        orderNo: order.orderNo,
        gatewayRef: payment.gatewayRef,
        method: payment.method,
        amount: payment.amount,
        attempt: attempts.length + 1,
      },
    });

    return { payment, instructions: toInstructionsDto(payment) };
  });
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

/**
 * Menandai payment lunas. Status final seperti `refunded` tidak boleh
 * dibangkitkan kembali menjadi `paid` oleh event terlambat.
 */
export async function markPaymentPaid(
  exec: Executor,
  paymentId: string,
  options: { paidAt?: Date; payload?: Record<string, unknown> } = {},
): Promise<boolean> {
  const updated = await exec
    .update(payments)
    .set({
      status: 'paid',
      paidAt: options.paidAt ?? new Date(),
      updatedAt: new Date(),
      ...(options.payload ? { payload: options.payload } : {}),
    })
    .where(and(eq(payments.id, paymentId), notInArray(payments.status, [...SETTLED_PAYMENT_STATUSES])))
    .returning({ id: payments.id });
  return updated.length > 0;
}

/**
 * Mengubah status non-final. Payment yang sudah `paid`/`refunded` tidak
 * diturunkan oleh event webhook terlambat.
 */
export async function markPaymentStatus(
  exec: Executor,
  paymentId: string,
  status: PaymentRow['status'],
): Promise<boolean> {
  const isRefundTransition = status === 'refunded' || status === 'partially_refunded';
  const guard = isRefundTransition
    ? inArray(payments.status, ['paid', 'partially_refunded'])
    : notInArray(payments.status, [...SETTLED_PAYMENT_STATUSES]);

  const updated = await exec
    .update(payments)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(payments.id, paymentId), guard))
    .returning({ id: payments.id });
  return updated.length > 0;
}

/**
 * Resume events persisted by a previous request that crashed before processing.
 * processedAt is written only after the business effects have completed.
 */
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
  if (inserted.length > 0) return true;
  const [existing] = await exec
    .select({ processedAt: webhookEvents.processedAt })
    .from(webhookEvents)
    .where(eq(webhookEvents.eventId, input.eventId))
    .limit(1);
  return existing?.processedAt === null;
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
