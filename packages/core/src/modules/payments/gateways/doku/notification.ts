import type { PaymentNotification, WebhookRequestContext } from '../types';
import { createTransactionSignature, safeCompareSignature, serializeDokuRequestBody } from './signature';

interface DokuVaPaymentNotificationBody {
  partnerServiceId: string;
  customerNo: string;
  virtualAccountNo: string;
  virtualAccountName: string;
  trxId: string;
  paymentRequestId: string;
  paidAmount: { value: string; currency: string };
  trxDateTime?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBody(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseDokuVaPaymentNotification(rawBody: string): DokuVaPaymentNotificationBody | null {
  const body = parseBody(rawBody);
  if (!body) return null;

  const virtualAccountNo = body.virtualAccountNo;
  const paidAmount = body.paidAmount;
  if (
    typeof body.partnerServiceId !== 'string' ||
    typeof body.customerNo !== 'string' ||
    typeof body.virtualAccountName !== 'string' ||
    typeof body.trxId !== 'string' ||
    typeof body.paymentRequestId !== 'string' ||
    typeof virtualAccountNo !== 'string' ||
    !/^\d+$/.test(virtualAccountNo.trim()) ||
    !isRecord(paidAmount) ||
    typeof paidAmount.value !== 'string' ||
    typeof paidAmount.currency !== 'string'
  ) return null;

  return {
    partnerServiceId: body.partnerServiceId as string,
    customerNo: body.customerNo as string,
    virtualAccountNo,
    virtualAccountName: body.virtualAccountName as string,
    trxId: body.trxId as string,
    paymentRequestId: body.paymentRequestId as string,
    paidAmount: { value: paidAmount.value, currency: paidAmount.currency },
    ...(typeof body.trxDateTime === 'string' ? { trxDateTime: body.trxDateTime } : {}),
  };
}

/**
 * Verify SNAP DGPC VA notification using the exact merchant notification
 * request-target and the B2B access token sent by DOKU.
 */
export function verifyDokuVaNotificationSignature(
  rawBody: string,
  signature: string | null,
  context: WebhookRequestContext | undefined,
  input: { clientId: string; clientSecret: string },
): boolean {
  if (!signature || !context || context.method.toUpperCase() !== 'POST') return false;

  const headers = context.headers;
  const timestamp = headers['x-timestamp'];
  const partnerId = headers['x-partner-id'];
  const externalId = headers['x-external-id'];
  const channelId = headers['channel-id'];
  const authorization = headers.authorization;
  if (
    !timestamp ||
    !Number.isFinite(Date.parse(timestamp)) ||
    partnerId !== input.clientId ||
    !externalId ||
    !/^\d{1,36}$/.test(externalId) ||
    channelId !== 'H2H' ||
    !authorization
  ) return false;

  const accessToken = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim();
  if (!accessToken) return false;

  const parsedBody = parseBody(rawBody);
  if (!parsedBody) return false;

  try {
    const expected = createTransactionSignature({
      method: context.method,
      endpoint: context.path,
      accessToken,
      body: serializeDokuRequestBody(parsedBody),
      timestamp,
      clientSecret: input.clientSecret,
    });
    return safeCompareSignature(signature, expected);
  } catch {
    return false;
  }
}

export function buildDokuVaPaymentNotificationAcknowledgement(rawBody: string): Record<string, unknown> {
  const body = parseDokuVaPaymentNotification(rawBody);
  if (!body) throw new Error('Payload notifikasi VA DOKU tidak lengkap.');

  return {
    responseCode: '2002500',
    responseMessage: 'Success',
    virtualAccountData: {
      partnerServiceId: body.partnerServiceId,
      customerNo: body.customerNo,
      virtualAccountNo: body.virtualAccountNo,
      virtualAccountName: body.virtualAccountName,
      paymentRequestId: body.paymentRequestId,
      paidAmount: body.paidAmount,
    },
  };
}

/** Normalize the DGPC VA payment callback into the provider-neutral contract. */
export function normalizeDokuVaPaymentNotification(
  rawBody: string,
  context: WebhookRequestContext | undefined,
): PaymentNotification {
  const body = parseDokuVaPaymentNotification(rawBody);
  const eventId = context?.headers['x-external-id'];
  if (!body || !eventId || !/^\d{1,36}$/.test(eventId)) {
    throw new Error('Payload notifikasi VA DOKU tidak lengkap.');
  }
  if (body.paidAmount.currency !== 'IDR' || !/^\d+(?:\.00)?$/.test(body.paidAmount.value)) {
    throw new Error('Nominal notifikasi VA DOKU tidak valid.');
  }

  const amount = Number(body.paidAmount.value);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Nominal notifikasi VA DOKU di luar batas.');
  }

  let paidAt: string | undefined;
  if (body.trxDateTime) {
    if (!Number.isFinite(Date.parse(body.trxDateTime))) {
      throw new Error('Waktu pembayaran notifikasi VA DOKU tidak valid.');
    }
    paidAt = new Date(body.trxDateTime).toISOString();
  }

  return {
    eventId,
    gatewayRef: body.virtualAccountNo.trim(),
    status: 'settled',
    amount,
    method: 'va',
    ...(paidAt ? { paidAt } : {}),
  };
}
