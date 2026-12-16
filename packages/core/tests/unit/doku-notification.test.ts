import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WebhookRequestContext } from '../../src/modules/payments/gateways/types';
import {
  buildDokuVaPaymentNotificationAcknowledgement,
  normalizeDokuVaPaymentNotification,
  verifyDokuVaNotificationSignature,
} from '../../src/modules/payments/gateways/doku/notification';

const clientId = 'doku-client-id';
const clientSecret = 'doku-client-secret';
const accessToken = 'sandbox-access-token';
// Must match the mounted Hono route in apps/api/src/app.ts.
const path = '/api/v1/webhooks/payment';
const timestamp = '2026-12-15T10:00:00+07:00';
const rawBody = `{
  "partnerServiceId": "   19008",
  "customerNo": "9",
  "virtualAccountNo": "   190089123456789012345678",
  "virtualAccountName": "Pelanggan Test",
  "trxId": "ORD-VA-123",
  "paymentRequestId": "DOKU-PAYMENT-REQ-123",
  "paidAmount": { "value": "125000.00", "currency": "IDR" },
  "trxDateTime": "2026-12-15T09:59:00+07:00"
}`;
// Independent fixture: minified body, SHA-256 digest, and final signature are
// precomputed from DOKU's published formula, not from the code under test.
const minifiedBody = '{"partnerServiceId":"   19008","customerNo":"9","virtualAccountNo":"   190089123456789012345678","virtualAccountName":"Pelanggan Test","trxId":"ORD-VA-123","paymentRequestId":"DOKU-PAYMENT-REQ-123","paidAmount":{"value":"125000.00","currency":"IDR"},"trxDateTime":"2026-12-15T09:59:00+07:00"}';
const expectedDigest = '0fb68bcce9814d57b9ef491ed82da68e0ba85ca3a8c768bb561726fdae4b7ae4';
const expectedSignature = 'hK1F7EBG7g+hhLuY2JxP8psTkHgfa7o1vtEQVeBJWIVOdUkpr6f2GBJp3NeRBAlgYiNpurqorY5XCui7cEKpdQ==';

const context: WebhookRequestContext = {
  method: 'POST',
  path,
  headers: {
    'x-timestamp': timestamp,
    'x-partner-id': clientId,
    'x-external-id': '202612151000000001',
    'channel-id': 'VA004',
    authorization: `Bearer ${accessToken}`,
  },
};

/**
 * Direct implementation of DOKU SNAP symmetric signature:
 * HMAC-SHA512(clientSecret, METHOD:PATH:ACCESS_TOKEN:LOWERCASE(SHA256(minified body)):TIMESTAMP).
 * It deliberately does not import createTransactionSignature() from the code under test.
 */
function signatureFromDokuFormula(requestContext: WebhookRequestContext, body = minifiedBody): string {
  const requestTimestamp = requestContext.headers['x-timestamp'] ?? '';
  const authorization = requestContext.headers.authorization ?? '';
  const requestAccessToken = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() ?? '';
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  const stringToSign = [
    requestContext.method.toUpperCase(),
    requestContext.path,
    requestAccessToken,
    digest,
    requestTimestamp,
  ].join(':');
  return createHmac('sha512', clientSecret).update(stringToSign, 'utf8').digest('base64');
}

describe('DOKU SNAP DGPC VA notifications', () => {
  it('verifies HMAC-SHA512 against the exact merchant request-target and normalized JSON body', () => {
    expect(JSON.stringify(JSON.parse(rawBody))).toBe(minifiedBody);
    expect(createHash('sha256').update(minifiedBody, 'utf8').digest('hex')).toBe(expectedDigest);
    expect(signatureFromDokuFormula(context)).toBe(expectedSignature);

    const signature = signatureFromDokuFormula(context);
    expect(verifyDokuVaNotificationSignature(rawBody, signature, context, { clientId, clientSecret })).toBe(true);
    expect(verifyDokuVaNotificationSignature(rawBody, signature, { ...context, path: '/wrong/path' }, { clientId, clientSecret })).toBe(false);
    expect(verifyDokuVaNotificationSignature(rawBody, signature, {
      ...context,
      headers: { ...context.headers, 'x-partner-id': 'another-client' },
    }, { clientId, clientSecret })).toBe(false);
    expect(verifyDokuVaNotificationSignature(rawBody, signature, {
      ...context,
      headers: { ...context.headers, 'channel-id': undefined },
    }, { clientId, clientSecret })).toBe(false);
    expect(verifyDokuVaNotificationSignature(rawBody, 'invalid-signature', context, { clientId, clientSecret })).toBe(false);
  });

  it('builds the SNAP VA acknowledgement with the required virtualAccountData', () => {
    expect(buildDokuVaPaymentNotificationAcknowledgement(rawBody)).toEqual({
      responseCode: '2002500',
      responseMessage: 'Success',
      virtualAccountData: {
        partnerServiceId: '   19008',
        customerNo: '9',
        virtualAccountNo: '   190089123456789012345678',
        virtualAccountName: 'Pelanggan Test',
        paymentRequestId: 'DOKU-PAYMENT-REQ-123',
        paidAmount: { value: '125000.00', currency: 'IDR' },
      },
    });
  });

  it('normalizes a paid VA callback to the provider-neutral payment event', () => {
    const notification = normalizeDokuVaPaymentNotification(rawBody, context);
    expect(notification).toEqual({
      eventId: '202612151000000001',
      gatewayRef: '190089123456789012345678',
      status: 'settled',
      amount: 125000,
      method: 'va',
      paidAt: '2026-12-15T02:59:00.000Z',
    });
  });

  it('rejects non-IDR, fractional, zero, and incomplete payment notifications', () => {
    const nonIdr = rawBody.replaceAll('"IDR"', '"USD"');
    const fractional = rawBody.replace('"125000.00", "currency": "IDR" },\n  "trxDateTime"', '"125000.50", "currency": "IDR" },\n  "trxDateTime"');
    const zero = rawBody.replace('"125000.00", "currency": "IDR" },\n  "trxDateTime"', '"0.00", "currency": "IDR" },\n  "trxDateTime"');
    expect(() => normalizeDokuVaPaymentNotification(nonIdr, context)).toThrow();
    expect(() => normalizeDokuVaPaymentNotification(fractional, context)).toThrow();
    expect(() => normalizeDokuVaPaymentNotification(zero, context)).toThrow();
    expect(() => normalizeDokuVaPaymentNotification('{}', context)).toThrow();
    expect(() => normalizeDokuVaPaymentNotification(rawBody, {
      ...context,
      headers: { ...context.headers, 'x-external-id': undefined },
    })).toThrow();
  });
});
