import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/lib/ids';
import { PitiPaymentGateway } from '../../src/modules/payments/gateways/piti';
import type { PitiConfig } from '../../src/modules/payments/gateways/piti/config';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

const config: PitiConfig = {
  apiBaseUrl: 'https://pay.piti.id',
  apiKey: 'lbp_test_abc123',
  webhookSecret: 'whsec_test_secret_123',
  mode: 'test',
  vaBanks: ['bri', 'mandiri', 'bsi'],
};
const now = new Date('2026-12-17T10:00:00.000Z');

function charge(overrides: Partial<ChargeInput> = {}): ChargeInput {
  return {
    orderId: 'order-1',
    orderNo: 'CG-261217-AB12',
    amount: 910_000,
    method: 'qris',
    expiresAt: new Date(now.getTime() + 600_000),
    customerName: 'Ibu Rina',
    idempotencyKey: 'attempt-1-key',
    ...overrides,
  };
}

const qrisCreated = {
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
  qris: { content: '00020101021226', expires_at: '2026-12-17T10:05:00.000Z' },
  va: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function gatewayWith(fetchImplementation: typeof fetch, overrides: Partial<PitiConfig> = {}) {
  return new PitiPaymentGateway({
    config: { ...config, ...overrides },
    fetchImplementation,
    now: () => now,
  });
}

describe('PitiPaymentGateway capabilities', () => {
  it('menyatakan QRIS dan VA bila bank VA diaktifkan', () => {
    const gateway = gatewayWith(vi.fn());
    expect(gateway.name).toBe('piti');
    expect(gateway.capabilities).toEqual({
      methods: ['qris', 'va'],
      supportsRefund: false,
      supportsInquiry: false,
      supportsWebhook: true,
      supportsIdempotency: true,
    });
  });

  it('hanya menyatakan QRIS bila tidak ada bank VA aktif', () => {
    expect(gatewayWith(vi.fn(), { vaBanks: [] }).capabilities.methods).toEqual(['qris']);
  });

  it('tidak mengekspos inquiry atau cancel sebelum endpoint-nya terverifikasi', () => {
    const gateway = gatewayWith(vi.fn());
    expect('inquireCharge' in gateway).toBe(false);
    expect('cancelCharge' in gateway).toBe(false);
  });
});

describe('PitiPaymentGateway.createCharge', () => {
  it('mengirim POST /v1/payments dengan Bearer key dan Idempotency-Key', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, qrisCreated));
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const result = await gateway.createCharge(charge());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://pay.piti.id/v1/payments');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer lbp_test_abc123',
      'Idempotency-Key': 'attempt-1-key',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      amount: 910_000,
      reference: 'attempt-1-key',
      method: 'qris',
      expires_in: 600,
    });
    expect(result.gatewayRef).toBe('pay_qris_1');
  });

  it('mengirim va_bank dan customer untuk Virtual Account', async () => {
    const vaCreated = {
      ...qrisCreated,
      id: 'pay_va_1',
      method: 'va',
      fee: 4_000,
      net: 906_000,
      qris: null,
      va: { bank: 'bsi', bank_name: 'BSI', number: '9000123456789012' },
    };
    const fetchMock = vi.fn(async () => jsonResponse(201, vaCreated));
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const result = await gateway.createCharge(charge({ method: 'va', channel: 'bsi' }));

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      method: 'va',
      va_bank: 'bsi',
      customer: { name: 'Ibu Rina' },
    });
    expect(result.instructions).toContain('9000123456789012');
  });

  it('menolak tanpa Idempotency-Key sebelum request keluar', async () => {
    const fetchMock = vi.fn();
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    await expect(gateway.createCharge(charge({ idempotencyKey: undefined }))).rejects.toThrow(
      /Idempotency key/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('menolak nominal di luar batas sebelum request keluar', async () => {
    const fetchMock = vi.fn();
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    await expect(gateway.createCharge(charge({ amount: 500 }))).rejects.toBeInstanceOf(AppError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('memetakan 502 payment_unavailable menjadi error yang menyatakan belum ada dana ditagihkan', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(502, { error: { code: 'payment_unavailable', message: 'x' } }),
    );
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const error = await gateway.createCharge(charge()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toMatch(/Belum ada dana yang ditagihkan/);
  });

  it('memetakan 409 method_disabled menjadi error dengan kode snake_case', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { error: { code: 'method_disabled', message: 'QRIS disabled for this merchant' } }),
    );
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const error = (await gateway.createCharge(charge()).catch((caught: unknown) => caught)) as AppError;
    expect(error.message).toContain('method_disabled');
    expect(error.message).toContain('409');
  });

  it('menampilkan kode error snake_case saja dan menyembunyikan nilai lain', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(400, { error: { code: 'invalid_amount', message: 'lbp_test_abc123 leaked here' } }),
    );
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const error = (await gateway.createCharge(charge()).catch((caught: unknown) => caught)) as AppError;
    expect(error.message).toContain('invalid_amount');
    expect(error.message).not.toContain('lbp_test_abc123');
  });

  it('menyembunyikan kode error yang tidak berbentuk snake_case', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(500, { error: { code: 'Secret Value With Spaces' } }));
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    const error = (await gateway.createCharge(charge()).catch((caught: unknown) => caught)) as AppError;
    expect(error.message).toBe('Piti menolak permintaan tagihan (HTTP 500).');
  });

  it('memperlakukan timeout atau kegagalan jaringan sebagai outcome tidak diketahui tanpa retry', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    await expect(gateway.createCharge(charge())).rejects.toThrow(/direkonsiliasi/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('menolak respons sukses yang tidak konsisten dengan permintaan', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, { ...qrisCreated, status: 'paid' }));
    const gateway = gatewayWith(fetchMock as unknown as typeof fetch);

    await expect(gateway.createCharge(charge())).rejects.toThrow(/Status awal/);
  });
});

describe('PitiPaymentGateway webhook', () => {
  const body =
    '{"id":"evt_piti_001","type":"payment.paid","data":{"object":"payment","id":"pay_qris_1","method":"qris","status":"paid","amount":910000,"total":910000,"paid_at":"2026-12-17T10:00:30Z","paid_late":false}}';
  const timestamp = Math.floor(now.getTime() / 1000);

  function signedHeader(rawBody: string, secret = config.webhookSecret): string {
    // Independent computation of the documented formula, not via the code under test.
    const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
    return `t=${timestamp},v1=${signature}`;
  }

  it('memverifikasi signature dari raw body dan menormalisasi event paid', () => {
    const gateway = gatewayWith(vi.fn());
    const header = signedHeader(body);

    expect(gateway.verifyWebhook(body, header)).toBe(true);
    expect(gateway.normalizeWebhook(body, header)).toMatchObject({
      eventId: 'evt_piti_001',
      gatewayRef: 'pay_qris_1',
      status: 'settled',
      amount: 910_000,
    });
  });

  it('menolak body yang diubah setelah ditandatangani', () => {
    const gateway = gatewayWith(vi.fn());
    const header = signedHeader(body);

    expect(gateway.verifyWebhook(body.replace('910000', '900000'), header)).toBe(false);
  });

  it('menolak signature yang dibuat dengan secret lain', () => {
    const gateway = gatewayWith(vi.fn());
    expect(gateway.verifyWebhook(body, signedHeader(body, 'whsec_other'))).toBe(false);
    expect(gateway.verifyWebhook(body, null)).toBe(false);
  });

  it('menerima signature webhook.test dan mengabaikan event-nya', () => {
    const testBody =
      '{"id":"evt_test_001","type":"webhook.test","mode":"test","data":{"object":"event","message":"Webhook test"}}';
    const gateway = gatewayWith(vi.fn());
    const header = signedHeader(testBody);

    expect(gateway.verifyWebhook(testBody, header)).toBe(true);
    expect(gateway.normalizeWebhook(testBody, header)).toBeNull();
  });
});
