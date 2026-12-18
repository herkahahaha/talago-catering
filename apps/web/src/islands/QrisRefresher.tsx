import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { apiFetch, ClientError } from '../lib/client';

/** Mulai memperbarui QR ini waktu sebelum QR habis. */
const REFRESH_BEFORE_MS = 60_000;

interface QrisRefresherProps {
  orderId: string;
  token: string;
  /** Batas waktu QR (ISO) dari presentasi pembayaran. */
  expiresAt: string;
}

/**
 * Memperbarui QR QRIS sebelum habis dengan memanggil retry tagihan, yang untuk
 * QRIS pending memakai renew QR pada payment yang sama. Setelah berhasil,
 * halaman dimuat ulang agar QR baru tampil.
 *
 * Bila QR sudah habis saat halaman dibuka, pembaruan tidak dijalankan otomatis.
 * Pelanggan memakai tombol "Buat tagihan ulang", agar tidak ada tagihan baru
 * yang dibuat tanpa tindakan pelanggan.
 */
export default function QrisRefresher(props: QrisRefresherProps) {
  const [state, setState] = createSignal<'waiting' | 'refreshing' | 'expired' | 'failed'>('waiting');
  const [message, setMessage] = createSignal<string | null>(null);
  let timer: number | undefined;

  async function refresh() {
    setState('refreshing');
    try {
      await apiFetch(`/orders/${props.orderId}/payment-retry?token=${encodeURIComponent(props.token)}`, {
        method: 'POST',
        body: JSON.stringify({ method: 'qris' }),
      });
      window.location.reload();
    } catch (err) {
      setState('failed');
      setMessage(err instanceof ClientError ? err.message : 'QR tidak dapat diperbarui. Muat ulang halaman.');
    }
  }

  onMount(() => {
    const remaining = Date.parse(props.expiresAt) - Date.now();
    if (Number.isNaN(remaining) || remaining <= 0) {
      setState('expired');
      return;
    }
    const delay = Math.max(0, remaining - REFRESH_BEFORE_MS);
    timer = window.setTimeout(() => void refresh(), delay);
  });

  onCleanup(() => window.clearTimeout(timer));

  return (
    <Show when={state() !== 'waiting'}>
      <p class="order-pay-note" role="status">
        <Show when={state() === 'expired'}>QR sudah habis. Gunakan tombol "Buat tagihan ulang" di bawah.</Show>
        <Show when={state() === 'refreshing'}>QR hampir habis, sedang memperbarui…</Show>
        <Show when={state() === 'failed'}>{message()}</Show>
      </p>
    </Show>
  );
}
