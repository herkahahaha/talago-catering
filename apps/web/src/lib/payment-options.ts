import type { PaymentOptionsDto } from '@catering/contracts';
import { apiFetch } from './client';

/**
 * Bank VA yang aman ditampilkan saat opsi gagal dimuat. Ketiganya tersedia di
 * DOKU maupun Piti. BCA sengaja tidak masuk daftar fallback karena belum tentu
 * tersedia pada gateway aktif.
 */
export const FALLBACK_VA_BANKS = ['bri', 'mandiri', 'bsi'];

export async function loadPaymentOptions(): Promise<PaymentOptionsDto | null> {
  try {
    return await apiFetch<PaymentOptionsDto>('/payment-options');
  } catch {
    return null;
  }
}
