import { describe, expect, it } from 'vitest';
import type { WebhookRequestContext } from '../../src/modules/payments/gateways/types';
import {
  buildDokuVaPaymentNotificationAcknowledgement,
  normalizeDokuVaPaymentNotification,
  verifyDokuVaNotificationSignature,
} from '../../src/modules/payments/gateways/doku/notification';
import { createTransactionSignature, serializeDokuRequestBody } from '../../src/modules/payments/gateways/doku/signature';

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

function signatureFor(body = rawBody, requestContext = context): string {
  const parsedBody: unknown = JSON.parse(body);
  return createTransactionSignature({
    method: requestContext.method,
    endpoint: requestContext.path,
    accessToken,
    body: serializeDokuRequestBody(parsedBody),
    timestamp: requestContext.headers['x-timestamp']!,
    clientSecret,
  });
}

describe('DOKU SNAP DGPC VA notifications', () => {
  it('verifies HMAC-SHA512 against the exact merchant request-target and normalized JSON body', () => {
    const signature = signatureFor();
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
