import { describe, expect, it } from 'vitest';
import type { DokuConfig } from '../../src/modules/payments/gateways/doku/config';
import { buildDokuQrisRequest, normalizeDokuQrisResponse } from '../../src/modules/payments/gateways/doku/payment';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

const config = {
  apiBaseUrl: 'https://api-sandbox.doku.com',
  tokenUrl: 'https://api-sandbox.doku.com/authorization/v1/access-token/b2b',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  merchantPrivateKey: 'test-private-key',
  qris: { merchantId: 'merchant-123', terminalId: 'TERM01', postalCode: '12190', feeType: '1' },
  vaBanks: ['bca', 'bri', 'mandiri', 'bsi'],
  channelId: 'H2H',
} satisfies DokuConfig;

const input: ChargeInput = {
  orderId: 'order-123',
  orderNo: 'ORD-123',
  amount: 125000,
  method: 'qris',
  expiresAt: new Date('2026-12-15T10:10:00.000Z'),
  customerName: 'Pelanggan Test',
  idempotencyKey: 'pay-test-123',
};

describe('DOKU QRIS request contract', () => {
  it('builds a SNAP QRIS request with fixed merchant data and two-decimal IDR amount', () => {
    expect(buildDokuQrisRequest(input, config)).toEqual({
      partnerReferenceNo: 'pay-test-123',
      amount: { value: '125000.00', currency: 'IDR' },
      merchantId: 'merchant-123',
      terminalId: 'TERM01',
      validityPeriod: '2026-12-15T10:10:00.000Z',
      additionalInfo: { postalCode: '12190', feeType: '1' },
    });
  });

  it('normalizes QR content and provider reference for payment presentation', () => {
    expect(normalizeDokuQrisResponse({
      responseCode: '2004800',
      referenceNo: 'DOKU-REF-123',
      qrContent: '000201010212...',
    }, input)).toMatchObject({
      gatewayRef: 'DOKU-REF-123',
      reference: '000201010212...',
      payload: { qrPayload: '000201010212...', provider: 'doku' },
    });
  });

  it('rejects non-success responses and incomplete provider payloads', () => {
    expect(() => normalizeDokuQrisResponse({ responseCode: '4004700' }, input)).toThrow();
    expect(() => normalizeDokuQrisResponse({ responseCode: '2004800', referenceNo: 'REF' }, input)).toThrow();
  });

  it('rejects non-QRIS input and oversized partner references', () => {
    expect(() => buildDokuQrisRequest({ ...input, method: 'va' }, config)).toThrow();
    expect(() => buildDokuQrisRequest({ ...input, idempotencyKey: 'x'.repeat(65) }, config)).toThrow();
  });
});
