import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';
import { normalizePitiCreatePaymentResponse } from '../../src/modules/payments/gateways/piti/payment';

/** Respons create nyata dari sandbox Piti (bukan dari dokumentasi). */
function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/piti/${name}`, import.meta.url), 'utf8'));
}

const qrisInput: ChargeInput = {
  orderId: 'order-1',
  orderNo: 'CG-261217-AB12',
  amount: 1_400_000,
  method: 'qris',
  expiresAt: new Date('2026-12-17T20:33:36Z'),
  customerName: 'Uji Sandbox Piti',
  idempotencyKey: 'attempt-qris-1',
};

const vaInput: ChargeInput = {
  ...qrisInput,
  method: 'va',
  channel: 'bri',
  expiresAt: new Date('2026-12-17T21:47:03Z'),
  customerName: 'Uji VA BRI',
  idempotencyKey: 'attempt-va-1',
};

describe('Piti create response from real sandbox fixtures', () => {
  it('menerima respons QRIS sandbox tanpa objek qris dan memakai checkout_url', () => {
    const result = normalizePitiCreatePaymentResponse(
      loadFixture('charge-qris-response.json'),
      qrisInput,
      'attempt-qris-1',
    );

    expect(result.gatewayRef).toBe('pay_nnKgtK5d8q1DzjjNPCa8JuJg');
    expect(result.reference).toBe('attempt-qris-1');
    expect(result.payload).toMatchObject({
      provider: 'piti',
      method: 'qris',
      total: 1_400_000,
      net: 1_390_200,
      checkoutUrl: 'https://pay.piti.id/pay/pay_nnKgtK5d8q1DzjjNPCa8JuJg',
      qrisContent: null,
    });
  });

  it('menerima respons VA sandbox dengan field datar va_bank dan va_number', () => {
    const result = normalizePitiCreatePaymentResponse(
      loadFixture('charge-va-response.json'),
      vaInput,
      'attempt-va-1',
    );

    expect(result.gatewayRef).toBe('pay_xFGqcdMGFweSjPFdgELEV5m7');
    expect(result.instructions).toContain('998828134285');
    expect(result.instructions).toContain('BRI');
    expect(result.payload).toMatchObject({
      vaBank: 'bri',
      vaBankName: 'BRI',
      vaNumber: '998828134285',
    });
  });

  it('menolak respons VA sandbox jika bank tidak sesuai channel yang diminta', () => {
    expect(() =>
      normalizePitiCreatePaymentResponse(
        loadFixture('charge-va-response.json'),
        { ...vaInput, channel: 'bsi' },
        'attempt-va-1',
      ),
    ).toThrow('tidak sesuai bank');
  });
});
