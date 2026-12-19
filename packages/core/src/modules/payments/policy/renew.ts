import type { PaymentMethod } from '@catering/contracts';

export interface RenewableAttempt {
  method: PaymentMethod;
  status: string;
  chargeState: string;
  expiresAt: Date;
}

/**
 * Renew QR dipakai saat pelanggan meminta tagihan ulang untuk tagihan QRIS yang
 * masih pending dan belum kedaluwarsa, pada gateway yang mendukung renew. Tagihan
 * lama tidak ditutup, sehingga pelanggan tidak punya dua tagihan aktif.
 *
 * Renew tidak dipakai bila pelanggan meminta metode lain atau bank VA.
 */
export function canRenewPendingQris(
  attempt: RenewableAttempt,
  gateway: { supportsRenew: boolean },
  request: { method?: PaymentMethod; hasVaBank: boolean },
  nowMs: number,
): boolean {
  if (!gateway.supportsRenew) return false;
  if (request.hasVaBank) return false;
  if (request.method && request.method !== 'qris') return false;
  if (attempt.method !== 'qris') return false;
  if (attempt.status !== 'pending' || attempt.chargeState !== 'created') return false;
  return attempt.expiresAt.getTime() > nowMs;
}
