import { createHash, createHmac, createSign, timingSafeEqual } from 'node:crypto';

export interface B2BTokenSignatureInput {
  clientId: string;
  timestamp: string;
  merchantPrivateKey: string;
}

export interface TransactionSignatureInput {
  method: string;
  endpoint: string;
  accessToken: string;
  /** Exact minified JSON string sent as the HTTP request body. */
  body: string;
  timestamp: string;
  clientSecret: string;
}

/** Serialize request payload once and reuse the returned string for signing and transport. */
export function serializeDokuRequestBody(payload: unknown): string {
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) {
    throw new TypeError('Payload DOKU tidak dapat diserialisasi menjadi JSON.');
  }
  return serialized;
}

/** SNAP B2B token signature: RSA-SHA256(base64) over "clientId|timestamp". */
export function createB2BTokenSignature(input: B2BTokenSignatureInput): string {
  const signer = createSign('RSA-SHA256');
  signer.update(`${input.clientId}|${input.timestamp}`);
  signer.end();
  return signer.sign(input.merchantPrivateKey, 'base64');
}

/**
 * SNAP transaction signature:
 * HMAC-SHA512(base64) over METHOD:ENDPOINT:ACCESS_TOKEN:SHA256(body):TIMESTAMP.
 * The body must be the exact compact JSON string sent over the wire.
 */
export function createTransactionSignature(input: TransactionSignatureInput): string {
  const bodyHash = createHash('sha256').update(input.body, 'utf8').digest('hex');
  const stringToSign = [
    input.method.toUpperCase(),
    input.endpoint,
    input.accessToken,
    bodyHash,
    input.timestamp,
  ].join(':');

  return createHmac('sha512', input.clientSecret).update(stringToSign, 'utf8').digest('base64');
}

/** Constant-time comparison for encoded signatures; malformed values fail closed. */
export function safeCompareSignature(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}
