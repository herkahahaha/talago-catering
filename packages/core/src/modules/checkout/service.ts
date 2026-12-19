import type {
  AdminCreateOrderInput,
  CreateOrderInput,
  CreatedOrderDto,
  PaymentMethod,
  WebhookPaymentInput,
} from '@catering/contracts';
import { webhookPaymentSchema } from '@catering/contracts';
import type { Database, Executor } from '../../db/client';
import { withTransaction } from '../../db/client';
import { AppError, deriveStatusToken, randomToken, sha256Hex, stableStringify } from '../../lib/ids';
import { todayWib } from '../../lib/time';
import { getEnv } from '../../env';
import {
  attachOrderToIdempotencyKey,
  buildOrderDto,
  cancelOrderState,
  claimIdempotencyKey,
  countActiveHolds,
  countRecentExpiredHolds,
  createPendingOrder,
  getOrderRowById,
  getOrderRowByToken,
  getIdempotencyRecord,
  markOrderPaid,
  markOrderPaidAfterExpiry,
  storeIdempotencyResponse,
  type OrderRow,
} from '../orders/index';
import {
  canRenewActiveAttempt,
  claimWebhookEvent,
  createPaymentForOrder,
  inquirePaymentCharge,
  renewPendingQrisPayment,
  markPaymentChargeReconciled,
  getLatestPaymentForOrder,
  getPaymentByGatewayRef,
  getPaymentGateway,
  isSettledPayment,
  listPaymentsForOrder,
  listPendingDokuVaPayments,
  listPendingDokuQrisPayments,
  markPaymentPaid,
  markPaymentStatus,
  markWebhookProcessed,
  recordCashPayment,
  releaseWebhookClaim,
  signWebhookPayload,
  toInstructionsDto,
} from '../payments/index';
import { ensureDay } from '../capacity/index';
import { expireStaleHolds, releasePortions, reservePortions } from '../capacity/index';
import { getWindowById, reserveStop } from '../delivery/index';
import { ensureCustomer, getCustomerById, resolveServiceArea } from '../customers/index';
import { getMenuItemsByIds, getScheduledMenuIds } from '../catalog/index';
import { getOrderConfig, getSettingsMap } from '../settings/index';
import { createRefund, getRefundsForOrder } from '../refunds/index';
import { recordAudit } from '../audit/index';
import { enqueueNotification } from '../notifications/index';

export interface CheckoutContext {
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export interface GuestSessionLike {
  sessionId: string;
  customer: { id: string; name: string; phone: string; email: string | null };
  otpVerifiedAt: Date | null;
}

function statusUrl(token: string): string {
  return `${getEnv().APP_URL.replace(/\/$/, '')}/order/${token}`;
}

/** Hash hanya berisi field bisnis; token CAPTCHA & consent tidak memengaruhi idempotensi. */
function requestHashOf(input: CreateOrderInput): string {
  return sha256Hex(
    stableStringify({
      serviceDate: input.serviceDate,
      items: input.items,
      delivery: input.delivery,
      paymentMethod: input.paymentMethod,
      vaBank: input.vaBank ?? null,
      notes: input.notes ?? null,
    }),
  );
}

export interface CreateGuestOrderParams {
  input: CreateOrderInput;
  session: GuestSessionLike;
  idempotencyKey: string;
  ctx: CheckoutContext;
}

/**
 * Alur checkout tamu (PRD §4):
 * validasi → idempotensi → reservasi atomik → order → tagihan.
 * Semua langkah DB yang saling bergantung berada dalam satu transaksi.
 */
export async function createGuestOrder(
  exec: Database,
  params: CreateGuestOrderParams,
): Promise<CreatedOrderDto> {
  const { input, session, idempotencyKey } = params;
  const today = todayWib();
  if (input.serviceDate < today) {
    throw new AppError('VALIDATION_ERROR', 'Tanggal layanan sudah lewat.', {
      hint: 'Pilih tanggal hari ini atau setelahnya.',
    });
  }

  const orderConfig = await getOrderConfig(exec);
  await ensureDay(exec, input.serviceDate);

  const menuIds = [...new Set(input.items.map((item) => item.menuItemId))];
  const catalog = await getMenuItemsByIds(exec, menuIds);
  const catalogById = new Map(catalog.map((item) => [item.id, item]));
  const scheduled = await getScheduledMenuIds(exec, input.serviceDate);

  const lines = input.items.map((item) => {
    const product = catalogById.get(item.menuItemId);
    if (!product || !product.isActive) {
      throw new AppError('VALIDATION_ERROR', 'Salah satu hidangan tidak tersedia.');
    }
    if (!scheduled.has(item.menuItemId)) {
      throw new AppError('VALIDATION_ERROR', `${product.name} tidak dijadwalkan pada ${input.serviceDate}.`, {
        hint: 'Pilih tanggal lain atau hapus hidangan tersebut.',
      });
    }
    return {
      menuItemId: product.id,
      nameSnapshot: product.name,
      unitPrice: product.price,
      portions: item.portions,
      lineTotal: product.price * item.portions,
    };
  });

  const totalPortions = lines.reduce((sum, line) => sum + line.portions, 0);
  if (totalPortions < orderConfig.minPortions) {
    throw new AppError(
      'MIN_ORDER_NOT_MET',
      `Minimal pemesanan ${orderConfig.minPortions} porsi untuk tanggal ini.`,
      { hint: `Tambah ${orderConfig.minPortions - totalPortions} porsi lagi.` },
    );
  }
  if (totalPortions > orderConfig.maxPortionsPerOrder) {
    throw new AppError('ORDER_TOO_LARGE', `Satu order maksimal ${orderConfig.maxPortionsPerOrder} porsi.`, {
      hint: 'Pesanan lebih besar silakan minta quotation agar harga & jadwal disepakati.',
    });
  }

  if (session.otpVerifiedAt === null) {
    const settings = await getSettingsMap(exec);
    const threshold = Number(settings['otp.adaptive_expiry_threshold'] ?? 2);
    const maxActiveHolds = Number(settings['ratelimit.active_holds_per_phone'] ?? 1);
    const [recentExpired, activeHolds] = await Promise.all([
      countRecentExpiredHolds(exec, session.customer.id),
      countActiveHolds(exec, session.customer.id),
    ]);
    if (recentExpired >= threshold || activeHolds >= maxActiveHolds + 1) {
      throw new AppError('OTP_REQUIRED', 'Verifikasi nomor HP diperlukan untuk melanjutkan.', {
        hint: 'Kami mengirim kode OTP ke WhatsApp/SMS nomor Anda.',
      });
    }
  }

  if (input.delivery.windowId) {
    const window = await getWindowById(exec, input.delivery.windowId);
    if (!window || window.remainingStops <= 0) {
      throw new AppError('CAPACITY_FULL', 'Jendela antar yang dipilih sudah penuh.', {
        hint: 'Pilih jendela antar lain.',
      });
    }
  }

  // Ongkir mengikuti zona tunggal (PRD §2 butir 8): default gratis.
  const settings = await getSettingsMap(exec);
  const zoneFee = Number(settings['delivery.fee'] ?? 0);
  const area = input.delivery.address.district
    ? await resolveServiceArea(exec, { district: input.delivery.address.district })
    : null;
  const deliveryFee = area?.inZone === false ? 0 : zoneFee;
  if (area?.inZone === false) {
    throw new AppError('VALIDATION_ERROR', area.message, {
      hint: 'Ubah alamat ke area layanan, atau hubungi admin.',
    });
  }

  const subtotal = lines.reduce((sum, line) => sum + line.lineTotal, 0);
  const total = subtotal + deliveryFee;
  const statusToken = deriveStatusToken(idempotencyKey);
  const requestHash = requestHashOf(input);

  type TxResult = { kind: 'created'; order: OrderRow } | { kind: 'replay'; orderId: string };

  const result = await withTransaction(exec, async (tx): Promise<TxResult> => {
    const claim = await claimIdempotencyKey(tx, { key: idempotencyKey, requestHash });
    if (claim.state === 'conflict') {
      throw new AppError(
        'IDEMPOTENCY_CONFLICT',
        'Kunci idempotensi ini sudah dipakai untuk permintaan yang berbeda.',
        { hint: 'Gunakan Idempotency-Key baru untuk pemesanan baru.' },
      );
    }
    if (claim.state === 'in_progress') {
      throw new AppError('IDEMPOTENCY_CONFLICT', 'Permintaan dengan kunci ini sedang diproses.', {
        hint: 'Tunggu sebentar lalu cek status pesanan Anda.',
      });
    }
    if (claim.state === 'replay') {
      return { kind: 'replay', orderId: claim.orderId };
    }

    const order = await createPendingOrder(tx, {
      customerId: session.customer.id,
      serviceDate: input.serviceDate,
      source: 'web',
      statusToken,
      items: lines,
      portions: totalPortions,
      subtotal,
      deliveryFee,
      total,
      deliveryWindowId: input.delivery.windowId ?? null,
      addressLine: input.delivery.address.line,
      district: input.delivery.address.district ?? null,
      recipientName: input.delivery.recipientName ?? session.customer.name,
      recipientPhone: input.delivery.recipientPhone ?? session.customer.phone,
      notes: input.notes ?? null,
      consentAt: new Date(),
      createdIp: params.ctx.ip ?? null,
      hold: true,
      partition: 'regular',
      holdMinutes: orderConfig.holdMinutes,
    });

    await attachOrderToIdempotencyKey(tx, idempotencyKey, order.id);

    return { kind: 'created', order };
  });

  if (result.kind === 'replay') {
    const order = await getOrderRowById(exec, result.orderId);
    if (!order) throw new AppError('NOT_FOUND', 'Order untuk kunci idempotensi ini tidak ditemukan.');
    const payment = await getLatestPaymentForOrder(exec, order.id);
    return {
      order: await buildOrderDto(exec, order),
      statusToken,
      statusUrl: statusUrl(statusToken),
      paymentInstructions: payment ? toInstructionsDto(payment) : null,
    };
  }

  const order = result.order;

  let instructions = null;
  try {
    const created = await createPaymentForOrder(exec, order, { method: input.paymentMethod, vaBank: input.vaBank, customerName: input.delivery.recipientName ?? session.customer.name });
    instructions = created.instructions;
  } catch (error) {
    // Order tetap sah; pelanggan bisa membuat ulang tagihan dari halaman status.
    console.error('[checkout] gagal membuat tagihan', error);
    await recordAudit(exec, {
      actor: { type: 'system', label: 'payment-gateway' },
      entity: 'order',
      entityId: order.id,
      action: 'payment_creation_failed',
      after: { orderNo: order.orderNo, message: (error as Error).message },
      requestId: params.ctx.requestId ?? null,
    });
  }

  if (session.customer.email) {
    await enqueueNotification(exec, {
      channel: 'email',
      recipient: session.customer.email,
      template: 'order_created',
      payload: {
        orderNo: order.orderNo,
        serviceDate: order.serviceDate,
        portions: order.portions,
        total: order.total,
        holdExpiresAt: order.holdExpiresAt?.toISOString() ?? null,
      },
    });
  }

  const dto: CreatedOrderDto = {
    order: await buildOrderDto(exec, order),
    statusToken,
    statusUrl: statusUrl(statusToken),
    paymentInstructions: instructions,
  };

  await storeIdempotencyResponse(exec, idempotencyKey, dto as unknown as Record<string, unknown>);

  return dto;
}

/* ── pembatalan ──────────────────────────────────────────────────────── */

export interface CancelOrderParams {
  token?: string;
  orderId?: string;
  sessionCustomerId?: string;
  actor: { type: 'staff' | 'customer'; id?: string | null; label: string };
  reason: string;
  byAdmin?: boolean;
  requestId?: string | null;
}

/**
 * Menyelaraskan payment attempt dengan order yang dibatalkan:
 * - pending → expired, agar tidak tampil sebagai tagihan aktif;
 * - paid → refund queued + refunded, tanpa duplikasi refund.
 * Baris lama tidak dihapus, sehingga histori attempt tetap utuh.
 */
async function reconcilePaymentsAfterCancellation(
  exec: Executor,
  order: OrderRow,
  reason: string,
): Promise<Awaited<ReturnType<typeof listPaymentsForOrder>>> {
  const attempts = await listPaymentsForOrder(exec, order.id);
  const refunds = await getRefundsForOrder(exec, order.id);
  const refundedPaymentIds = new Set(refunds.map((refund) => refund.paymentId));
  const pendingAttempts: Awaited<ReturnType<typeof listPaymentsForOrder>> = [];

  for (const payment of attempts) {
    if (payment.status === 'pending') {
      // External provider calls are deliberately deferred until after the
      // order-cancellation transaction commits.
      pendingAttempts.push(payment);
      continue;
    }

    if (payment.status === 'paid' && !refundedPaymentIds.has(payment.id)) {
      await createRefund(exec, {
        orderId: order.id,
        paymentId: payment.id,
        amount: payment.amount,
        reason: `Pembatalan: ${reason}`,
      });
      // A queued refund is not a completed refund. Keep payment status paid
      // until completeRefund confirms the money has actually been returned.
      refundedPaymentIds.add(payment.id);
    }
  }

  return pendingAttempts;
}

async function cancelProviderChargesAfterCommit(
  exec: Executor,
  attempts: Awaited<ReturnType<typeof listPaymentsForOrder>>,
  reason: string,
): Promise<void> {
  const paymentGateway = getPaymentGateway();

  for (const payment of attempts) {
    let providerCancelled = false;
    let failure: string | null = null;

    if (!paymentGateway.cancelCharge) {
      failure = 'Gateway tidak mendukung pembatalan tagihan.';
    } else {
      try {
        providerCancelled = await paymentGateway.cancelCharge({
          gatewayRef: payment.gatewayRef,
          reason: `Order dibatalkan: ${reason}`,
        });
        if (!providerCancelled) failure = 'Gateway belum mengonfirmasi pembatalan tagihan.';
      } catch {
        // Provider exceptions can contain request/credential details; keep audit data generic.
        failure = 'Gateway error saat membatalkan tagihan.';
      }
    }

    // Do not label a provider invoice expired unless cancellation is confirmed.
    const changed = providerCancelled
      ? await markPaymentStatus(exec, payment.id, 'expired')
      : false;

    await recordAudit(exec, {
      actor: { type: 'system', label: 'payment-lifecycle' },
      entity: 'payment',
      entityId: payment.id,
      action: changed ? 'payment_closed_by_order_cancel' : 'payment_cancel_unconfirmed',
      before: { status: payment.status, gatewayRef: payment.gatewayRef },
      after: {
        status: changed ? 'expired' : 'pending',
        providerCancelConfirmed: providerCancelled,
        failure,
        reason,
      },
    });
  }
}

export async function cancelOrder(exec: Database, params: CancelOrderParams): Promise<OrderRow> {
  const order = params.orderId
    ? await getOrderRowById(exec, params.orderId)
    : params.token
      ? await getOrderRowByToken(exec, params.token)
      : null;

  if (!order) throw new AppError('NOT_FOUND', 'Order tidak ditemukan.');
  if (params.sessionCustomerId && order.customerId !== params.sessionCustomerId) {
    throw new AppError('NOT_FOUND', 'Order tidak ditemukan pada sesi ini.');
  }

  const result = await withTransaction(exec, async (tx) => {
    const cancelled = await cancelOrderState(tx, order, {
      actor: {
        type: params.actor.type,
        id: params.actor.id ?? null,
        label: params.actor.label,
        requestId: params.requestId ?? null,
      },
      reason: params.reason,
      byAdmin: params.byAdmin ?? false,
    });

    const pendingAttempts = await reconcilePaymentsAfterCancellation(tx, cancelled, params.reason);
    return { cancelled, pendingAttempts };
  });

  // Provider side effects happen after the database transaction. A provider
  // failure leaves the attempt pending so a late settlement can still be
  // reconciled/refunded instead of falsely claiming the invoice expired.
  await cancelProviderChargesAfterCommit(exec, result.pendingAttempts, params.reason);
  const updated = result.cancelled;

  if (updated.status === 'cancelled_refunded') {
    const customer = await getCustomerById(exec, updated.customerId);
    if (customer) {
      const payload = { orderNo: updated.orderNo, reason: params.reason };
      if (customer.email) {
        await enqueueNotification(exec, {
          channel: 'email',
          recipient: customer.email,
          template: 'order_cancelled',
          payload,
        });
      }
      await enqueueNotification(exec, {
        channel: 'whatsapp',
        recipient: customer.phone,
        template: 'order_cancelled',
        payload,
      });
    }
  }
  return updated;
}

/* ── webhook pembayaran (PRD §4.3) ───────────────────────────────────── */

/** Refund idempoten per payment attempt; retry webhook tidak menggandakan refund. */
async function ensureRefundForPayment(
  exec: Executor,
  input: { orderId: string; paymentId: string; amount: number; reason: string },
): Promise<void> {
  const refunds = await getRefundsForOrder(exec, input.orderId);
  if (refunds.some((refund) => refund.paymentId === input.paymentId)) return;
  await createRefund(exec, {
    orderId: input.orderId,
    paymentId: input.paymentId,
    amount: input.amount,
    reason: input.reason,
  });
}

export type WebhookOutcome =
  | 'processed'
  | 'duplicate'
  | 'ignored'
  | 'late_paid'
  | 'late_unavailable'
  | 'in_progress';

export interface WebhookResult {
  outcome: WebhookOutcome;
  orderId?: string;
}

export async function handlePaymentWebhook(
  exec: Database,
  input: {
    rawBody: string;
    signature: string | null;
    context?: import('../payments/index').WebhookRequestContext;
  },
): Promise<WebhookResult> {
  const gateway = getPaymentGateway();
  if (!gateway.verifyWebhook(input.rawBody, input.signature, input.context)) {
    await recordAudit(exec, {
      actor: { type: 'system', label: 'webhook' },
      entity: 'payment_webhook',
      entityId: 'invalid-signature',
      action: 'webhook_rejected',
      after: { reason: 'invalid_signature' },
    });
    throw new AppError('UNAUTHORIZED', 'Signature webhook tidak valid.');
  }

  let parsed: unknown;
  try {
    const normalized = gateway.normalizeWebhook
      ? gateway.normalizeWebhook(input.rawBody, input.signature, input.context)
      : JSON.parse(input.rawBody);
    // Adapter mengembalikan null untuk event yang valid tapi tidak mengubah
    // pembayaran (mis. webhook.test). Tetap di-acknowledge tanpa efek.
    if (normalized === null && gateway.normalizeWebhook) return { outcome: 'ignored' };
    parsed = normalized;
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Payload webhook tidak sesuai kontrak.');
  }

  const parsedBody = webhookPaymentSchema.safeParse(parsed);
  if (!parsedBody.success) {
    throw new AppError('VALIDATION_ERROR', 'Payload webhook tidak sesuai kontrak.', {
      details: { issues: parsedBody.error.issues.map((issue) => issue.message) },
    });
  }
  const data: WebhookPaymentInput = parsedBody.data;

  // Single-flight: hanya satu pemroses per event. Event yang sudah selesai
  // dianggap duplikat; event yang sedang dipegang proses lain ditolak halus
  // agar provider mengirim ulang nanti.
  const claim = await claimWebhookEvent(exec, {
    eventId: data.eventId,
    gatewayRef: data.gatewayRef,
    eventType: data.status,
    payload: data as unknown as Record<string, unknown>,
  });
  if (claim.state === 'processed') return { outcome: 'duplicate' };
  if (claim.state === 'in_flight') return { outcome: 'in_progress' };

  try {
    return await processClaimedWebhook(exec, data, claim.leaseToken);
  } catch (error) {
    // Lepas lease agar retry provider dapat memproses ulang tanpa menunggu
    // kedaluwarsa. Kegagalan pelepasan tidak menutupi error asli.
    await releaseWebhookClaim(exec, data.eventId, claim.leaseToken, 'processing_failed').catch(() => {});
    throw error;
  }
}

export interface PaymentInquiryReconciliationResult {
  status: 'settled' | 'pending' | 'refunded' | 'cancelled' | 'failed' | 'not_found';
  outcome: WebhookOutcome | 'unchanged' | 'in_progress';
  orderId?: string;
}

/**
 * Reconciliation for a create request whose provider outcome is ambiguous.
 * It never retries create-charge; it only queries DOKU and routes a confirmed
 * terminal result through the existing webhook lifecycle pipeline.
 */
export async function reconcilePaymentByInquiry(
  exec: Database,
  paymentId: string,
): Promise<PaymentInquiryReconciliationResult> {
  const inquiry = await inquirePaymentCharge(exec, paymentId);
  const { payment, gatewayRef, result } = inquiry;
  const provider = getPaymentGateway().name;

  if (result.status === 'not_found') {
    await recordAudit(exec, {
      actor: { type: 'staff', label: 'payment-reconciliation' },
      entity: 'payment',
      entityId: payment.id,
      action: 'payment_inquiry_not_found',
      after: { provider, method: payment.method, partnerReferenceNo: inquiry.partnerReferenceNo },
    });
    return { status: result.status, outcome: 'unchanged', orderId: payment.orderId };
  }

  await markPaymentChargeReconciled(exec, payment.id, gatewayRef);

  if (result.status === 'pending' || result.status === 'refunded') {
    await recordAudit(exec, {
      actor: { type: 'staff', label: 'payment-reconciliation' },
      entity: 'payment',
      entityId: payment.id,
      action: 'payment_inquiry_result',
      after: { provider, method: payment.method, status: result.status, gatewayRef },
    });
    return { status: result.status, outcome: 'unchanged', orderId: payment.orderId };
  }

  const data: WebhookPaymentInput = {
    eventId: `${provider}-inquiry-${payment.id}-${result.status}-${result.paidAt ?? 'no-paid-time'}`,
    gatewayRef,
    status: result.status === 'settled' ? 'settled' : 'failed',
    amount: result.amount ?? payment.amount,
    ...(result.paidAt ? { paidAt: result.paidAt } : {}),
  };
  const claim = await claimWebhookEvent(exec, {
    eventId: data.eventId,
    gatewayRef: data.gatewayRef,
    eventType: data.status,
    payload: data as unknown as Record<string, unknown>,
  });
  if (claim.state === 'processed') {
    return { status: result.status, outcome: 'duplicate', orderId: payment.orderId };
  }
  if (claim.state === 'in_flight') {
    return { status: result.status, outcome: 'in_progress', orderId: payment.orderId };
  }

  try {
    const processed = await processClaimedWebhook(exec, data, claim.leaseToken);
    return { status: result.status, outcome: processed.outcome, orderId: processed.orderId ?? payment.orderId };
  } catch (error) {
    await releaseWebhookClaim(exec, data.eventId, claim.leaseToken, 'inquiry_processing_failed').catch(() => {});
    throw error;
  }
}

export interface DokuVaReconciliationSummary {
  scanned: number;
  settled: number;
  unchanged: number;
  failed: number;
}

export interface DokuQrisReconciliationSummary {
  scanned: number;
  settled: number;
  unchanged: number;
  failed: number;
}

const MAX_CONCURRENT_RECONCILIATION = 3;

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

/**
 * Fallback untuk notifikasi DOKU yang tidak sampai: tanyakan Check Status VA
 * untuk tagihan pending yang baru dibuat, lalu serahkan hasilnya ke pipeline
 * webhook yang sama. Aman dijalankan berulang oleh worker.
 */
export async function reconcilePendingDokuVaPayments(
  exec: Database,
  options: { limit?: number } = {},
): Promise<DokuVaReconciliationSummary> {
  const summary: DokuVaReconciliationSummary = { scanned: 0, settled: 0, unchanged: 0, failed: 0 };
  if (!getPaymentGateway().capabilities.supportsInquiry) return summary;

  const paymentIds = await listPendingDokuVaPayments(exec, { limit: options.limit });
  if (paymentIds.length === 0) return summary;

  const results = await mapWithConcurrency(paymentIds, async (paymentId) => {
    try {
      const result = await reconcilePaymentByInquiry(exec, paymentId);
      if (result.status === 'settled' && ['processed', 'duplicate', 'late_paid', 'late_unavailable'].includes(result.outcome)) {
        return { type: 'settled' as const };
      }
      return { type: 'unchanged' as const };
    } catch {
      return { type: 'failed' as const };
    }
  }, MAX_CONCURRENT_RECONCILIATION);

  for (const result of results) {
    summary.scanned += 1;
    summary[result.type] += 1;
  }
  return summary;
}

/**
 * Fallback untuk notifikasi QRIS DOKU yang tidak sampai: tanyakan QRIS Query
 * untuk tagihan pending yang baru dibuat, lalu serahkan hasilnya ke pipeline
 * webhook yang sama. Aman dijalankan berulang oleh worker.
 */
export async function reconcilePendingDokuQrisPayments(
  exec: Database,
  options: { limit?: number } = {},
): Promise<DokuQrisReconciliationSummary> {
  const summary: DokuQrisReconciliationSummary = { scanned: 0, settled: 0, unchanged: 0, failed: 0 };
  if (!getPaymentGateway().capabilities.supportsInquiry) return summary;

  const paymentIds = await listPendingDokuQrisPayments(exec, { limit: options.limit });
  if (paymentIds.length === 0) return summary;

  const results = await mapWithConcurrency(paymentIds, async (paymentId) => {
    try {
      const result = await reconcilePaymentByInquiry(exec, paymentId);
      if (result.status === 'settled' && ['processed', 'duplicate', 'late_paid', 'late_unavailable'].includes(result.outcome)) {
        return { type: 'settled' as const };
      }
      return { type: 'unchanged' as const };
    } catch {
      return { type: 'failed' as const };
    }
  }, MAX_CONCURRENT_RECONCILIATION);

  for (const result of results) {
    summary.scanned += 1;
    summary[result.type] += 1;
  }
  return summary;
}

async function processClaimedWebhook(
  exec: Database,
  data: WebhookPaymentInput,
  leaseToken: string,
): Promise<WebhookResult> {
  const markProcessed = () => markWebhookProcessed(exec, data.eventId, leaseToken);

  const payment = await getPaymentByGatewayRef(exec, data.gatewayRef);
  if (!payment) {
    await markProcessed();
    return { outcome: 'ignored' };
  }
  if (payment.amount !== data.amount) {
    await recordAudit(exec, {
      actor: { type: 'webhook', label: 'payment-webhook' },
      entity: 'payment',
      entityId: payment.id,
      action: 'webhook_amount_mismatch',
      after: { expected: payment.amount, received: data.amount, gatewayRef: payment.gatewayRef },
    });
    await markProcessed();
    return { outcome: 'ignored', orderId: payment.orderId };
  }

  const order = await getOrderRowById(exec, payment.orderId);
  if (!order) {
    await markProcessed();
    return { outcome: 'ignored' };
  }

  if (data.status === 'failed' || data.status === 'expired') {
    // Event datang tidak berurutan: jangan menurunkan pembayaran yang sudah lunas.
    const alreadySettled =
      isSettledPayment(payment.status) ||
      ['paid', 'paid_after_expiry', 'in_production', 'out_for_delivery', 'delivered'].includes(order.status);
    if (alreadySettled) {
      await markProcessed();
      return { outcome: 'ignored', orderId: order.id };
    }
    await markPaymentStatus(exec, payment.id, data.status === 'failed' ? 'failed' : 'expired');
    await recordAudit(exec, {
      actor: { type: 'webhook', label: 'payment-webhook' },
      entity: 'payment',
      entityId: payment.id,
      action: `payment_${data.status}`,
      after: { orderNo: order.orderNo, gatewayRef: payment.gatewayRef },
    });
    await markProcessed();
    return { outcome: 'processed', orderId: order.id };
  }

  const paidAt = data.paidAt ? new Date(data.paidAt) : new Date();

  // Payment yang sudah final tidak boleh dibangkitkan/direfund ulang oleh
  // event settled yang datang terlambat.
  if (payment.status === 'refunded' || payment.status === 'partially_refunded') {
    await markProcessed();
    return { outcome: 'ignored', orderId: order.id };
  }

  if (order.status === 'paid' || order.status === 'paid_after_expiry') {
    // Attempt lain ternyata ikut terbayar. Uang tetap dicatat, lalu refund
    // dibuat sekali agar tidak ada pembayaran ganda tanpa jejak.
    if (payment.status !== 'paid') {
      await withTransaction(exec, async (tx) => {
        await markPaymentPaid(tx, payment.id, {
          paidAt,
          payload: data as unknown as Record<string, unknown>,
        });
        await ensureRefundForPayment(tx, {
          orderId: order.id,
          paymentId: payment.id,
          amount: payment.amount,
          reason: 'Pembayaran ganda untuk order yang sudah lunas',
        });
      });
    }
    await markProcessed();
    return { outcome: 'duplicate', orderId: order.id };
  }

  if (order.status === 'cancelled_refunded') {
    await withTransaction(exec, async (tx) => {
      await markPaymentPaid(tx, payment.id, { paidAt, payload: data as unknown as Record<string, unknown> });
      await ensureRefundForPayment(tx, {
        orderId: order.id,
        paymentId: payment.id,
        amount: payment.amount,
        reason: 'Pembayaran masuk setelah order dibatalkan',
      });
    });
    await markProcessed();
    return { outcome: payment.status === 'paid' ? 'duplicate' : 'processed', orderId: order.id };
  }

  const holdValid =
    order.status === 'pending_payment' &&
    order.holdExpiresAt !== null &&
    order.holdExpiresAt.getTime() > Date.now();

  if (holdValid) {
    await withTransaction(exec, async (tx) => {
      await markPaymentPaid(tx, payment.id, { paidAt, payload: data as unknown as Record<string, unknown> });
      await markOrderPaid(tx, order.id, { paidAt });
    });
    await markProcessed();
    return { outcome: 'processed', orderId: order.id };
  }

  // Pembayaran telat: lepas hold kedaluwarsa lalu coba reservasi ulang atomik.
  const late = await withTransaction(exec, async (tx) => {
    await expireStaleHolds(tx, order.serviceDate);
    const fresh = await getOrderRowById(tx, order.id);
    if (!fresh) throw new AppError('NOT_FOUND', 'Order tidak ditemukan.');

    if (fresh.status === 'paid' || fresh.status === 'paid_after_expiry') {
      if (payment.status !== 'paid') {
        await markPaymentPaid(tx, payment.id, { paidAt });
        await ensureRefundForPayment(tx, {
          orderId: order.id,
          paymentId: payment.id,
          amount: payment.amount,
          reason: 'Pembayaran ganda untuk order yang sudah lunas',
        });
      }
      return { outcome: 'duplicate' as WebhookOutcome };
    }
    if (fresh.status === 'cancelled_refunded') {
      await markPaymentPaid(tx, payment.id, { paidAt });
      await ensureRefundForPayment(tx, {
        orderId: order.id,
        paymentId: payment.id,
        amount: payment.amount,
        reason: 'Pembayaran masuk setelah order dibatalkan',
      });
      return { outcome: 'processed' as WebhookOutcome };
    }

    const partition = order.source === 'po' ? 'po' : 'regular';
    const reserved = await reservePortions(tx, {
      date: order.serviceDate,
      portions: order.portions,
      partition,
      hold: false,
      ignoreCutoff: true,
    });

    if (reserved.ok) {
      if (order.deliveryWindowId) {
        const stop = await reserveStop(tx, order.deliveryWindowId);
        if (!stop) {
          await releasePortions(tx, {
            date: order.serviceDate,
            portions: order.portions,
            partition,
            held: false,
          });
          await markPaymentPaid(tx, payment.id, { paidAt });
          await markOrderPaidAfterExpiry(tx, order.id, { paidAt });
          await createRefund(tx, {
            orderId: order.id,
            paymentId: payment.id,
            amount: payment.amount,
            reason: 'Pembayaran telat: jendela antar penuh',
          });
          return { outcome: 'late_unavailable' as WebhookOutcome };
        }
      }
      await markPaymentPaid(tx, payment.id, { paidAt });
      await markOrderPaid(tx, order.id, { paidAt });
      return { outcome: 'late_paid' as WebhookOutcome };
    }

    await markPaymentPaid(tx, payment.id, { paidAt });
    await markOrderPaidAfterExpiry(tx, order.id, { paidAt });
    await createRefund(tx, {
      orderId: order.id,
      paymentId: payment.id,
      amount: payment.amount,
      reason: 'Pembayaran telat: kapasitas tanggal sudah penuh',
    });
    return { outcome: 'late_unavailable' as WebhookOutcome };
  });

  await markProcessed();
  return { outcome: late.outcome, orderId: order.id };
}

/**
 * Simulasi pembayaran untuk mode mock (hanya di luar production).
 * Membentuk body webhook yang ditandatangani server sendiri.
 */
export async function settleMockPayment(exec: Database, gatewayRef: string): Promise<WebhookResult> {
  if (getEnv().NODE_ENV === 'production') {
    throw new AppError('FORBIDDEN', 'Simulasi pembayaran tidak tersedia di production.');
  }
  const payment = await getPaymentByGatewayRef(exec, gatewayRef);
  if (!payment) throw new AppError('NOT_FOUND', 'Tagihan tidak ditemukan.');
  if (payment.status !== 'pending') {
    return {
      outcome: payment.status === 'paid' ? 'duplicate' : 'ignored',
      orderId: payment.orderId,
    };
  }

  const body: WebhookPaymentInput = {
    eventId: `mock-${Date.now()}-${randomToken(6)}`,
    gatewayRef,
    status: 'settled',
    amount: payment.amount,
    method: payment.method,
    paidAt: new Date().toISOString(),
  };
  const rawBody = JSON.stringify(body);
  return handlePaymentWebhook(exec, { rawBody, signature: signWebhookPayload(rawBody) });
}

/* ── pembuatan tagihan ulang ─────────────────────────────────────────── */

export async function retryOrderPayment(
  exec: Database,
  input: { orderId: string; token?: string; sessionCustomerId?: string; method?: PaymentMethod; vaBank?: import('@catering/contracts').VirtualAccountBank },
) {
  const order = input.token
    ? await getOrderRowByToken(exec, input.token)
    : await getOrderRowById(exec, input.orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Order tidak ditemukan.');
  if (input.sessionCustomerId && order.customerId !== input.sessionCustomerId) {
    throw new AppError('NOT_FOUND', 'Order tidak ditemukan pada sesi ini.');
  }
  if (order.status !== 'pending_payment') {
    throw new AppError('INVALID_STATE', 'Tagihan hanya bisa dibuat ulang saat menunggu pembayaran.');
  }
  if (!order.holdExpiresAt || order.holdExpiresAt.getTime() < Date.now()) {
    throw new AppError('INVALID_STATE', 'Hold sudah habis. Silakan buat pesanan baru.', {
      hint: 'Porsi sudah dilepas kembali ke kapasitas.',
    });
  }

  const customer = await getCustomerById(exec, order.customerId);

  // QRIS pending yang masih berlaku diperbarui QR-nya pada payment yang sama.
  // Tagihan baru hanya dibuat bila renew tidak tersedia.
  const activeAttempts = await listPaymentsForOrder(exec, order.id);
  const renewable = activeAttempts.find((attempt) =>
    canRenewActiveAttempt(attempt, { ...(input.method ? { method: input.method } : {}), hasVaBank: Boolean(input.vaBank) }),
  );
  if (renewable) {
    const renewed = await renewPendingQrisPayment(exec, renewable.id);
    await recordAudit(exec, {
      actor: { type: 'customer', id: order.customerId, label: 'Pelanggan' },
      entity: 'order',
      entityId: order.id,
      action: 'payment_qr_renewed',
      after: { orderNo: order.orderNo, gatewayRef: renewed.payment.gatewayRef, method: renewed.payment.method },
    });
    return renewed;
  }

  const created = await createPaymentForOrder(exec, order, {
    ...(input.method ? { method: input.method } : {}),
    ...(input.vaBank ? { vaBank: input.vaBank } : {}),
    customerName: order.recipientName ?? customer?.name ?? '',
  });
  await recordAudit(exec, {
    actor: { type: 'customer', id: order.customerId, label: 'Pelanggan' },
    entity: 'order',
    entityId: order.id,
    action: 'payment_retry',
    after: { orderNo: order.orderNo, gatewayRef: created.payment.gatewayRef, method: created.payment.method },
  });
  return created;
}

/* ── order manual / PO dari admin ────────────────────────────────────── */

export async function createAdminOrder(
  exec: Database,
  input: AdminCreateOrderInput,
  actor: { id: string; label: string },
): Promise<CreatedOrderDto> {
  const customer = await ensureCustomer(exec, {
    name: input.customerName,
    phone: input.customerPhone,
    email: input.customerEmail || null,
  });

  await ensureDay(exec, input.serviceDate);
  const menuIds = [...new Set(input.items.map((item) => item.menuItemId))];
  const catalog = await getMenuItemsByIds(exec, menuIds);
  const byId = new Map(catalog.map((item) => [item.id, item]));

  const lines = input.items.map((item) => {
    const product = byId.get(item.menuItemId);
    if (!product) throw new AppError('VALIDATION_ERROR', 'Hidangan tidak ditemukan.');
    return {
      menuItemId: product.id,
      nameSnapshot: product.name,
      unitPrice: product.price,
      portions: item.portions,
      lineTotal: product.price * item.portions,
    };
  });

  const portions = lines.reduce((sum, line) => sum + line.portions, 0);
  if (portions <= 0) throw new AppError('VALIDATION_ERROR', 'Jumlah porsi harus lebih dari 0.');
  const subtotal = lines.reduce((sum, line) => sum + line.lineTotal, 0);
  const hold = input.paymentMethod !== 'cash';
  const token = deriveStatusToken(`admin:${randomToken(12)}`);

  const order = await withTransaction(exec, async (tx) => {
    const created = await createPendingOrder(tx, {
      customerId: customer.id,
      serviceDate: input.serviceDate,
      source: input.source,
      statusToken: token,
      items: lines,
      portions,
      subtotal,
      deliveryFee: 0,
      total: subtotal,
      deliveryWindowId: input.windowId ?? null,
      addressLine: input.addressLine,
      district: input.district ?? null,
      recipientName: input.customerName,
      recipientPhone: customer.phone,
      notes: input.notes ?? null,
      consentAt: new Date(),
      createdIp: null,
      hold,
      partition: input.source === 'po' ? 'po' : 'regular',
      holdMinutes: 60,
      ignoreCutoff: true,
    });

    // Tunai bukan metode gateway (Piti hanya qris/va). Catat di transaksi yang
    // sama dengan order agar order lunas tidak pernah tercipta tanpa payment
    // dan tanpa kemungkinan kapasitas terkunci akibat kegagalan pasca-commit.
    if (!hold) {
      await recordCashPayment(tx, { orderId: created.id, amount: created.total });
    }
    return created;
  });

  if (hold) {
    // Order PO/manual non-tunai wajib membuat tagihan gateway (VA/QRIS) seperti
    // checkout tamu. Tanpa ini tidak ada baris payment maupun outbox charge,
    // sehingga Piti tidak pernah menerima charge dan nomor VA tidak muncul.
    try {
      await createPaymentForOrder(exec, order, {
        method: input.paymentMethod,
        ...(input.vaBank ? { vaBank: input.vaBank } : {}),
        customerName: input.customerName,
      });
    } catch (error) {
      // Order sudah ter-commit, jadi batalkan dan lepaskan reservasinya. Tanpa
      // kompensasi ini admin yang mengganti metode akan ditolak CAPACITY_FULL
      // karena porsi attempt gagal tetap terkunci.
      console.error('[admin-order] gagal membuat tagihan', error);
      await recordAudit(exec, {
        actor: { type: 'system', label: 'payment-gateway' },
        entity: 'order',
        entityId: order.id,
        action: 'payment_creation_failed',
        after: {
          orderNo: order.orderNo,
          method: input.paymentMethod,
          message: (error as Error).message,
        },
      });
      try {
        await withTransaction(exec, async (tx) => {
          await cancelOrderState(tx, order, {
            actor: { type: 'staff', id: actor.id, label: actor.label },
            reason: 'Gagal membuat tagihan pembayaran saat order dibuat',
            byAdmin: true,
          });
        });
      } catch (cancelError) {
        console.error('[admin-order] gagal membatalkan order setelah charge gagal', cancelError);
      }
      throw error;
    }
  } else {
    const paidPayment = await getLatestPaymentForOrder(exec, order.id);
    if (paidPayment) {
      await recordAudit(exec, {
        actor: { type: 'staff', id: actor.id, label: actor.label },
        entity: 'payment',
        entityId: paidPayment.id,
        action: 'cash_payment_recorded',
        after: { orderNo: order.orderNo, amount: order.total },
      });
    }
  }

  await recordAudit(exec, {
    actor: { type: 'staff', id: actor.id, label: actor.label },
    entity: 'order',
    entityId: order.id,
    action: 'order_created_admin',
    after: { orderNo: order.orderNo, source: input.source, portions, total: order.total },
  });

  const payment = await getLatestPaymentForOrder(exec, order.id);
  return {
    order: await buildOrderDto(exec, order),
    statusToken: token,
    statusUrl: statusUrl(token),
    paymentInstructions: payment ? toInstructionsDto(payment) : null,
  };
}

/** Dipakai halaman status: pastikan token hanya mengakses order miliknya. */
export async function requireOrderByTokenForCustomer(
  exec: Executor,
  token: string,
  customerId: string,
): Promise<OrderRow> {
  const order = await getOrderRowByToken(exec, token);
  if (!order || order.customerId !== customerId) {
    throw new AppError('NOT_FOUND', 'Order tidak ditemukan.');
  }
  return order;
}

/**
 * Replay idempotensi tanpa menyentuh CAPTCHA/rate limit: permintaan yang
 * sama persis dengan kunci yang sama harus mengembalikan hasil yang sama,
 * bukan error karena token CAPTCHA sudah terpakai.
 */
export async function replayIdempotentOrder(
  exec: Executor,
  input: CreateOrderInput,
  idempotencyKey: string,
): Promise<CreatedOrderDto | null> {
  const existing = await getIdempotencyRecord(exec, idempotencyKey);
  if (!existing) return null;

  const requestHash = requestHashOf(input);
  if (existing.requestHash !== requestHash) {
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'Kunci idempotensi ini sudah dipakai untuk permintaan yang berbeda.',
      { hint: 'Gunakan Idempotency-Key baru untuk pemesanan baru.' },
    );
  }

  if (existing.response) return existing.response as unknown as CreatedOrderDto;
  if (existing.orderId) {
    const order = await getOrderRowById(exec, existing.orderId);
    if (order) {
      const payment = await getLatestPaymentForOrder(exec, order.id);
      const token = deriveStatusToken(idempotencyKey);
      return {
        order: await buildOrderDto(exec, order),
        statusToken: token,
        statusUrl: statusUrl(token),
        paymentInstructions: payment ? toInstructionsDto(payment) : null,
      };
    }
  }
  throw new AppError('IDEMPOTENCY_CONFLICT', 'Permintaan dengan kunci ini sedang diproses.', {
    hint: 'Tunggu sebentar lalu cek status pesanan Anda.',
  });
}
