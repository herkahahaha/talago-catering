import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createB2BTokenSignature,
  createTransactionSignature,
  safeCompareSignature,
  serializeDokuRequestBody,
} from '../../../src/modules/payments/gateways/doku/signature';

describe('DOKU SNAP signatures', () => {
  it('creates an RSA-SHA256 B2B token signature verifiable by the merchant public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const input = { clientId: 'client-123', timestamp: '2026-12-15T10:00:00+07:00' };
    const signature = createB2BTokenSignature({
      ...input,
      merchantPrivateKey: privateKey,
    });

    expect(verify('RSA-SHA256', Buffer.from(`${input.clientId}|${input.timestamp}`), publicKey, Buffer.from(signature, 'base64'))).toBe(true);
  });

  it('matches the fixed SNAP HMAC-SHA512 transaction signature vector', () => {
    const signature = createTransactionSignature({
      method: 'post',
      endpoint: '/snap-adapter/b2b/v1.0/qr/qr-mpm-generate',
      accessToken: 'access-token',
      body: '{"amount":"10000"}',
      timestamp: '2026-12-15T10:00:00+07:00',
      clientSecret: 'test-client-secret',
    });

    expect(signature).toBe('9w7yQDzIXzBehwRVdHYgCZv/eIMaU25lfMD2+K21cV1AhzeSctuXSxR2bnXwMc9GiQycm7FQIh52FvxudcEn/A==');
  });

  it('serializes payload once into compact JSON', () => {
    expect(serializeDokuRequestBody({ amount: '10000', currency: 'IDR' })).toBe('{"amount":"10000","currency":"IDR"}');
  });

  it('compares signatures safely and rejects mismatches', () => {
    expect(safeCompareSignature('signature', 'signature')).toBe(true);
    expect(safeCompareSignature('signature', 'different')).toBe(false);
    expect(safeCompareSignature('short', 'longer')).toBe(false);
  });
});
