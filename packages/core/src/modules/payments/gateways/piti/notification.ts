import { z } from 'zod';
import type { PaymentNotification } from '../types';

const webhookEventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  mode: z.enum(['test', 'live']).optional(),
  created_at: z.string().optional(),
  data: z.object({
    object: z.literal('payment'),
    id: z.string().min(1),
    method: z.enum(['qris', 'va']),
    status: z.string().min(1),
    amount: z.number().int(),
    total: z.number().int().positive(),
    paid_at: z.string().nullable().optional(),
    paid_late: z.boolean().optional(),
    review_reason: z.string().nullable().optional(),
  }),
});

function invalidWebhook(message: string): Error {
  return new Error(message);
}

/**
 * Menormalisasi event webhook Piti ke kontrak notifikasi domain.
 * Nominal yang dicocokkan adalah `total` (yang dibayar customer), sesuai aturan
 * Piti bahwa pembayaran lunas hanya jika transfer sama dengan `total`.
 *
 * Panggil setelah `verifyWebhook` berhasil. Fungsi ini tidak memverifikasi signature.
 */
export function normalizePitiPaymentEvent(rawBody: string): PaymentNotification | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw invalidWebhook('Payload webhook Piti bukan JSON yang valid.');
  }

  // Dashboard mengirim `webhook.test` saat URL disimpan/diminta test, dan Piti
  // dapat menambah tipe event baru. Event yang tidak mengubah pembayaran cukup
  // di-acknowledge 2xx dan diabaikan (dokumentasi Piti: Webhooks).
  const eventType = (json as { type?: unknown } | null)?.type;
  if (eventType !== 'payment.paid' && eventType !== 'payment.expired') return null;

  const parsed = webhookEventSchema.safeParse(json);
  if (!parsed.success) throw invalidWebhook('Payload webhook Piti tidak lengkap.');

  const event = parsed.data;
  const payment = event.data;

  if (event.type === 'payment.paid') {
    if (payment.status !== 'paid') throw invalidWebhook('Status pada payment.paid tidak sesuai.');
    if (payment.review_reason) {
      // Tidak boleh dianggap lunas. Pemanggil harus menandai untuk review manual.
      throw invalidWebhook(`Pembayaran Piti perlu review manual: ${payment.review_reason}.`);
    }
    const paidAt = payment.paid_at ?? undefined;
    if (paidAt !== undefined && !Number.isFinite(Date.parse(paidAt))) {
      throw invalidWebhook('Waktu pembayaran pada webhook Piti tidak valid.');
    }
    return {
      eventId: event.id,
      gatewayRef: payment.id,
      status: 'settled',
      amount: payment.total,
      method: payment.method,
      ...(paidAt ? { paidAt: new Date(paidAt).toISOString() } : {}),
      paidLate: payment.paid_late === true,
    };
  }

  if (event.type === 'payment.expired') {
    if (payment.status !== 'expired') throw invalidWebhook('Status pada payment.expired tidak sesuai.');
    return {
      eventId: event.id,
      gatewayRef: payment.id,
      status: 'expired',
      amount: payment.total,
      method: payment.method,
    };
  }

  throw invalidWebhook(`Event webhook Piti tidak didukung: ${event.type}.`);
}
