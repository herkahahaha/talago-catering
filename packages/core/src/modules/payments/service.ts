import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { QRIS_MAX_AMOUNT } from '@catering/contracts';
import type {
  PaymentDto,
  PaymentInstructionsDto,
  PaymentMethod,
  PaymentOptionsDto,
  VirtualAccountBank,
} from '@catering/contracts';
import { paymentChargeOutbox, payments, webhookEvents } from './schema';
import type { Executor } from '../../db/client';
import { AppError, randomToken } from '../../lib/ids';
import { getEnv } from '../../env';
import type { PaymentGateway, PaymentInquiryInput, PaymentInquiryResult } from './gateways/types';
import { MockPaymentGateway } from './gateways/mock';
import { canRenewPendingQris } from './policy/renew';
import { XenditPaymentGateway } from './gateways/xendit';
import { MidtransPaymentGateway } from './gateways/midtrans';
import { DokuPaymentGateway } from './gateways/doku';
import { PitiPaymentGateway, parsePitiConfig } from './gateways/piti';
import { assertPaymentMethodAllowed } from './policy';
import { assertMethodAmountAllowed, fallbackMethodForAmount } from './policy/amount';
import { toPaymentPresentationDto } from './presentation';
import { recordAudit } from '../audit/index';
/** Bentuk minimal order yang dibutuhkan modul payment (tanpa impor modul order). */
export interface PayableOrder {
  id: string;
  orderNo: string;
  total: number;
  holdExpiresAt: Date | null;
  customerName?: string | null;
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
    piti: () => new PitiPaymentGateway({ config: parsePitiConfig(getEnv()) }),
  };

  gateway = providers[configured]();
  return gateway;
}

export function resetPaymentGateway(): void {
  gateway = null;
}

const DEFAULT_PUBLIC_VA_BANKS = 'bca,bri,mandiri,bsi';

/**
 * Opsi pembayaran untuk storefront. Daftar bank diambil dari konfigurasi gateway
 * yang sama dengan validasi service, sehingga pilihan di UI tidak pernah
 * melampaui yang akan diterima server.
 */
export function getPaymentOptions(): PaymentOptionsDto {
  const gateway = getPaymentGateway();
  const env = getEnv();
  const rawBanks =
    gateway.name === 'doku'
      ? env.DOKU_VA_BANKS
      : gateway.name === 'piti'
        ? env.PITI_VA_BANKS
        : DEFAULT_PUBLIC_VA_BANKS;
  const vaBanks = rawBanks
    .split(',')
    .map((bank) => bank.trim().toLowerCase())
    .filter((bank) => bank.length > 0);
  return {
    provider: gateway.name,
    methods: [...gateway.capabilities.methods],
    vaBanks: gateway.capabilities.methods.includes('va') ? vaBanks : [],
    qrisMaxAmount: QRIS_MAX_AMOUNT,
  };
}

/** Apakah tagihan aktif ini boleh diperbarui QR-nya alih-alih membuat tagihan baru. */
export function canRenewActiveAttempt(
  attempt: PaymentRow,
  request: { method?: PaymentMethod; hasVaBank: boolean },
  nowMs = Date.now(),
): boolean {
  const gateway = getPaymentGateway();
  return canRenewPendingQris(
    attempt,
    { supportsRenew: typeof gateway.renewCharge === 'function' },
    request,
    nowMs,
  );
}

/**
 * Memperbarui QR pada payment QRIS yang sama lewat `renewCharge`. Provider
 * dipanggil di luar transaksi DB (ADR 0009). Hasilnya ditulis dengan kondisi
 * bahwa payment masih pending dan belum berubah.
 */
export async function renewPendingQrisPayment(
  exec: Executor,
  paymentId: string,
): Promise<{ payment: PaymentRow; instructions: PaymentInstructionsDto }> {
  const gateway = getPaymentGateway();
  const payment = await getPaymentById(exec, paymentId);
  if (!payment) throw new AppError('NOT_FOUND', 'Payment tidak ditemukan.');
  if (!gateway.renewCharge || !canRenewActiveAttempt(payment, { hasVaBank: false }, Date.now())) {
    throw new AppError('INVALID_STATE', 'Tagihan ini tidak dapat diperbarui QR-nya.');
  }

  const renewed = await gateway.renewCharge({
    gatewayRef: payment.gatewayRef,
    reference: payment.reference ?? payment.chargeIdempotencyKey ?? payment.gatewayRef,
    amount: payment.amount,
  });

  const [row] = await exec
    .update(payments)
    .set({
      instructions: renewed.instructions,
      payload: renewed.payload,
      expiresAt: renewed.expiresAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(payments.id, paymentId),
        eq(payments.status, 'pending'),
        eq(payments.chargeState, 'created'),
        eq(payments.gatewayRef, payment.gatewayRef),
      ),
    )
    .returning();
  if (!row) throw new AppError('INVALID_STATE', 'Payment berubah saat proses perbarui QR.');
  return { payment: row, instructions: toInstructionsDto(row) };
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

export async function getPaymentById(exec: Executor, paymentId: string): Promise<PaymentRow | null> {
  const [row] = await exec.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  return row ?? null;
}

export interface PaymentInquiryExecution {
  payment: PaymentRow;
  gatewayRef: string;
  partnerReferenceNo: string;
  result: PaymentInquiryResult;
}

/**
 * Query provider status without mutating application payment/order state.
 * An unknown create outcome is queryable only after its outbox is quarantined.
 */
export async function inquirePaymentCharge(
  exec: Executor,
  paymentId: string,
): Promise<PaymentInquiryExecution> {
  const payment = await getPaymentById(exec, paymentId);
  if (!payment) throw new AppError('NOT_FOUND', 'Payment tidak ditemukan.');
  if (payment.method !== 'qris' && payment.method !== 'va') {
    throw new AppError('INVALID_STATE', 'Inquiry otomatis hanya tersedia untuk metode QRIS dan VA.');
  }
  if (payment.status !== 'pending' || payment.chargeState === 'failed') {
    throw new AppError('INVALID_STATE', 'Hanya payment pending yang dapat direkonsiliasi.');
  }

  const [outbox] = await exec
    .select({
      status: paymentChargeOutbox.status,
      channel: paymentChargeOutbox.channel,
      orderNo: paymentChargeOutbox.orderNo,
    })
    .from(paymentChargeOutbox)
    .where(eq(paymentChargeOutbox.paymentId, paymentId))
    .limit(1);
  if (payment.chargeState === 'pending' && outbox?.status !== 'unknown') {
    throw new AppError(
      'INVALID_STATE',
      'Charge masih diproses atau belum ditandai memiliki outcome tidak diketahui.',
    );
  }
  if (payment.method === 'va') {
    if (payment.chargeState !== 'created') {
      throw new AppError(
        'INVALID_STATE',
        'Check Status VA hanya untuk tagihan yang sudah memiliki nomor VA.',
      );
    }
    if (!outbox?.channel || !outbox.orderNo) {
      throw new AppError('INVALID_STATE', 'Channel VA dan nomor pesanan tidak tersedia untuk inquiry.');
    }
  }

  const payloadPartnerReference = payment.payload?.partnerReferenceNo;
  const partnerReferenceNo =
    typeof payloadPartnerReference === 'string'
      ? payloadPartnerReference
      : (payment.chargeIdempotencyKey ?? payment.gatewayRef);
  if (!partnerReferenceNo) {
    throw new AppError('INVALID_STATE', 'Referensi partner tidak tersedia untuk inquiry.');
  }

  const gatewayRef = payment.chargeState === 'created' ? payment.gatewayRef : partnerReferenceNo;
  const paymentGateway = getPaymentGateway();
  if (!paymentGateway.inquireCharge || !paymentGateway.capabilities.supportsInquiry) {
    throw new AppError('INVALID_STATE', 'Gateway aktif tidak menyediakan inquiry.');
  }

  const inquiryInput: PaymentInquiryInput = {
    method: payment.method,
    gatewayRef,
    partnerReferenceNo,
    expectedAmount: payment.amount,
    ...(outbox?.channel ? { channel: outbox.channel as VirtualAccountBank } : {}),
    ...(outbox?.orderNo ? { orderNo: outbox.orderNo } : {}),
  };
  const result = await paymentGateway.inquireCharge(inquiryInput);
  return { payment, gatewayRef, partnerReferenceNo, result };
}

/**
 * Kandidat Check Status VA: tagihan pending yang sudah punya nomor VA dan
 * dibuat baru saja. Jendela 30 menit mencegah worker menginterogasi VA lama
 * yang sudah kedaluwarsa tanpa batas.
 */
export async function listPendingDokuVaPayments(
  exec: Executor,
  options: { limit?: number; olderThanMs?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const now = Date.now();
  const rows = await exec
    .select({ paymentId: payments.id })
    .from(payments)
    .innerJoin(paymentChargeOutbox, eq(paymentChargeOutbox.paymentId, payments.id))
    .where(
      and(
        eq(payments.method, 'va'),
        eq(payments.status, 'pending'),
        eq(payments.chargeState, 'created'),
        eq(paymentChargeOutbox.status, 'dispatched'),
        gte(payments.createdAt, new Date(now - (options.maxAgeMs ?? 30 * 60_000))),
        lt(payments.createdAt, new Date(now - (options.olderThanMs ?? 60_000))),
      ),
    )
    .orderBy(payments.createdAt)
    .limit(options.limit ?? 20);
  return rows.map((row) => row.paymentId);
}

/** Find pending QRIS payments that have been dispatched but not yet settled, for scheduled reconciliation. */
export async function listPendingDokuQrisPayments(
  exec: Executor,
  options: { limit?: number; olderThanMs?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const now = Date.now();
  const rows = await exec
    .select({ paymentId: payments.id })
    .from(payments)
    .innerJoin(paymentChargeOutbox, eq(paymentChargeOutbox.paymentId, payments.id))
    .where(
      and(
        eq(payments.method, 'qris'),
        eq(payments.status, 'pending'),
        eq(payments.chargeState, 'created'),
        eq(paymentChargeOutbox.status, 'dispatched'),
        gte(payments.createdAt, new Date(now - (options.maxAgeMs ?? 30 * 60_000))),
        lt(payments.createdAt, new Date(now - (options.olderThanMs ?? 60_000))),
      ),
    )
    .orderBy(payments.createdAt)
    .limit(options.limit ?? 20);
  return rows.map((row) => row.paymentId);
}

/** Persist the provider reference only after an inquiry confirms that the transaction exists. */
export async function markPaymentChargeReconciled(
  exec: Executor,
  paymentId: string,
  gatewayRef: string,
): Promise<PaymentRow> {
  const payment = await getPaymentById(exec, paymentId);
  if (!payment) throw new AppError('NOT_FOUND', 'Payment tidak ditemukan.');
  if (payment.chargeState === 'created') {
    if (payment.gatewayRef !== gatewayRef) {
      throw new AppError('INVALID_STATE', 'Provider reference payment tidak cocok dengan hasil inquiry.');
    }
    return payment;
  }
  if (payment.chargeState !== 'pending' || payment.status !== 'pending') {
    throw new AppError('INVALID_STATE', 'Payment tidak lagi dapat direkonsiliasi.');
  }

  return exec.transaction(async (tx) => {
    const [updated] = await tx
      .update(payments)
      .set({ gatewayRef, chargeState: 'created', updatedAt: new Date() })
      .where(and(eq(payments.id, paymentId), eq(payments.chargeState, 'pending')))
      .returning();
    if (!updated) {
      const [latest] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
      if (latest?.chargeState === 'created' && latest.gatewayRef === gatewayRef) return latest;
      throw new AppError('INVALID_STATE', 'Payment berubah saat proses rekonsiliasi.');
    }
    await tx
      .update(paymentChargeOutbox)
      .set({ status: 'dispatched', lockedAt: null, lastError: null, updatedAt: new Date() })
      .where(
        and(
          eq(paymentChargeOutbox.paymentId, paymentId),
          inArray(paymentChargeOutbox.status, ['unknown', 'dispatching']),
        ),
      );
    return updated;
  });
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

  const [existingOutbox] = await exec
    .select({ status: paymentChargeOutbox.status })
    .from(paymentChargeOutbox)
    .where(eq(paymentChargeOutbox.paymentId, attempt.id))
    .limit(1);
  if (existingOutbox?.status === 'unknown') {
    throw new AppError('INVALID_STATE', 'Hasil pembuatan tagihan belum diketahui dan belum boleh ditutup.', {
      hint: 'Rekonsiliasi status provider terlebih dahulu sebelum mengganti metode atau membuat tagihan baru.',
    });
  }

  // Charge yang belum dikonfirmasi provider tidak punya reference nyata untuk
  // dibatalkan. Cukup tandai outbox-nya berhenti agar tidak didispatch ulang.
  const providerChargeExists = attempt.chargeState === 'created';
  const shouldCancelProvider = providerChargeExists && (options.providerCancel ?? true);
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
  } else if (providerChargeExists && options.requireProviderCancel) {
    throw new AppError(
      'INVALID_STATE',
      `Gateway "${paymentGateway.name}" tidak bisa membatalkan tagihan lama yang masih aktif.`,
      { hint: 'Tunggu tagihan lama kedaluwarsa sebelum membuat metode pembayaran baru.' },
    );
  }

  if (!providerChargeExists) {
    await stopChargeDispatch(exec, attempt.id, 'attempt_closed_before_dispatch');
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

/** Lease dispatch provider; dipakai untuk mengambil alih outbox yang macet. */
const CHARGE_DISPATCH_LEASE_MS = 120_000;
const CHARGE_DISPATCH_WAIT_MS = 5_000;
const CHARGE_DISPATCH_POLL_MS = 200;
const CHARGE_DISPATCH_MAX_POLLS = Math.ceil(CHARGE_DISPATCH_WAIT_MS / CHARGE_DISPATCH_POLL_MS);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pesan error yang aman untuk disimpan/ditampilkan. Pesan `AppError` sudah
 * dikurasi; error mentah provider bisa memuat detail request/credential.
 */
function safeChargeErrorMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  return 'Gateway gagal membuat tagihan.';
}

/** Hentikan dispatch yang belum/tidak lagi boleh dilanjutkan. */
async function stopChargeDispatch(exec: Executor, paymentId: string, reason: string): Promise<void> {
  await exec
    .update(paymentChargeOutbox)
    .set({ status: 'failed', lockedAt: null, lastError: reason, updatedAt: new Date() })
    .where(
      and(
        eq(paymentChargeOutbox.paymentId, paymentId),
        inArray(paymentChargeOutbox.status, ['pending', 'dispatching']),
      ),
    );
}

export interface ChargeDispatchResult {
  outcome: 'dispatched' | 'failed' | 'in_progress';
  payment: PaymentRow | null;
  errorMessage?: string;
}

async function performCharge(
  exec: Executor,
  payment: PaymentRow,
  outbox: typeof paymentChargeOutbox.$inferSelect,
  paymentGateway: PaymentGateway,
): Promise<ChargeDispatchResult> {
  let charge;
  try {
    charge = await paymentGateway.createCharge({
      orderId: outbox.orderId,
      orderNo: outbox.orderNo,
      amount: outbox.amount,
      method: outbox.method,
      expiresAt: outbox.expiresAt,
      customerName: outbox.customerName,
      ...(outbox.channel ? { channel: outbox.channel as VirtualAccountBank } : {}),
      idempotencyKey: outbox.idempotencyKey,
    });
  } catch (error) {
    const message = safeChargeErrorMessage(error);
    const outcomeUnknown =
      paymentGateway.name === 'doku' && error instanceof AppError && error.details?.outcomeUnknown === true;

    if (outcomeUnknown) {
      await exec.transaction(async (tx) => {
        await tx
          .update(paymentChargeOutbox)
          .set({
            status: 'unknown',
            lockedAt: null,
            lastError: 'provider_outcome_unknown',
            updatedAt: new Date(),
          })
          .where(eq(paymentChargeOutbox.id, outbox.id));
        await recordAudit(tx, {
          actor: { type: 'system', label: 'payment-lifecycle' },
          entity: 'payment',
          entityId: payment.id,
          action: 'payment_charge_outcome_unknown',
          after: {
            orderNo: outbox.orderNo,
            method: outbox.method,
            amount: outbox.amount,
            requestId: error.details?.requestId,
          },
        });
      });
      const [current] = await exec.select().from(payments).where(eq(payments.id, payment.id)).limit(1);
      return {
        outcome: 'in_progress',
        payment: current ?? payment,
        errorMessage:
          'DOKU belum mengonfirmasi hasil pembuatan tagihan. Jangan ulangi charge; lakukan inquiry atau rekonsiliasi manual.',
      };
    }

    await exec.transaction(async (tx) => {
      await tx
        .update(payments)
        .set({ status: 'failed', chargeState: 'failed', updatedAt: new Date() })
        .where(and(eq(payments.id, payment.id), eq(payments.chargeState, 'pending')));
      await tx
        .update(paymentChargeOutbox)
        .set({ status: 'failed', lockedAt: null, lastError: message, updatedAt: new Date() })
        .where(eq(paymentChargeOutbox.id, outbox.id));
      await recordAudit(tx, {
        actor: { type: 'system', label: 'payment-lifecycle' },
        entity: 'payment',
        entityId: payment.id,
        action: 'payment_charge_failed',
        after: { orderNo: outbox.orderNo, method: outbox.method, amount: outbox.amount, message },
      });
    });
    const [failed] = await exec.select().from(payments).where(eq(payments.id, payment.id)).limit(1);
    return { outcome: 'failed', payment: failed ?? null, errorMessage: message };
  }

  // Provider sudah mengonfirmasi (atau mengembalikan charge yang sama untuk
  // idempotency key ini). Baru setelah itu reference disimpan.
  const saved = await exec.transaction(async (tx) => {
    const [row] = await tx
      .update(payments)
      .set({
        gatewayRef: charge.gatewayRef,
        reference: charge.reference,
        instructions: charge.instructions,
        payload: charge.payload,
        expiresAt: charge.expiresAt,
        chargeState: 'created',
        updatedAt: new Date(),
      })
      .where(and(eq(payments.id, payment.id), eq(payments.chargeState, 'pending')))
      .returning();
    await tx
      .update(paymentChargeOutbox)
      .set({ status: 'dispatched', lockedAt: null, lastError: null, updatedAt: new Date() })
      .where(eq(paymentChargeOutbox.id, outbox.id));
    if (row) {
      await recordAudit(tx, {
        actor: { type: 'system', label: 'payment-lifecycle' },
        entity: 'payment',
        entityId: row.id,
        action: 'payment_charge_created',
        after: {
          orderNo: outbox.orderNo,
          gatewayRef: row.gatewayRef,
          method: row.method,
          amount: row.amount,
          idempotencyKey: outbox.idempotencyKey,
        },
      });
    }
    return row ?? null;
  });

  if (saved) return { outcome: 'dispatched', payment: saved };

  const [latest] = await exec.select().from(payments).where(eq(payments.id, payment.id)).limit(1);
  if (latest?.chargeState === 'created') return { outcome: 'dispatched', payment: latest };
  return {
    outcome: 'failed',
    payment: latest ?? null,
    errorMessage: 'Tagihan provider tidak bisa disimpan. Coba lagi atau hubungi admin.',
  };
}

/**
 * Menjalankan permintaan charge untuk satu baris payment di luar transaksi
 * pembuatan order.
 *
 * Single-flight: hanya pemegang klaim outbox yang memanggil provider. Proses
 * lain menunggu hasilnya sebentar, lalu membaca state terbaru. Outbox yang
 * macet boleh diambil alih setelah lease habis hanya jika provider mendukung
 * idempotency, sehingga retry tidak membuat charge ganda.
 */
export async function dispatchPaymentCharge(
  exec: Executor,
  paymentId: string,
  options: { waitMs?: number } = {},
): Promise<ChargeDispatchResult> {
  const paymentGateway = getPaymentGateway();
  const supportsIdempotency = paymentGateway.capabilities.supportsIdempotency;
  const deadline = Date.now() + (options.waitMs ?? CHARGE_DISPATCH_WAIT_MS);
  let polls = 0;

  for (;;) {
    const [payment] = await exec.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    if (!payment) throw new AppError('NOT_FOUND', 'Payment tidak ditemukan.');
    if (payment.chargeState === 'created') return { outcome: 'dispatched', payment };
    if (payment.chargeState === 'failed') {
      return {
        outcome: 'failed',
        payment,
        errorMessage: 'Pembuatan tagihan sebelumnya gagal. Silakan buat tagihan baru.',
      };
    }

    const [outbox] = await exec
      .select()
      .from(paymentChargeOutbox)
      .where(eq(paymentChargeOutbox.paymentId, paymentId))
      .limit(1);
    // Baris lama (sebelum outbox ada) tidak perlu dispatch.
    if (!outbox) return { outcome: 'dispatched', payment };
    if (outbox.status === 'failed') {
      return {
        outcome: 'failed',
        payment,
        errorMessage: 'Pembuatan tagihan sebelumnya gagal. Silakan buat tagihan baru.',
      };
    }
    if (outbox.status === 'unknown') {
      return {
        outcome: 'in_progress',
        payment,
        errorMessage:
          'Hasil charge provider belum diketahui. Lakukan inquiry/reconciliation; charge tidak akan dikirim ulang otomatis.',
      };
    }

    const now = new Date();
    const staleBefore = new Date(now.getTime() - CHARGE_DISPATCH_LEASE_MS);

    // Provider tanpa idempotency tidak boleh di-retry setelah outcome tidak
    // diketahui: charge lama mungkin sudah tercipta dengan reference berbeda.
    if (
      outbox.status === 'dispatching' &&
      !supportsIdempotency &&
      (!outbox.lockedAt || outbox.lockedAt < staleBefore)
    ) {
      await stopChargeDispatch(exec, paymentId, 'unknown_outcome_manual_reconciliation');
      await exec
        .update(payments)
        .set({ status: 'failed', chargeState: 'failed', updatedAt: new Date() })
        .where(and(eq(payments.id, paymentId), eq(payments.chargeState, 'pending')));
      return {
        outcome: 'failed',
        payment: null,
        errorMessage: 'Hasil pembuatan tagihan sebelumnya tidak diketahui; perlu rekonsiliasi manual.',
      };
    }

    const claimable = supportsIdempotency
      ? or(
          eq(paymentChargeOutbox.status, 'pending'),
          and(
            eq(paymentChargeOutbox.status, 'dispatching'),
            or(isNull(paymentChargeOutbox.lockedAt), lt(paymentChargeOutbox.lockedAt, staleBefore)),
          ),
        )
      : eq(paymentChargeOutbox.status, 'pending');

    const [claimed] = await exec
      .update(paymentChargeOutbox)
      .set({
        status: 'dispatching',
        lockedAt: now,
        attempts: sql`${paymentChargeOutbox.attempts} + 1`,
        updatedAt: now,
      })
      .where(and(eq(paymentChargeOutbox.id, outbox.id), claimable))
      .returning();

    if (claimed) return performCharge(exec, payment, claimed, paymentGateway);

    if (Date.now() >= deadline) return { outcome: 'in_progress', payment };
    if (++polls >= CHARGE_DISPATCH_MAX_POLLS) return { outcome: 'in_progress', payment };
    await sleep(CHARGE_DISPATCH_POLL_MS);
  }
}

const MAX_CONCURRENT_DISPATCH = 3;

async function mapWithConcurrency<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = [];
  const executing: Promise<void>[] = [];
  for (const item of items) {
    const promise = fn(item).then((result) => {
      results.push(result);
    });
    executing.push(promise);
    if (executing.length >= concurrency) {
      await Promise.race(executing);
      const completedIndex = executing.findIndex((p) => results.length > executing.indexOf(p));
      if (completedIndex >= 0) executing.splice(completedIndex, 1);
    }
  }
  await Promise.all(executing);
  return results;
}

export interface ChargeRecoverySummary {
  scanned: number;
  dispatched: number;
  failed: number;
  inProgress: number;
}

/**
 * Melanjutkan outbox charge yang tertinggal karena proses berhenti setelah
 * commit. Aman dipanggil berulang/bersamaan: setiap baris diklaim atomik dan
 * provider menerima idempotency key yang sama.
 */
export async function resumePendingCharges(
  exec: Executor,
  options: { limit?: number; olderThanMs?: number } = {},
): Promise<ChargeRecoverySummary> {
  const cutoff = new Date(Date.now() - (options.olderThanMs ?? CHARGE_DISPATCH_LEASE_MS));
  const rows = await exec
    .select({ paymentId: paymentChargeOutbox.paymentId })
    .from(paymentChargeOutbox)
    .where(
      and(
        inArray(paymentChargeOutbox.status, ['pending', 'dispatching']),
        lt(paymentChargeOutbox.updatedAt, cutoff),
      ),
    )
    .orderBy(paymentChargeOutbox.createdAt)
    .limit(options.limit ?? 20);

  if (rows.length === 0) return { scanned: 0, dispatched: 0, failed: 0, inProgress: 0 };

  const results = await mapWithConcurrency(
    rows,
    async (row) => {
      const result = await dispatchPaymentCharge(exec, row.paymentId, { waitMs: 0 });
      if (result.outcome === 'dispatched') return 'dispatched' as const;
      if (result.outcome === 'failed') return 'failed' as const;
      return 'inProgress' as const;
    },
    MAX_CONCURRENT_DISPATCH,
  );

  const summary: ChargeRecoverySummary = { scanned: 0, dispatched: 0, failed: 0, inProgress: 0 };
  for (const result of results) {
    summary.scanned += 1;
    summary[result] += 1;
  }
  return summary;
}

/**
 * Membuat tagihan baru untuk sebuah order.
 *
 * Invarian:
 * - Maksimal satu attempt `pending` yang masih berlaku per order.
 * - Attempt lama tidak dihapus; barisnya dipertahankan sebagai histori.
 * - Dua request bersamaan diserialisasi dengan lock baris order.
 * - Charge provider **tidak** dipanggil di dalam transaksi DB. Baris payment +
 *   outbox commit lebih dulu, lalu dispatch berjalan setelahnya dengan
 *   idempotency key yang tersimpan sehingga kegagalan commit tidak
 *   meninggalkan charge eksternal yatim.
 */
export async function createPaymentForOrder(
  exec: Executor,
  order: PayableOrder,
  options: { method?: PaymentMethod; vaBank?: VirtualAccountBank; customerName?: string | null } = {},
): Promise<{ payment: PaymentRow; instructions: PaymentInstructionsDto }> {
  const paymentGateway = getPaymentGateway();
  if (options.method) {
    assertPaymentMethodAllowed(paymentGateway, options.method);
    assertMethodAmountAllowed(options.method, order.total);
  }
  if (options.vaBank && (options.method ?? 'va') !== 'va') {
    throw new AppError('VALIDATION_ERROR', 'Bank VA hanya dapat dipilih untuk metode pembayaran VA.');
  }
  const prepared = await exec.transaction(async (tx) => {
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
    const defaultMethod = paymentGateway.capabilities.methods.includes('qris')
      ? 'qris'
      : (paymentGateway.capabilities.methods[0] ?? 'qris');
    const preferredMethod = options.method ?? active?.method ?? latest?.method ?? defaultMethod;
    const method = options.method
      ? preferredMethod
      : fallbackMethodForAmount(preferredMethod, paymentGateway, order.total);
    assertPaymentMethodAllowed(paymentGateway, method);
    if (options.vaBank && method !== 'va') {
      throw new AppError('VALIDATION_ERROR', 'Bank VA hanya dapat dipilih untuk metode pembayaran VA.');
    }

    if (active) {
      const [activeOutbox] = await tx
        .select({ channel: paymentChargeOutbox.channel })
        .from(paymentChargeOutbox)
        .where(eq(paymentChargeOutbox.paymentId, active.id))
        .limit(1);
      const sameMethod = !options.method || options.method === active.method;
      const sameChannel = !options.vaBank || options.vaBank === activeOutbox?.channel;
      if (sameMethod && sameChannel) {
        return { paymentId: active.id };
      }
      // Pengguna meminta metode/bank lain. Tagihan lama wajib ditutup lebih dulu
      // agar tidak ada dua tagihan aktif.
      await closePendingAttempt(tx, paymentGateway, active, 'payment_method_or_channel_changed', {
        requireProviderCancel: true,
      });
    }

    if ((paymentGateway.name === 'doku' || paymentGateway.name === 'piti') && method === 'va') {
      const env = getEnv();
      const configuredBanks = paymentGateway.name === 'doku' ? env.DOKU_VA_BANKS : env.PITI_VA_BANKS;
      const allowedBanks = configuredBanks.split(',').map((bank) => bank.trim().toLowerCase());
      if (!options.vaBank)
        throw new AppError('VALIDATION_ERROR', 'Pilih bank untuk pembayaran Virtual Account.');
      if (!allowedBanks.includes(options.vaBank))
        throw new AppError('VALIDATION_ERROR', 'Bank VA tidak tersedia pada konfigurasi merchant.');
    }

    const expiresAt = order.holdExpiresAt ?? new Date(now + 10 * 60_000);
    const idempotencyKey = `pay_${randomToken(24)}`;

    const [payment] = await tx
      .insert(payments)
      .values({
        orderId: order.id,
        // Placeholder yang unik; diganti reference provider saat dispatch sukses.
        gatewayRef: `PENDING-${idempotencyKey}`,
        method,
        status: 'pending',
        amount: order.total,
        expiresAt,
        chargeState: 'pending',
        chargeIdempotencyKey: idempotencyKey,
      })
      .returning();

    if (!payment) throw new AppError('PAYMENT_ERROR', 'Gagal menyiapkan tagihan pembayaran.');

    await tx.insert(paymentChargeOutbox).values({
      paymentId: payment.id,
      orderId: order.id,
      idempotencyKey,
      orderNo: order.orderNo,
      method,
      amount: order.total,
      customerName: options.customerName?.trim() || order.customerName?.trim() || '',
      channel: options.vaBank ?? null,
      expiresAt,
    });

    await recordAudit(tx, {
      actor: { type: 'system', label: 'payment-lifecycle' },
      entity: 'payment',
      entityId: payment.id,
      action: 'payment_attempt_created',
      after: {
        orderNo: order.orderNo,
        method: payment.method,
        amount: payment.amount,
        attempt: attempts.length + 1,
        chargeState: payment.chargeState,
      },
    });

    return { paymentId: payment.id };
  });

  const dispatched = await dispatchPaymentCharge(exec, prepared.paymentId);
  if (dispatched.outcome !== 'dispatched' || !dispatched.payment) {
    throw new AppError(
      'PAYMENT_ERROR',
      dispatched.errorMessage ??
        (dispatched.outcome === 'in_progress'
          ? 'Tagihan sedang dibuat. Coba lagi beberapa saat.'
          : 'Gagal membuat tagihan pembayaran.'),
      dispatched.outcome === 'in_progress'
        ? { hint: 'Proses lain sedang membuat tagihan untuk order ini.' }
        : undefined,
    );
  }

  return {
    payment: dispatched.payment,
    instructions: toInstructionsDto(dispatched.payment),
  };
}

/**
 * Catat pembayaran tunai penuh secara lokal.
 *
 * Tunai bukan metode gateway: Piti hanya menyediakan qris/va, sehingga
 * memanggil `createPaymentForOrder({ method: 'cash' })` akan ditolak pola
 * kapabilitas dan — karena order sudah ter-commit — meninggalkan order lunas
 * dengan kapasitas terkunci tanpa baris payment. Fungsi ini sengaja tidak
 * menyentuh outbox maupun provider.
 */
export async function recordCashPayment(
  exec: Executor,
  input: { orderId: string; amount: number; paidAt?: Date },
): Promise<PaymentRow> {
  const paidAt = input.paidAt ?? new Date();
  const [payment] = await exec
    .insert(payments)
    .values({
      orderId: input.orderId,
      gatewayRef: `CASH-${randomToken(16)}`,
      method: 'cash',
      status: 'paid',
      amount: input.amount,
      reference: 'Tunai diterima oleh admin',
      instructions: 'Pembayaran tunai dicatat oleh admin; tidak ada tagihan gateway.',
      payload: { kind: 'cash', recordedBy: 'admin' },
      expiresAt: paidAt,
      paidAt,
      chargeState: 'created',
    })
    .returning();
  if (!payment) throw new AppError('PAYMENT_ERROR', 'Gagal mencatat pembayaran tunai.');
  return payment;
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

/** Umur lease single-flight pemrosesan webhook. Retry setelah ini boleh mengambil alih. */
const WEBHOOK_LEASE_MS = 60_000;

export type WebhookClaim =
  { state: 'claimed'; eventId: string; leaseToken: string } | { state: 'processed' } | { state: 'in_flight' };

/**
 * Klaim event webhook secara atomik dengan lease.
 *
 * - Event baru langsung diklaim.
 * - Event lama yang belum selesai boleh diklaim ulang jika lease-nya kosong
 *   atau sudah kedaluwarsa (retry provider setelah crash).
 * - Event yang sedang dipegang proses lain → `in_flight`, sehingga dua retry
 *   bersamaan tidak memproses event yang sama secara simultan.
 */
export async function claimWebhookEvent(
  exec: Executor,
  input: { eventId: string; gatewayRef: string; eventType: string; payload: Record<string, unknown> | null },
  options: { leaseMs?: number; leaseToken?: string } = {},
): Promise<WebhookClaim> {
  const leaseToken = options.leaseToken ?? randomToken(18);
  const now = new Date();

  const inserted = await exec
    .insert(webhookEvents)
    .values({
      eventId: input.eventId,
      gatewayRef: input.gatewayRef,
      eventType: input.eventType,
      payload: input.payload,
      lockedAt: now,
      lockedBy: leaseToken,
      attempts: 1,
    })
    .onConflictDoNothing({ target: webhookEvents.eventId })
    .returning({ id: webhookEvents.id });
  if (inserted.length > 0) return { state: 'claimed', eventId: input.eventId, leaseToken };

  const [existing] = await exec
    .select({ processedAt: webhookEvents.processedAt })
    .from(webhookEvents)
    .where(eq(webhookEvents.eventId, input.eventId))
    .limit(1);
  if (!existing) return { state: 'in_flight' };
  if (existing.processedAt) return { state: 'processed' };

  const staleBefore = new Date(now.getTime() - (options.leaseMs ?? WEBHOOK_LEASE_MS));
  const [claimed] = await exec
    .update(webhookEvents)
    .set({
      lockedAt: now,
      lockedBy: leaseToken,
      attempts: sql`${webhookEvents.attempts} + 1`,
    })
    .where(
      and(
        eq(webhookEvents.eventId, input.eventId),
        isNull(webhookEvents.processedAt),
        or(isNull(webhookEvents.lockedAt), lt(webhookEvents.lockedAt, staleBefore)),
      ),
    )
    .returning({ id: webhookEvents.id });
  if (claimed) return { state: 'claimed', eventId: input.eventId, leaseToken };
  return { state: 'in_flight' };
}

/**
 * Tandai event selesai. Hanya pemegang lease yang boleh menandai, sehingga
 * worker yang lease-nya sudah diambil alih tidak menutup event milik worker lain.
 */
export async function markWebhookProcessed(
  exec: Executor,
  eventId: string,
  leaseToken: string,
): Promise<boolean> {
  const updated = await exec
    .update(webhookEvents)
    .set({ processedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null })
    .where(and(eq(webhookEvents.eventId, eventId), eq(webhookEvents.lockedBy, leaseToken)))
    .returning({ id: webhookEvents.id });
  return updated.length > 0;
}

/** Lepas lease tanpa menandai selesai agar retry provider bisa memproses ulang. */
export async function releaseWebhookClaim(
  exec: Executor,
  eventId: string,
  leaseToken: string,
  errorMessage?: string,
): Promise<void> {
  await exec
    .update(webhookEvents)
    .set({ lockedAt: null, lockedBy: null, lastError: errorMessage ?? null })
    .where(
      and(
        eq(webhookEvents.eventId, eventId),
        eq(webhookEvents.lockedBy, leaseToken),
        isNull(webhookEvents.processedAt),
      ),
    );
}

export async function listWebhookEvents(
  exec: Executor,
  limit = 50,
): Promise<Array<typeof webhookEvents.$inferSelect>> {
  return exec.select().from(webhookEvents).orderBy(desc(webhookEvents.createdAt)).limit(limit);
}
