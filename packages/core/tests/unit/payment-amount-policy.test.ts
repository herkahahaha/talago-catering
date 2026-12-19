import { describe, expect, it } from 'vitest';
import {
  assertMethodAmountAllowed,
  exceedsQrisLimit,
  fallbackMethodForAmount,
  QRIS_MAX_AMOUNT,
} from '../../src/modules/payments/policy/amount';

const qrisAndVa = { capabilities: { methods: ['qris', 'va'] as const } };
const qrisOnly = { capabilities: { methods: ['qris'] as const } };

describe('batas nominal QRIS', () => {
  it('batas QRIS adalah Rp10.000.000', () => {
    expect(QRIS_MAX_AMOUNT).toBe(10_000_000);
  });

  it('nominal tepat di batas masih diizinkan, satu rupiah di atas ditolak', () => {
    expect(exceedsQrisLimit('qris', 10_000_000)).toBe(false);
    expect(exceedsQrisLimit('qris', 10_000_001)).toBe(true);
  });

  it('batas hanya berlaku untuk QRIS, VA tidak terpengaruh', () => {
    expect(exceedsQrisLimit('va', 50_000_000)).toBe(false);
  });

  it('permintaan QRIS eksplisit di atas batas ditolak dengan pesan yang menyarankan VA', () => {
    expect(() => assertMethodAmountAllowed('qris', 12_000_000)).toThrow(/Pilih Virtual Account/);
    expect(() => assertMethodAmountAllowed('qris', 10_000_000)).not.toThrow();
  });
});

describe('fallbackMethodForAmount', () => {
  it('tetap QRIS untuk nominal di bawah atau sama dengan batas', () => {
    expect(fallbackMethodForAmount('qris', qrisAndVa, 9_000_000)).toBe('qris');
  });

  it('beralih ke VA untuk nominal di atas batas bila VA tersedia', () => {
    expect(fallbackMethodForAmount('qris', qrisAndVa, 12_000_000)).toBe('va');
  });

  it('menolak bila nominal di atas batas dan VA tidak tersedia', () => {
    expect(() => fallbackMethodForAmount('qris', qrisOnly, 12_000_000)).toThrow(
      /tidak dapat dibayar dengan QRIS/,
    );
  });

  it('metode VA tidak pernah diubah', () => {
    expect(fallbackMethodForAmount('va', qrisOnly, 50_000_000)).toBe('va');
  });
});
