import { describe, expect, it } from 'vitest';
import { normalizePitiPaymentEvent } from '../../src/modules/payments/gateways/piti/notification';

function event(type: string, data: Record<string, unknown>, id = 'evt_piti_001'): string {
  return JSON.stringify({
    id,
    object: 'event',
    type,
    mode: 'test',
    created_at: '2026-12-17T10:01:00Z',
    data: {
      object: 'payment',
      id: 'pay_va_1',
      method: 'va',
      status: 'paid',
      amount: 910_000,
      total: 910_000,
      paid_at: '2026-12-17T10:00:30Z',
      paid_late: false,
      ...data,
    },
  });
}

describe('normalizePitiPaymentEvent', () => {
  it('menormalisasi payment.paid menjadi settled dengan nominal total', () => {
    const notification = normalizePitiPaymentEvent(event('payment.paid', {}));

    expect(notification).toEqual({
      eventId: 'evt_piti_001',
      gatewayRef: 'pay_va_1',
      status: 'settled',
      amount: 910_000,
      method: 'va',
      paidAt: '2026-12-17T10:00:30.000Z',
      paidLate: false,
    });
  });

  it('mencocokkan nominal dengan total, bukan amount, saat customer membayar fee', () => {
    const notification = normalizePitiPaymentEvent(
      event('payment.paid', { amount: 910_000, total: 914_000, fee_payer: 'customer' }),
    );
    expect(notification?.amount).toBe(914_000);
  });

  it('menandai pembayaran terlambat tanpa mengubah status menjadi selain settled', () => {
    const notification = normalizePitiPaymentEvent(event('payment.paid', { paid_late: true }));
    expect(notification?.status).toBe('settled');
    expect(notification?.paidLate).toBe(true);
  });

  it('menormalisasi payment.expired menjadi expired', () => {
    const notification = normalizePitiPaymentEvent(
      event('payment.expired', { status: 'expired', paid_at: null }),
    );
    expect(notification).toMatchObject({ status: 'expired', gatewayRef: 'pay_va_1', amount: 910_000 });
    expect(notification).not.toHaveProperty('paidAt');
  });

  it('menolak payment.paid yang membawa review_reason agar tidak dianggap lunas', () => {
    expect(() =>
      normalizePitiPaymentEvent(event('payment.paid', { review_reason: 'amount_mismatch' })),
    ).toThrow(/review manual: amount_mismatch/);
    expect(() =>
      normalizePitiPaymentEvent(event('payment.paid', { review_reason: 'duplicate_payment' })),
    ).toThrow(/duplicate_payment/);
  });

  it('menolak payment.paid yang status payment-nya bukan paid', () => {
    expect(() => normalizePitiPaymentEvent(event('payment.paid', { status: 'pending' }))).toThrow(
      /tidak sesuai/,
    );
  });

  it('mengabaikan webhook.test yang dikirim dashboard saat URL disimpan', () => {
    const body = JSON.stringify({
      id: 'evt_test_001',
      object: 'event',
      type: 'webhook.test',
      mode: 'test',
      created_at: '2026-12-17T10:01:00Z',
      data: { object: 'event', message: 'Webhook test' },
    });
    expect(normalizePitiPaymentEvent(body)).toBeNull();
  });

  it('mengabaikan tipe event baru yang belum dikenal adapter', () => {
    expect(normalizePitiPaymentEvent(event('refund.succeeded', {}))).toBeNull();
  });

  it('menolak status yang tidak dikenal, nominal non-integer, dan timestamp rusak', () => {
    expect(() => normalizePitiPaymentEvent(event('payment.paid', { total: 910_000.5 }))).toThrow(
      /tidak lengkap/,
    );
    expect(() => normalizePitiPaymentEvent(event('payment.paid', { paid_at: 'bukan-tanggal' }))).toThrow(
      /Waktu pembayaran/,
    );
  });

  it('menolak payload yang bukan JSON atau tidak memiliki id event', () => {
    expect(() => normalizePitiPaymentEvent('{bukan json')).toThrow(/bukan JSON/);
    expect(() => normalizePitiPaymentEvent(event('payment.paid', {}, ''))).toThrow(/tidak lengkap/);
  });

  it('menolak payload dengan object selain payment', () => {
    const body = JSON.parse(event('payment.paid', {}));
    body.data.object = 'refund';
    expect(() => normalizePitiPaymentEvent(JSON.stringify(body))).toThrow(/tidak lengkap/);
  });
});
