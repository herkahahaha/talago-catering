import { describe, expect, it } from 'vitest';
import { toPaymentPresentationDto } from '../../src/index';

describe('toPaymentPresentationDto', () => {
  it('memetakan QRIS dan menandai simulasi', () => {
    expect(
      toPaymentPresentationDto('qris', {
        simulated: true,
        qrPayload: 'QRIS-PAYLOAD',
        qrImageUrl: 'https://cdn.example.com/qr.png',
      }),
    ).toEqual({
      type: 'qris',
      qrPayload: 'QRIS-PAYLOAD',
      qrImageUrl: 'https://cdn.example.com/qr.png',
      qrExpiresAt: null,
      isSimulation: true,
    });
  });

  it('memetakan virtual account dengan fallback vaNumber', () => {
    expect(
      toPaymentPresentationDto('va', {
        bankName: 'BCA',
        vaNumber: '880812345678',
      }),
    ).toEqual({
      type: 'virtual_account',
      bankName: 'BCA',
      accountNumber: '880812345678',
      isSimulation: false,
    });
  });

  it('hanya menerima redirect HTTPS tanpa kredensial', () => {
    expect(
      toPaymentPresentationDto('qris', {
        presentationType: 'redirect',
        checkoutUrl: 'https://pay.example.com/checkout/abc',
      }),
    ).toEqual({
      type: 'redirect',
      checkoutUrl: 'https://pay.example.com/checkout/abc',
      isSimulation: false,
    });

    expect(
      toPaymentPresentationDto('qris', {
        presentationType: 'redirect',
        checkoutUrl: 'http://pay.example.com/checkout/abc',
      }),
    ).toMatchObject({ type: 'qris', qrPayload: null, qrImageUrl: null });

    expect(
      toPaymentPresentationDto('qris', {
        presentationType: 'redirect',
        checkoutUrl: 'https://user:pass@pay.example.com/checkout/abc',
      }),
    ).toMatchObject({ type: 'qris', qrPayload: null });
  });

  it('memetakan cash dan fallback generic', () => {
    expect(toPaymentPresentationDto('cash', { simulated: true })).toEqual({
      type: 'cash',
      isSimulation: true,
    });
    expect(toPaymentPresentationDto('va', null)).toEqual({
      type: 'virtual_account',
      bankName: null,
      accountNumber: null,
      isSimulation: false,
    });
  });
});
