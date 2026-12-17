import { describe, expect, it } from 'vitest';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';
import {
  buildPitiCreatePaymentRequest,
  formatRupiah,
  normalizePitiCreatePaymentResponse,
} from '../../src/modules/payments/gateways/piti/payment';

const now = new Date('2026-12-17T10:00:00.000Z');
const config = { vaBanks: ['bri', 'mandiri', 'bsi'] as const };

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

const qrisResponse = {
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
  paid_at: null,
  qris: { content: '00020101021226...', expires_at: '2026-12-17T10:05:00.000Z' },
  va: null,
};

const vaResponse = {
  id: 'pay_va_1',
  object: 'payment',
  method: 'va',
  status: 'pending',
  amount: 910_000,
  fee: 4_000,
  total: 910_000,
  net: 906_000,
  fee_payer: 'merchant',
  checkout_url: 'https://pay.piti.id/c/pay_va_1',
  expires_at: '2026-12-17T12:00:00.000Z',
  paid_at: null,
  qris: null,
  va: { bank: 'mandiri', bank_name: 'Mandiri', number: '8860123456789012' },
};

describe('buildPitiCreatePaymentRequest', () => {
  it('membangun body QRIS dengan expires_in dari sisa waktu tagihan', () => {
    expect(buildPitiCreatePaymentRequest(charge(), config, now)).toEqual({
      amount: 910_000,
      reference: 'attempt-1-key',
      method: 'qris',
      expires_in: 600,
    });
  });

  it('membangun body VA dengan va_bank dan customer.name', () => {
    expect(buildPitiCreatePaymentRequest(charge({ method: 'va', channel: 'mandiri' }), config, now)).toEqual({
      amount: 910_000,
      reference: 'attempt-1-key',
      method: 'va',
      va_bank: 'mandiri',
      expires_in: 600,
      customer: { name: 'Ibu Rina' },
    });
  });

  it('tidak mengirim customer bila nama kosong', () => {
    const body = buildPitiCreatePaymentRequest(
      charge({ method: 'va', channel: 'bri', customerName: '   ' }),
      config,
      now,
    );
    expect(body).not.toHaveProperty('customer');
  });

  it('membatasi expires_in QRIS maksimal 3600 detik', () => {
    const body = buildPitiCreatePaymentRequest(
      charge({ expiresAt: new Date(now.getTime() + 86_400_000) }),
      config,
      now,
    );
    expect(body.expires_in).toBe(3_600);
  });

  it('membatasi expires_in VA maksimal 7200 detik', () => {
    const body = buildPitiCreatePaymentRequest(
      charge({ method: 'va', channel: 'bsi', expiresAt: new Date(now.getTime() + 86_400_000) }),
      config,
      now,
    );
    expect(body.expires_in).toBe(7_200);
  });

  it('menolak tagihan yang sisa waktunya kurang dari 60 detik sebelum request keluar', () => {
    expect(() =>
      buildPitiCreatePaymentRequest(charge({ expiresAt: new Date(now.getTime() + 30_000) }), config, now),
    ).toThrow(/terlalu dekat/);
  });

  it('menolak nominal QRIS di bawah Rp1.000 dan di atas Rp10.000.000', () => {
    expect(() => buildPitiCreatePaymentRequest(charge({ amount: 999 }), config, now)).toThrow(/Rp1\.000/);
    expect(() => buildPitiCreatePaymentRequest(charge({ amount: 10_000_001 }), config, now)).toThrow(
      /Rp10\.000\.000/,
    );
  });

  it('menerima batas tepat nominal QRIS', () => {
    expect(() => buildPitiCreatePaymentRequest(charge({ amount: 1_000 }), config, now)).not.toThrow();
    expect(() => buildPitiCreatePaymentRequest(charge({ amount: 10_000_000 }), config, now)).not.toThrow();
  });

  it('menolak nominal VA di bawah Rp10.000 dan di atas Rp100.000.000', () => {
    expect(() =>
      buildPitiCreatePaymentRequest(charge({ method: 'va', channel: 'bri', amount: 9_999 }), config, now),
    ).toThrow(/Rp10\.000/);
    expect(() =>
      buildPitiCreatePaymentRequest(
        charge({ method: 'va', channel: 'bri', amount: 100_000_001 }),
        config,
        now,
      ),
    ).toThrow(/Rp100\.000\.000/);
  });

  it('menolak nominal non-integer', () => {
    expect(() => buildPitiCreatePaymentRequest(charge({ amount: 10_000.5 }), config, now)).toThrow(/Nominal/);
  });

  it('menolak VA tanpa bank', () => {
    expect(() => buildPitiCreatePaymentRequest(charge({ method: 'va' }), config, now)).toThrow(
      /Bank VA wajib/,
    );
  });

  it('menolak BCA karena tidak ada di allowlist Piti', () => {
    expect(() =>
      buildPitiCreatePaymentRequest(charge({ method: 'va', channel: 'bca' }), config, now),
    ).toThrow(/Bank bca tidak aktif/);
  });

  it('menolak bank yang valid di kontrak tetapi tidak diaktifkan untuk merchant', () => {
    expect(() =>
      buildPitiCreatePaymentRequest(
        charge({ method: 'va', channel: 'bca' }),
        { vaBanks: ['bri' as const] },
        now,
      ),
    ).toThrow(/tidak aktif/);
  });

  it('menolak metode cash dan tidak meminta idempotency key kosong', () => {
    expect(() => buildPitiCreatePaymentRequest(charge({ method: 'cash' }), config, now)).toThrow(
      /belum didukung/,
    );
    expect(() => buildPitiCreatePaymentRequest(charge({ idempotencyKey: '  ' }), config, now)).toThrow(
      /Idempotency key/,
    );
  });
});

describe('normalizePitiCreatePaymentResponse', () => {
  it('menormalisasi respons QRIS dan menyimpan payload tanpa secret', () => {
    const result = normalizePitiCreatePaymentResponse(qrisResponse, charge(), 'attempt-1-key');

    expect(result.gatewayRef).toBe('pay_qris_1');
    expect(result.reference).toBe('attempt-1-key');
    expect(result.expiresAt.toISOString()).toBe('2026-12-17T11:00:00.000Z');
    expect(result.instructions).toContain('Rp910.000');
    expect(result.payload).toMatchObject({
      provider: 'piti',
      method: 'qris',
      total: 910_000,
      feePayer: 'merchant',
      qrisExpiresAt: '2026-12-17T10:05:00.000Z',
    });
    expect(JSON.stringify(result.payload)).not.toMatch(/lbp_|whsec_/);
  });

  it('menormalisasi respons VA dengan nomor dan nama bank', () => {
    const result = normalizePitiCreatePaymentResponse(
      vaResponse,
      charge({ method: 'va', channel: 'mandiri' }),
      'attempt-1-key',
    );

    expect(result.gatewayRef).toBe('pay_va_1');
    expect(result.instructions).toContain('8860123456789012');
    expect(result.payload).toMatchObject({
      vaBank: 'mandiri',
      vaBankName: 'Mandiri',
      vaNumber: '8860123456789012',
    });
  });

  it('menghitung total customer-paid sesuai fee_payer customer', () => {
    const response = { ...vaResponse, fee: 4_000, total: 914_000, net: 910_000, fee_payer: 'customer' };
    const result = normalizePitiCreatePaymentResponse(
      response,
      charge({ method: 'va', channel: 'mandiri' }),
      'attempt-1-key',
    );
    expect(result.payload).toMatchObject({ total: 914_000, feePayer: 'customer' });
    expect(result.instructions).toContain('Rp914.000');
  });

  it('menolak respons dengan total yang tidak konsisten dengan fee', () => {
    const broken = { ...qrisResponse, total: 900_000 };
    expect(() => normalizePitiCreatePaymentResponse(broken, charge(), 'attempt-1-key')).toThrow(
      /tidak konsisten/,
    );
  });

  it('menolak status awal selain pending', () => {
    const paid = { ...qrisResponse, status: 'paid' };
    expect(() => normalizePitiCreatePaymentResponse(paid, charge(), 'attempt-1-key')).toThrow(/Status awal/);
  });

  it('menolak respons yang nominal atau metodenya tidak sesuai permintaan', () => {
    expect(() =>
      normalizePitiCreatePaymentResponse({ ...qrisResponse, amount: 900_000 }, charge(), 'attempt-1-key'),
    ).toThrow(/Nominal/);
    expect(() =>
      normalizePitiCreatePaymentResponse({ ...qrisResponse, method: 'va' }, charge(), 'attempt-1-key'),
    ).toThrow(/Metode/);
  });

  it('menolak respons VA bila bank yang kembali berbeda dari yang diminta', () => {
    expect(() =>
      normalizePitiCreatePaymentResponse(
        vaResponse,
        charge({ method: 'va', channel: 'bri' }),
        'attempt-1-key',
      ),
    ).toThrow(/tidak sesuai bank/);
  });

  it('menolak respons yang tidak memiliki struktur yang diharapkan', () => {
    expect(() => normalizePitiCreatePaymentResponse({ id: 'x' }, charge(), 'attempt-1-key')).toThrow(
      /tidak valid/,
    );
  });
});

describe('formatRupiah', () => {
  it('memberi pemisah ribuan titik', () => {
    expect(formatRupiah(1_000)).toBe('Rp1.000');
    expect(formatRupiah(100_000_000)).toBe('Rp100.000.000');
    expect(formatRupiah(999)).toBe('Rp999');
  });
});
