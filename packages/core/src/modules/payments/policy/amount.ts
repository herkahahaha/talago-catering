import type { PaymentMethod } from '@catering/contracts';
import { AppError } from '../../../lib/ids';

/**
 * Batas nominal transaksi QRIS sebesar Rp10.000.000 mengikuti kebijakan
 * Bank Indonesia (keputusan pemilik, ADR 0010 §5 nomor 3). Batas ini berlaku
 * untuk semua provider, bukan hanya Piti.
 */
export const QRIS_MAX_AMOUNT = 10_000_000;

export function exceedsQrisLimit(method: PaymentMethod, amount: number): boolean {
  return method === 'qris' && amount > QRIS_MAX_AMOUNT;
}

/** Permintaan metode QRIS eksplisit di atas batas ditolak. */
export function assertMethodAmountAllowed(method: PaymentMethod, amount: number): void {
  if (exceedsQrisLimit(method, amount)) {
    throw new AppError(
      'VALIDATION_ERROR',
      `QRIS hanya dapat digunakan untuk tagihan hingga Rp${QRIS_MAX_AMOUNT.toLocaleString('id-ID')}. Pilih Virtual Account.`,
    );
  }
}

/**
 * Metode yang dipakai saat pelanggan tidak memilih secara eksplisit. Jika
 * metode awal QRIS melewati batas, beralih ke VA bila gateway mendukungnya.
 */
export function fallbackMethodForAmount(
  method: PaymentMethod,
  gateway: { capabilities: { readonly methods: readonly PaymentMethod[] } },
  amount: number,
): PaymentMethod {
  if (!exceedsQrisLimit(method, amount)) return method;
  if (gateway.capabilities.methods.includes('va')) return 'va';
  throw new AppError(
    'VALIDATION_ERROR',
    `Tagihan di atas Rp${QRIS_MAX_AMOUNT.toLocaleString('id-ID')} tidak dapat dibayar dengan QRIS, dan Virtual Account tidak tersedia.`,
  );
}
