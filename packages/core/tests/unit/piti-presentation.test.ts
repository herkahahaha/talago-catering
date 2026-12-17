import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toPaymentPresentationDto } from '../../src/modules/payments/presentation/mapper';
import {
  normalizePitiCreatePaymentResponse,
  normalizePitiRenewResponse,
} from '../../src/modules/payments/gateways/piti/payment';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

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

describe('presentasi pembayaran Piti', () => {
  it('QRIS sandbox ditampilkan sebagai tautan checkout Piti', () => {
    const result = normalizePitiCreatePaymentResponse(
      loadFixture('charge-qris-response.json'),
      qrisInput,
      'attempt-qris-1',
    );
    expect(toPaymentPresentationDto('qris', result.payload)).toEqual({
      type: 'redirect',
      checkoutUrl: 'https://pay.piti.id/pay/pay_nnKgtK5d8q1DzjjNPCa8JuJg',
      isSimulation: false,
    });
  });

  it('VA sandbox ditampilkan dengan nama bank dan nomor VA', () => {
    const result = normalizePitiCreatePaymentResponse(
      loadFixture('charge-va-response.json'),
      { ...qrisInput, method: 'va', channel: 'bri', idempotencyKey: 'attempt-va-1' },
      'attempt-va-1',
    );
    expect(toPaymentPresentationDto('va', result.payload)).toEqual({
      type: 'virtual_account',
      bankName: 'BRI',
      accountNumber: '998828134285',
      isSimulation: false,
    });
  });

  it('renew QR tetap ditampilkan sebagai tautan checkout Piti', () => {
    const renewed = normalizePitiRenewResponse(loadFixture('charge-qris-response.json'), {
      gatewayRef: 'pay_nnKgtK5d8q1DzjjNPCa8JuJg',
      reference: 'attempt-qris-1',
      amount: 1_400_000,
    });
    expect(toPaymentPresentationDto('qris', renewed.payload).type).toBe('redirect');
  });
});
