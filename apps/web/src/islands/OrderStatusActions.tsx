import { Show, createSignal, onCleanup, onMount } from 'solid-js';
import { QRIS_MAX_AMOUNT, type OrderAvailableActionsDto, type OrderDto, type PaymentMethod } from '@catering/contracts';
import { FALLBACK_VA_BANKS, loadPaymentOptions } from '../lib/payment-options';

const VA_BANK_OPTIONS = [
  { value: 'bca', label: 'BCA' },
  { value: 'bri', label: 'BRI' },
  { value: 'mandiri', label: 'Mandiri' },
  { value: 'bsi', label: 'BSI' },
] as const;
import { apiFetch, ClientError } from '../lib/client';
import { countdown } from '../lib/format';

interface Props {
  orderId: string;
  token: string;
  pendingPayment: boolean;
  holdExpiresAt: string | null;
  /** Batas waktu instrumen pembayaran; terpisah dari hold order (ADR 0008 D2). */
  paymentExpiresAt: string | null;
  gatewayRef: string | null;
  /** Otorisasi UX dari server; endpoint tetap memvalidasi ulang state. */
  availableActions: OrderAvailableActionsDto;
  orderNo: string;
  paymentMethod: PaymentMethod | null;
  total: number;
}

export default function OrderStatusActions(props: Props) {
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [holdRemaining, setHoldRemaining] = createSignal(countdown(props.holdExpiresAt));
  const [paymentRemaining, setPaymentRemaining] = createSignal(countdown(props.paymentExpiresAt));
  const [vaBank, setVaBank] = createSignal<'bca' | 'bri' | 'mandiri' | 'bsi'>('bri');
  const [vaBanks, setVaBanks] = createSignal<string[]>(FALLBACK_VA_BANKS);

  onMount(() => {
    void loadPaymentOptions().then((options) => {
      if (!options || options.vaBanks.length === 0) return;
      setVaBanks(options.vaBanks);
      if (!options.vaBanks.includes(vaBank())) {
        setVaBank(options.vaBanks[0] as 'bca' | 'bri' | 'mandiri' | 'bsi');
      }
    });
    const timer = window.setInterval(() => {
      setHoldRemaining(countdown(props.holdExpiresAt));
      setPaymentRemaining(countdown(props.paymentExpiresAt));
    }, 1000);
    onCleanup(() => window.clearInterval(timer));

    if (!props.pendingPayment) return;
    let polling = false;
    const poll = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const result = await apiFetch<{ order: OrderDto }>(`/orders/${encodeURIComponent(props.token)}`);
        const newStatus = result.order.status;
        // Redirect ke halaman terima kasih hanya untuk status pembayaran sukses
        if (newStatus === 'paid' || newStatus === 'paid_after_expiry') {
          window.location.href = `/thank-you/${encodeURIComponent(props.token)}`;
        } else if (newStatus !== 'pending_payment') {
          // Untuk status lain (expired, cancelled, dll) cukup reload
          window.location.reload();
        }
      } catch {
        // Coba lagi pada interval berikutnya.
      } finally {
        polling = false;
      }
    }, 5000);
    onCleanup(() => window.clearInterval(poll));
  });

  const canSimulate = () => props.availableActions.canSimulatePayment;
  const canRegenerate = () => props.availableActions.canRegeneratePayment;
  const canCancel = () => props.availableActions.canCancelOrder;

  // Di atas batas QRIS, tagihan hanya bisa memakai VA (ADR 0010 §5.3).
  const forceVa = () => props.total > QRIS_MAX_AMOUNT;
  const retryMethod = () => (forceVa() ? 'va' : props.paymentMethod);
  const needsVaBank = () => props.paymentMethod === 'va' || forceVa();

  async function simulatePayment() {
    if (!props.gatewayRef) return;
    setBusy('pay');
    setError(null);
    try {
      await apiFetch(`/dev/payments/${encodeURIComponent(props.gatewayRef)}/settle`, { method: 'POST' });
      window.location.reload();
    } catch (err) {
      setError(err instanceof ClientError ? err.message : 'Gagal mensimulasikan pembayaran.');
    } finally {
      setBusy(null);
    }
  }

  async function retryPayment() {
    setBusy('retry');
    setError(null);
    try {
      await apiFetch(`/orders/${props.orderId}/payment-retry?token=${encodeURIComponent(props.token)}`, {
        method: 'POST',
        body: JSON.stringify({
          ...(retryMethod() ? { method: retryMethod() } : {}),
          ...(needsVaBank() ? { vaBank: vaBank() } : {}),
        }),
      });
      window.location.reload();
    } catch (err) {
      setError(err instanceof ClientError ? err.message : 'Gagal membuat tagihan ulang.');
    } finally {
      setBusy(null);
    }
  }

  async function cancelOrder() {
    const reason = window.prompt('Alasan pembatalan (boleh dikosongkan):', 'Berubah rencana');
    if (reason === null) return;
    setBusy('cancel');
    setError(null);
    try {
      await apiFetch(`/orders/${props.orderId}/cancel?token=${encodeURIComponent(props.token)}`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason || 'Dibatalkan pelanggan' }),
      });
      window.location.reload();
    } catch (err) {
      setError(err instanceof ClientError ? err.message : 'Gagal membatalkan pesanan.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div style="display: grid; gap: 0.6rem; margin-top: 1rem">
      <Show when={props.pendingPayment && props.holdExpiresAt}>
        <div class="alert alert-warn" style="display: flex; justify-content: space-between; gap: 1rem">
          <span>Sisa waktu hold</span>
          <span class="countdown">{holdRemaining()}</span>
        </div>
      </Show>

      <Show when={props.pendingPayment && props.paymentExpiresAt}>
        <div class="alert alert-warn" style="display: flex; justify-content: space-between; gap: 1rem">
          <span>Tagihan berlaku sampai</span>
          <span class="countdown">{paymentRemaining()}</span>
        </div>
      </Show>

      <Show when={canSimulate()}>
        <button
          type="button"
          class="btn btn-primary"
          onClick={() => void simulatePayment()}
          disabled={busy() !== null}
        >
          {busy() === 'pay' ? 'Memproses…' : 'Simulasikan pembayaran (mode uji)'}
        </button>
      </Show>

      <Show when={canRegenerate() && needsVaBank()}>
        <label style="display: grid; gap: 0.35rem">
          <span class="tiny">
            Bank Virtual Account
            {forceVa() ? ' — tagihan di atas batas QRIS' : ''}
          </span>
          <select class="select" value={vaBank()} onChange={(event) => setVaBank(event.currentTarget.value as 'bca' | 'bri' | 'mandiri' | 'bsi')}>
            {VA_BANK_OPTIONS.filter((option) => vaBanks().includes(option.value)).map((option) => (
              <option value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
      </Show>

      <Show when={canRegenerate()}>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={() => void retryPayment()}
          disabled={busy() !== null}
        >
          {busy() === 'retry' ? 'Memproses…' : 'Buat tagihan ulang'}
        </button>
      </Show>

      <Show when={canCancel()}>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={() => void cancelOrder()}
          disabled={busy() !== null}
        >
          {busy() === 'cancel' ? 'Membatalkan…' : 'Batalkan pesanan'}
        </button>
      </Show>

      <a
        class="btn btn-ghost"
        href={`https://wa.me/6281234567890?text=${encodeURIComponent(`Halo, saya ingin menanyakan pesanan ${props.orderNo}.`)}`}
        target="_blank"
        rel="noopener"
      >
        Hubungi dapur via WhatsApp
      </a>

      <Show when={error()}>
        <div class="alert alert-error" role="alert">
          {error()}
        </div>
      </Show>
    </div>
  );
}
