import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/lib/ids';
import { PitiPaymentGateway } from '../../src/modules/payments/gateways/piti';
import type { PitiConfig } from '../../src/modules/payments/gateways/piti/config';
import {
  buildPitiRenewQrPath,
  normalizePitiRenewResponse,
} from '../../src/modules/payments/gateways/piti/payment';

const config: PitiConfig = {
  apiBaseUrl: 'https://pay.piti.id',
  apiKey: 'lbp_test_abc123',
  webhookSecret: 'whsec_test_secret_123',
  mode: 'test',
  vaBanks: ['bri', 'mandiri', 'bsi'],
};
const now = new Date('2026-12-17T10:00:00.000Z');
const renewInput = { gatewayRef: 'pay_qris_1', reference: 'attempt-1-key', amount: 910_000 };

const renewed = {
  id: 'pay_qris_1',
  object: 'payment',
  method: 'qris',
  status: 'pending',
  amount: 910_000,
  fee: 9_100,
  total: 910_000,
  net: 900_900,
  fee_payer: 'merchant',
  checkout_url: 'https://pay.piti.id/c/pay_qris_1',
  expires_at: '2026-12-17T11:00:00.000Z',
  qris: { content: '00020101021226-new', expires_at: '2026-12-17T10:12:00.000Z' },
  va: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('buildPitiRenewQrPath', () => {
  it('membangun path renew QR untuk referensi yang valid', () => {
    expect(buildPitiRenewQrPath('pay_qris_1')).toBe('/v1/payments/pay_qris_1/qris');
  });

  it('menolak referensi yang bisa mengubah path', () => {
    expect(() => buildPitiRenewQrPath('../v1/payments')).toThrow(/tidak valid/);
    expect(() => buildPitiRenewQrPath('pay?x=1')).toThrow(/tidak valid/);
    expect(() => buildPitiRenewQrPath('')).toThrow(/tidak valid/);
  });
});

describe('normalizePitiRenewResponse', () => {
  it('menormalisasi QR baru dan mempertahankan reference attempt', () => {
    const result = normalizePitiRenewResponse(renewed, renewInput);

    expect(result.gatewayRef).toBe('pay_qris_1');
    expect(result.reference).toBe('attempt-1-key');
    expect(result.expiresAt.toISOString()).toBe('2026-12-17T11:00:00.000Z');
    expect(result.payload).toMatchObject({ qrisExpiresAt: '2026-12-17T10:12:00.000Z', total: 910_000 });
  });

  it('menolak respons untuk payment lain', () => {
    expect(() => normalizePitiRenewResponse({ ...renewed, id: 'pay_other' }, renewInput)).toThrow(
      /tidak sesuai tagihan/,
    );
  });

  it('menolak respons yang bukan QRIS', () => {
    expect(() => normalizePitiRenewResponse({ ...renewed, method: 'va', qris: null }, renewInput)).toThrow(
      /bukan QRIS/,
    );
  });

  it('menolak bila status bukan pending atau nominal berubah', () => {
    expect(() => normalizePitiRenewResponse({ ...renewed, status: 'paid' }, renewInput)).toThrow(/Status/);
    expect(() => normalizePitiRenewResponse({ ...renewed, amount: 900_000 }, renewInput)).toThrow(/Nominal/);
  });

  it('menolak total yang tidak konsisten dengan fee', () => {
    expect(() => normalizePitiRenewResponse({ ...renewed, total: 900_000 }, renewInput)).toThrow(
      /tidak konsisten/,
    );
  });
});

describe('PitiPaymentGateway.renewCharge', () => {
  it('mengirim POST tanpa body dan tanpa Idempotency-Key ke endpoint renew', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, renewed));
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    const result = await gateway.renewCharge(renewInput);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://pay.piti.id/v1/payments/pay_qris_1/qris');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({ Authorization: 'Bearer lbp_test_abc123' });
    expect(init.headers).not.toHaveProperty('Idempotency-Key');
    expect(init.headers).not.toHaveProperty('Content-Type');
    expect(result.instructions).toContain('Rp910.000');
  });

  it('memetakan error Piti menjadi AppError tanpa membocorkan nilai credential', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { error: { code: 'not_qris', message: 'lbp_test_abc123' } }),
    );
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    const error = (await gateway.renewCharge(renewInput).catch((caught: unknown) => caught)) as AppError;
    expect(error).toBeInstanceOf(AppError);
    expect(error.message).toContain('not_qris');
    expect(error.message).not.toContain('lbp_test_abc123');
  });

  it('menolak referensi tidak valid sebelum request keluar', async () => {
    const fetchMock = vi.fn();
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    await expect(gateway.renewCharge({ ...renewInput, gatewayRef: '../x' })).rejects.toThrow(/tidak valid/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mengekspos renewCharge sebagai operasi opsional yang didukung adapter', () => {
    const gateway = new PitiPaymentGateway({
      config,
      fetchImplementation: vi.fn() as unknown as typeof fetch,
    });
    expect(typeof gateway.renewCharge).toBe('function');
  });
});
