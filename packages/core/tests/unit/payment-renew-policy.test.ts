import { describe, expect, it } from 'vitest';
import { canRenewPendingQris, type RenewableAttempt } from '../../src/modules/payments/policy/renew';

const now = Date.parse('2026-12-18T04:00:00.000Z');
const pendingQris: RenewableAttempt = {
  method: 'qris',
  status: 'pending',
  chargeState: 'created',
  expiresAt: new Date(now + 10 * 60_000),
};
const supported = { supportsRenew: true };
const plainRequest = { hasVaBank: false };

describe('canRenewPendingQris', () => {
  it('mengizinkan renew untuk QRIS pending yang belum kedaluwarsa pada gateway pendukung', () => {
    expect(canRenewPendingQris(pendingQris, supported, plainRequest, now)).toBe(true);
    expect(canRenewPendingQris(pendingQris, supported, { method: 'qris', hasVaBank: false }, now)).toBe(true);
  });

  it('menolak gateway yang tidak mendukung renew', () => {
    expect(canRenewPendingQris(pendingQris, { supportsRenew: false }, plainRequest, now)).toBe(false);
  });

  it('menolak bila pelanggan meminta VA atau bank VA', () => {
    expect(canRenewPendingQris(pendingQris, supported, { method: 'va', hasVaBank: false }, now)).toBe(false);
    expect(canRenewPendingQris(pendingQris, supported, { hasVaBank: true }, now)).toBe(false);
  });

  it('menolak tagihan VA, sudah settled, kedaluwarsa, atau outcome create belum diketahui', () => {
    expect(canRenewPendingQris({ ...pendingQris, method: 'va' }, supported, plainRequest, now)).toBe(false);
    expect(canRenewPendingQris({ ...pendingQris, status: 'paid' }, supported, plainRequest, now)).toBe(false);
    expect(
      canRenewPendingQris({ ...pendingQris, chargeState: 'pending' }, supported, plainRequest, now),
    ).toBe(false);
    expect(
      canRenewPendingQris({ ...pendingQris, expiresAt: new Date(now - 1) }, supported, plainRequest, now),
    ).toBe(false);
  });
});
