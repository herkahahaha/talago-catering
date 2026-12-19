import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { PitiPaymentGateway } from '../../src/modules/payments/gateways/piti';
import type { PitiConfig } from '../../src/modules/payments/gateways/piti/config';
import { normalizePitiInquiryResponse } from '../../src/modules/payments/gateways/piti/payment';

const config: PitiConfig = {
  apiBaseUrl: 'https://pay.piti.id',
  apiKey: 'lbp_test_abc123',
  webhookSecret: 'whsec_test_secret_123',
  mode: 'test',
  vaBanks: ['bri', 'mandiri', 'bsi'],
};
const now = new Date('2026-12-17T10:00:00.000Z');

/** Bentuk respons sandbox create, dengan status diubah. Bentuk GET diasumsikan sama. */
function paymentWith(overrides: Record<string, unknown>): Record<string, unknown> {
  const base = JSON.parse(
    readFileSync(new URL('../fixtures/piti/charge-qris-response.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
  return { ...base, ...overrides };
}

const input = {
  gatewayRef: 'pay_nnKgtK5d8q1DzjjNPCa8JuJg',
  partnerReferenceNo: 'attempt-qris-1',
  method: 'qris' as const,
  expectedAmount: 1_400_000,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('normalizePitiInquiryResponse', () => {
  it('paid menjadi settled dengan nominal dan waktu bayar', () => {
    const result = normalizePitiInquiryResponse(
      paymentWith({ status: 'paid', paid_at: '2026-12-17T10:05:00Z' }),
      input,
    );
    expect(result).toEqual({ status: 'settled', amount: 1_400_000, paidAt: '2026-12-17T10:05:00Z' });
  });

  it('paid dengan review_reason ditahan sebagai pending, tidak dianggap lunas', () => {
    const result = normalizePitiInquiryResponse(
      paymentWith({ status: 'paid', review_reason: 'duplicate_payment', paid_at: '2026-12-17T10:05:00Z' }),
      input,
    );
    expect(result).toEqual({ status: 'pending' });
  });

  it('pending, expired, failed, dan refunded dipetakan ke status pipeline', () => {
    expect(normalizePitiInquiryResponse(paymentWith({ status: 'pending' }), input).status).toBe('pending');
    expect(normalizePitiInquiryResponse(paymentWith({ status: 'expired' }), input).status).toBe('failed');
    expect(normalizePitiInquiryResponse(paymentWith({ status: 'failed' }), input).status).toBe('failed');
    expect(normalizePitiInquiryResponse(paymentWith({ status: 'refunded' }), input).status).toBe('refunded');
  });

  it('menolak id, metode, nominal, atau status yang tidak sesuai', () => {
    expect(() => normalizePitiInquiryResponse(paymentWith({ id: 'pay_lain' }), input)).toThrow(
      'tidak sesuai tagihan',
    );
    expect(() =>
      normalizePitiInquiryResponse(
        paymentWith({ amount: 1_000_000, total: 1_000_000, net: 990_000, fee: 10_000 }),
        input,
      ),
    ).toThrow('Nominal inquiry');
    expect(() => normalizePitiInquiryResponse(paymentWith({ status: 'mystery' }), input)).toThrow();
  });
});

describe('PitiPaymentGateway.inquireCharge', () => {
  it('memanggil GET /v1/payments/{id} dan mengembalikan status ternormalisasi', async () => {
    const fetchImplementation = vi.fn(async () =>
      jsonResponse(200, paymentWith({ status: 'paid', paid_at: '2026-12-17T10:05:00Z' })),
    );
    const gateway = new PitiPaymentGateway({ config, fetchImplementation, now: () => now });

    const result = await gateway.inquireCharge(input);

    expect(result.status).toBe('settled');
    const [url, init] = fetchImplementation.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://pay.piti.id/v1/payments/${input.gatewayRef}`);
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
  });

  it('404 dipetakan ke not_found', async () => {
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: async () => jsonResponse(404, { error: { code: 'not_found' } }),
      now: () => now,
    });
    await expect(gateway.inquireCharge(input)).resolves.toEqual({ status: 'not_found' });
  });

  it('error server dilempar sebagai PAYMENT_ERROR', async () => {
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: async () => jsonResponse(500, {}),
      now: () => now,
    });
    await expect(gateway.inquireCharge(input)).rejects.toMatchObject({ code: 'PAYMENT_ERROR' });
  });

  it('referensi placeholder ditolak sebelum request keluar', async () => {
    const fetchImplementation = vi.fn(async () => jsonResponse(200, {}));
    const gateway = new PitiPaymentGateway({ config, fetchImplementation, now: () => now });
    await expect(gateway.inquireCharge({ ...input, gatewayRef: 'pay_1/../../admin' })).rejects.toMatchObject({
      code: 'PAYMENT_ERROR',
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it('capability menyatakan inquiry didukung', () => {
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: async () => jsonResponse(200, {}),
      now: () => now,
    });
    expect(gateway.capabilities.supportsInquiry).toBe(true);
  });
});
