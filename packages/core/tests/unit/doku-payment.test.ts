import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DokuPaymentGateway } from '../../src/modules/payments/gateways/doku';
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
    expect(() => normalizeDokuQrisResponse({ responseCode: '2004800', referenceNo: 'REF', qrContent: 'QR', validityPeriod: 'not-a-date' }, input)).toThrow();
  });

  it('rejects non-QRIS input and oversized partner references', () => {
    expect(() => buildDokuQrisRequest({ ...input, method: 'va' }, config)).toThrow();
    expect(() => buildDokuQrisRequest({ ...input, idempotencyKey: 'x'.repeat(65) }, config)).toThrow();
  });
});

describe('DOKU QRIS adapter transport', () => {
  it('requests a B2B token then sends a signed SNAP QRIS request', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000001',
      fetchImplementation: async (request, init = {}) => {
        const url = String(request);
        calls.push({ url, init });
        if (url.endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '2004800',
          referenceNo: 'DOKU-QRIS-REF',
          partnerReferenceNo: 'pay-test-123',
          qrContent: '000201010212...',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const charge = await gateway.createCharge(input);

    expect(gateway.capabilities.methods).toEqual([]);
    expect(charge.gatewayRef).toBe('DOKU-QRIS-REF');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://api-sandbox.doku.com/snap-adapter/b2b/v1.0/qr/qr-mpm-generate');
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-token-test');
    expect(headers.get('x-partner-id')).toBe('client-id');
    expect(headers.get('x-external-id')).toBe('202612151000000001');
    expect(headers.get('x-timestamp')).toBe('2026-12-15T10:00:00.000Z');
    expect(headers.get('x-signature')).toBeTruthy();
    expect(headers.get('channel-id')).toBe('H2H');
    expect(JSON.parse(String(calls[1]?.init.body))).toMatchObject({
      partnerReferenceNo: 'pay-test-123',
      amount: { value: '125000.00', currency: 'IDR' },
    });
  });
});
