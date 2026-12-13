import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PaymentGateway, ChargeInput, ChargeResult, CancelChargeInput } from '../types';
import { getEnv } from '../../../../env';

/** Referensi simulasi yang deterministik agar retry idempoten tidak membuat ref baru. */
function mockRef(prefix: string, input: ChargeInput, length: number): string {
  const seed = input.idempotencyKey ?? randomBytes(8).toString('hex');
  const digest = createHash('sha256').update(seed).digest('hex').toUpperCase();
  return `${prefix}${digest.slice(0, length)}`;
}

export class MockPaymentGateway implements PaymentGateway {
  readonly name = 'mock';
  readonly capabilities = {
    methods: ['qris', 'va', 'cash'] as const,
    supportsRefund: false,
    supportsInquiry: false,
    supportsWebhook: true,
    supportsIdempotency: true,
  };

  /**
   * Mock tidak menyimpan state tagihan di luar database internal, jadi
   * penutupan attempt cukup dikonfirmasi di sini. Pemanggil tetap wajib
   * memperbarui baris payment agar histori attempt konsisten.
   */
  async cancelCharge(_input: CancelChargeInput): Promise<boolean> {
    return true;
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    const gatewayRef = `MOCK-${input.orderNo}-${mockRef('', input, 6)}`;
    if (input.method === 'qris') {
      return {
        gatewayRef,
        reference: `QRIS-SIM-${mockRef('', input, 8)}`,
        instructions: `Mode simulasi: QRIS ${gatewayRef}. Pindai di aplikasi pembayaran, atau tekan "Simulasikan pembayaran" di halaman status.`,
        expiresAt: input.expiresAt,
        payload: { simulated: true, method: 'qris' },
      };
    }
    if (input.method === 'va') {
      const vaNumber = `8808${mockRef('', input, 10).replace(/[A-F]/g, (c) => String(c.charCodeAt(0) % 10))}`;
      return {
        gatewayRef,
        reference: vaNumber,
        instructions: `Transfer ke nomor VA ${vaNumber} sebesar Rp ${input.amount.toLocaleString('id-ID')}. Mode simulasi: tekan "Simulasikan pembayaran" di halaman status.`,
        expiresAt: input.expiresAt,
        payload: { simulated: true, method: 'va', vaNumber },
      };
    }
    return {
      gatewayRef,
      reference: gatewayRef,
      instructions: 'Pembayaran tunai dicatat oleh admin. Order akan ditandai lunas setelah kas diterima.',
      expiresAt: input.expiresAt,
      payload: { simulated: true, method: 'cash' },
    };
  }

  verifyWebhook(rawBody: string, signature: string | null): boolean {
    if (!signature) return false;
    const expected = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(rawBody).digest('hex');
    const actual = signature.replace(/^sha256=/, '');
    const a = Buffer.from(expected);
    const b = Buffer.from(actual);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
