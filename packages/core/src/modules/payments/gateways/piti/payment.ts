import { z } from 'zod';
import { AppError } from '../../../../lib/ids';
import type { ChargeInput, ChargeResult, PaymentInquiryResult, RenewChargeInput } from '../types';
import type { PitiConfig, PitiVaBank } from './config';

export const PITI_CREATE_PAYMENT_PATH = '/v1/payments';

type PitiMethod = 'qris' | 'va';

const METHOD_LIMITS = {
  qris: { minAmount: 1_000, maxAmount: 10_000_000, maxExpiresIn: 3_600 },
  va: { minAmount: 10_000, maxAmount: 100_000_000, maxExpiresIn: 7_200 },
} as const;
const MIN_EXPIRES_IN_SECONDS = 60;

export interface PitiCreatePaymentRequest {
  amount: number;
  reference: string;
  method: PitiMethod;
  expires_in: number;
  va_bank?: PitiVaBank;
  customer?: { name: string };
}

export function formatRupiah(amount: number): string {
  return `Rp${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

function paymentError(message: string): AppError {
  return new AppError('PAYMENT_ERROR', message);
}

/**
 * Membangun body `POST /v1/payments`. Semua validasi dilakukan sebelum request
 * keluar, sehingga input yang salah tidak pernah menyentuh jaringan.
 */
export function buildPitiCreatePaymentRequest(
  input: ChargeInput,
  config: Pick<PitiConfig, 'vaBanks'>,
  now: Date,
): PitiCreatePaymentRequest {
  if (input.method !== 'qris' && input.method !== 'va') {
    throw paymentError('Metode pembayaran Piti belum didukung.');
  }
  const limits = METHOD_LIMITS[input.method];
  if (
    !Number.isSafeInteger(input.amount) ||
    input.amount < limits.minAmount ||
    input.amount > limits.maxAmount
  ) {
    throw paymentError(
      `Nominal ${input.method.toUpperCase()} Piti harus antara ${formatRupiah(limits.minAmount)} dan ${formatRupiah(limits.maxAmount)}.`,
    );
  }

  const reference = input.idempotencyKey?.trim();
  if (!reference) throw paymentError('Idempotency key wajib untuk membuat tagihan Piti.');

  const remainingSeconds = Math.floor((input.expiresAt.getTime() - now.getTime()) / 1000);
  if (remainingSeconds < MIN_EXPIRES_IN_SECONDS) {
    throw paymentError('Batas waktu tagihan terlalu dekat untuk dibuat di Piti.');
  }
  const expiresIn = Math.min(remainingSeconds, limits.maxExpiresIn);

  if (input.method === 'qris') {
    return { amount: input.amount, reference, method: 'qris', expires_in: expiresIn };
  }

  const bank = input.channel;
  if (!bank) throw paymentError('Bank VA wajib dipilih untuk Virtual Account Piti.');
  if (!config.vaBanks.includes(bank as PitiVaBank)) {
    throw paymentError(`Bank ${bank} tidak aktif untuk Piti.`);
  }
  const customerName = input.customerName.trim();
  return {
    amount: input.amount,
    reference,
    method: 'va',
    va_bank: bank as PitiVaBank,
    expires_in: expiresIn,
    ...(customerName ? { customer: { name: customerName } } : {}),
  };
}

const isoDateString = z.string().refine((value) => Number.isFinite(Date.parse(value)), 'tanggal tidak valid');

export const pitiPaymentSchema = z.object({
  id: z.string().min(1),
  object: z.literal('payment').optional(),
  method: z.enum(['qris', 'va']),
  status: z.string().min(1),
  amount: z.number().int(),
  fee: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  net: z.number().int(),
  fee_payer: z.enum(['merchant', 'customer']),
  checkout_url: z.string().nullable().optional(),
  expires_at: isoDateString,
  paid_at: z.string().nullable().optional(),
  paid_late: z.boolean().optional(),
  review_reason: z.string().nullable().optional(),
  // Sandbox nyata memakai field datar `va_bank`/`va_number` dan tidak mengembalikan
  // konten QR. Bentuk bersarang `qris`/`va` dari dokumentasi tetap diterima.
  va_bank: z.string().min(1).nullable().optional(),
  va_number: z.string().min(1).nullable().optional(),
  qris: z
    .object({ content: z.string().min(1).optional(), expires_at: isoDateString.optional() })
    .nullable()
    .optional(),
  va: z
    .object({
      bank: z.string().min(1),
      bank_name: z.string().min(1).optional(),
      number: z.string().min(1),
    })
    .nullable()
    .optional(),
});
export type PitiPayment = z.infer<typeof pitiPaymentSchema>;

export function parsePitiPayment(json: unknown): PitiPayment {
  const parsed = pitiPaymentSchema.safeParse(json);
  if (!parsed.success) throw paymentError('Respons tagihan Piti tidak valid.');
  return parsed.data;
}

const PITI_BANK_NAMES: Record<string, string> = {
  bri: 'BRI',
  mandiri: 'Mandiri',
  bsi: 'BSI',
  bca: 'BCA',
  bni: 'BNI',
  cimb: 'CIMB Niaga',
  permata: 'Permata',
  maybank: 'Maybank',
  danamon: 'Danamon',
};

/**
 * Sandbox tidak mengembalikan konten QR, sehingga QRIS Piti ditampilkan sebagai
 * tautan ke checkout Piti (`presentationType: redirect`) bila URL tersedia.
 */
function qrisPresentation(payment: PitiPayment): { presentationType?: 'redirect' } {
  return payment.checkout_url && !payment.qris?.content ? { presentationType: 'redirect' } : {};
}

/** Mengambil bank dan nomor VA dari bentuk datar (sandbox) atau bersarang (dokumentasi). */
function resolveVirtualAccount(
  payment: PitiPayment,
): { bank: string; bankName: string; number: string } | null {
  const bank = payment.va_bank ?? payment.va?.bank;
  const number = payment.va_number ?? payment.va?.number;
  if (!bank || !number) return null;
  return {
    bank,
    bankName: payment.va?.bank_name ?? PITI_BANK_NAMES[bank] ?? bank.toUpperCase(),
    number,
  };
}

/**
 * Menormalisasi respons create menjadi `ChargeResult`. Respons yang tidak
 * konsisten (status awal bukan pending, total tidak sesuai fee_payer, atau
 * bank VA berbeda) ditolak agar tidak dianggap tagihan yang sah.
 */
export function normalizePitiCreatePaymentResponse(
  json: unknown,
  input: ChargeInput,
  reference: string,
): ChargeResult {
  const payment = parsePitiPayment(json);

  if (payment.method !== input.method) throw paymentError('Metode tagihan Piti tidak sesuai permintaan.');
  if (payment.amount !== input.amount) throw paymentError('Nominal tagihan Piti tidak sesuai permintaan.');
  if (payment.status !== 'pending') throw paymentError('Status awal tagihan Piti tidak valid.');

  const expectedTotal = payment.fee_payer === 'customer' ? payment.amount + payment.fee : payment.amount;
  const expectedNet = payment.fee_payer === 'customer' ? payment.amount : payment.amount - payment.fee;
  if (payment.total !== expectedTotal || payment.net !== expectedNet) {
    throw paymentError('Rincian total dan net tagihan Piti tidak konsisten.');
  }

  const sharedPayload = {
    provider: 'piti',
    method: payment.method,
    amount: payment.amount,
    fee: payment.fee,
    total: payment.total,
    net: payment.net,
    feePayer: payment.fee_payer,
    checkoutUrl: payment.checkout_url ?? null,
  };

  if (input.method === 'qris') {
    // Sandbox Piti tidak mengembalikan konten QR. Pembayaran lewat checkout_url.
    if (!payment.checkout_url && !payment.qris?.content) {
      throw paymentError('Respons QRIS Piti tidak memuat QR atau checkout_url.');
    }
    return {
      gatewayRef: payment.id,
      reference,
      instructions: `Pindai QRIS untuk membayar ${formatRupiah(payment.total)} sebelum batas waktu tagihan.`,
      expiresAt: new Date(payment.expires_at),
      payload: {
        ...sharedPayload,
        ...qrisPresentation(payment),
        qrPayload: payment.qris?.content ?? null,
        qrExpiresAt: payment.qris?.expires_at ?? null,
      },
    };
  }

  const va = resolveVirtualAccount(payment);
  if (!va || va.bank !== input.channel) {
    throw paymentError('Respons Virtual Account Piti tidak sesuai bank yang dipilih.');
  }
  return {
    gatewayRef: payment.id,
    reference,
    instructions: `Transfer tepat ${formatRupiah(payment.total)} ke Virtual Account ${va.bankName} nomor ${va.number}.`,
    expiresAt: new Date(payment.expires_at),
    payload: {
      ...sharedPayload,
      vaBank: va.bank,
      vaBankName: va.bankName,
      bankName: va.bankName,
      vaNumber: va.number,
    },
  };
}

const PITI_PAYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function assertPitiPaymentId(gatewayRef: string): string {
  if (!PITI_PAYMENT_ID_PATTERN.test(gatewayRef)) throw paymentError('Referensi tagihan Piti tidak valid.');
  return gatewayRef;
}

/** `GET /v1/payments/{id}`. Referensi divalidasi agar tidak dapat mengubah path. */
export function buildPitiPaymentPath(gatewayRef: string): string {
  return `/v1/payments/${assertPitiPaymentId(gatewayRef)}`;
}

/** `POST /v1/payments/{id}/qris`. Referensi divalidasi agar tidak dapat mengubah path. */
export function buildPitiRenewQrPath(gatewayRef: string): string {
  return `/v1/payments/${assertPitiPaymentId(gatewayRef)}/qris`;
}

/**
 * Menormalisasi respons inquiry ke status yang dipahami pipeline webhook.
 * `paid` dengan `review_reason` tidak dianggap lunas: ditahan sebagai pending
 * untuk ditinjau manual. `expired` dan `failed` diperlakukan sebagai gagal.
 */
export function normalizePitiInquiryResponse(
  json: unknown,
  input: { gatewayRef: string; method: PitiMethod; expectedAmount: number },
): PaymentInquiryResult {
  const payment = parsePitiPayment(json);

  if (payment.id !== input.gatewayRef) throw paymentError('Respons inquiry Piti tidak sesuai tagihan.');
  if (payment.method !== input.method) throw paymentError('Metode inquiry Piti tidak sesuai tagihan.');
  if (payment.amount !== input.expectedAmount)
    throw paymentError('Nominal inquiry Piti tidak sesuai tagihan.');

  switch (payment.status) {
    case 'paid':
      if (payment.review_reason) return { status: 'pending' };
      return {
        status: 'settled',
        amount: payment.amount,
        ...(payment.paid_at ? { paidAt: payment.paid_at } : {}),
      };
    case 'pending':
      return { status: 'pending' };
    case 'expired':
    case 'failed':
      return { status: 'failed' };
    case 'refunded':
      return { status: 'refunded' };
    default:
      throw paymentError('Status inquiry Piti tidak dikenal.');
  }
}

/**
 * Menormalisasi respons renew QR. Payment yang sama harus tetap QRIS, pending,
 * dan bernominal sama. Renew tidak mengubah total atau fee.
 */
export function normalizePitiRenewResponse(json: unknown, input: RenewChargeInput): ChargeResult {
  const payment = parsePitiPayment(json);

  if (payment.id !== input.gatewayRef) throw paymentError('Respons renew QR tidak sesuai tagihan.');
  if (payment.method !== 'qris') throw paymentError('Respons renew QR bukan QRIS.');
  if (payment.status !== 'pending') throw paymentError('Status tagihan setelah renew QR tidak valid.');
  if (payment.amount !== input.amount) throw paymentError('Nominal renew QR tidak sesuai tagihan.');

  const expectedTotal = payment.fee_payer === 'customer' ? payment.amount + payment.fee : payment.amount;
  if (payment.total !== expectedTotal) throw paymentError('Rincian total renew QR tidak konsisten.');

  return {
    gatewayRef: payment.id,
    reference: input.reference,
    instructions: `Pindai QRIS untuk membayar ${formatRupiah(payment.total)} sebelum batas waktu tagihan.`,
    expiresAt: new Date(payment.expires_at),
    payload: {
      provider: 'piti',
      method: 'qris',
      amount: payment.amount,
      fee: payment.fee,
      total: payment.total,
      net: payment.net,
      feePayer: payment.fee_payer,
      checkoutUrl: payment.checkout_url ?? null,
      ...qrisPresentation(payment),
      qrPayload: payment.qris?.content ?? null,
      qrExpiresAt: payment.qris?.expires_at ?? null,
    },
  };
}
