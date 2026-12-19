import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import { Link, createFileRoute, useNavigate } from '@tanstack/solid-router';
import { useQuery, useQueryClient } from '@tanstack/solid-query';
import type {
  AdminMenuItemDto,
  CreatedOrderDto,
  DaySettingsDto,
  OrderSettingsDto,
  QuoteRequestDto,
} from '@catering/contracts';
import { ArrowLeft, CircleAlert, CircleCheck, Plus, Trash2 } from 'lucide-solid';
import { AppShell } from '~/components/AppShell';
import { StatusBadge } from '~/components/StatusBadge';
import { api, ApiError } from '~/lib/api';
import { addDays, rp, todayWib } from '~/lib/format';
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert';
import { Button, buttonVariants } from '~/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card';
import { Input } from '~/components/ui/input';
import { Label } from '~/components/ui/label';
import { Select } from '~/components/ui/select';
import { Separator } from '~/components/ui/separator';
import { Textarea } from '~/components/ui/textarea';
import { DatePicker } from '~/components/ui/date-picker';

export const Route = createFileRoute('/new-order')({
  validateSearch: (search: Record<string, unknown>): { quotationId?: string } => ({
    quotationId: typeof search.quotationId === 'string' ? search.quotationId : undefined,
  }),
  component: NewOrderPage,
});

interface ItemRow {
  menuItemId: string;
  portions: number;
}

const SOURCE_OPTIONS = [
  { value: 'manual', label: 'Manual (reguler)' },
  { value: 'po', label: 'PO (partisi PO)' },
];

const METHOD_OPTIONS = [
  { value: 'cash', label: 'Tunai (langsung lunas)' },
  { value: 'qris', label: 'QRIS (menunggu bayar)' },
  { value: 'va', label: 'Virtual Account (menunggu bayar)' },
];

// Server memvalidasi bank terhadap konfigurasi merchant (PITI_VA_BANKS / DOKU_VA_BANKS).
const VA_BANK_OPTIONS = [
  { value: 'bri', label: 'BRI' },
  { value: 'mandiri', label: 'Mandiri' },
  { value: 'bsi', label: 'BSI' },
  { value: 'bca', label: 'BCA' },
];

function NewOrderPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const search = Route.useSearch();
  const quotationId = () => search().quotationId;

  const [source, setSource] = createSignal<'po' | 'manual'>('manual');
  const [serviceDate, setServiceDate] = createSignal(addDays(todayWib(), 2));
  const [name, setName] = createSignal('');
  const [phone, setPhone] = createSignal('');
  const [email, setEmail] = createSignal('');
  const [addressLine, setAddressLine] = createSignal('Ambil di tempat');
  const [district, setDistrict] = createSignal('Sintang Kota');
  const [method, setMethod] = createSignal<'cash' | 'qris' | 'va'>('cash');
  const [vaBank, setVaBank] = createSignal<'bca' | 'bri' | 'mandiri' | 'bsi'>('bri');
  const [notes, setNotes] = createSignal('');
  const [rows, setRows] = createSignal<ItemRow[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<{ message: string; hint?: string } | null>(null);
  const [created, setCreated] = createSignal<CreatedOrderDto | null>(null);
  const [linkWarning, setLinkWarning] = createSignal<string | null>(null);
  const [prefilled, setPrefilled] = createSignal(false);

  const catalog = useQuery(() => ({
    queryKey: ['admin-catalog'],
    queryFn: () => api.get<AdminMenuItemDto[]>('/admin/catalog'),
  }));

  const quotation = useQuery(() => ({
    queryKey: ['quotation', quotationId()],
    queryFn: () => api.get<QuoteRequestDto>(`/admin/quotations/${quotationId()}`),
    enabled: Boolean(quotationId()),
  }));

  // quotationId di URL = alur PO: prefill dari data quotation dan paksa source 'po'.
  createEffect(() => {
    const quote = quotation.data;
    if (!quote || prefilled()) return;
    setPrefilled(true);
    setSource('po');
    setServiceDate(quote.serviceDate);
    setName(quote.name);
    setPhone(quote.phone);
    setEmail(quote.email ?? '');
    setNotes(quote.notes ?? '');
  });

  // Reguler: dibatasi batas porsi per order global. PO: acuan negosiasi marketing
  // adalah kapasitas dapur harian, bukan batas per-order — order besar yang
  // disepakati lewat PO/quotation tidak dimaksudkan tunduk pada batas itu.
  // Belum ada validasi keras di sini; ini hanya referensi, supaya saat fitur
  // approval PO dibangun (fase 2), ia tinggal memakai `dayCapacity` yang sama.
  const orderSettings = useQuery(() => ({
    queryKey: ['admin-order-settings'],
    queryFn: () => api.get<OrderSettingsDto>('/admin/settings/order'),
    enabled: source() === 'manual',
  }));
  const dayCapacity = useQuery(() => ({
    queryKey: ['admin-day-capacity', serviceDate()],
    queryFn: () => api.get<DaySettingsDto>(`/admin/days/${serviceDate()}`),
    enabled: source() === 'po',
  }));

  const portionsCeilingLabel = createMemo(() => {
    if (source() === 'po') {
      const kitchenMaxTotal = dayCapacity.data?.kitchenMaxTotal;
      return kitchenMaxTotal
        ? `Order PO dapat sampai kapasitas dapur harian (${kitchenMaxTotal} porsi) sebagai acuan negosiasi.`
        : 'Order PO mengacu ke kapasitas dapur harian sebagai batas negosiasi.';
    }
    const maxPortionsPerOrder = orderSettings.data?.maxPortionsPerOrder;
    return maxPortionsPerOrder
      ? `Minimal 1 hidangan, maksimal ${maxPortionsPerOrder} porsi per order.`
      : 'Minimal 1 hidangan.';
  });

  const activeItems = createMemo(() => (catalog.data ?? []).filter((item) => item.isActive));

  const itemsById = createMemo(() => {
    const map = new Map<string, AdminMenuItemDto>();
    for (const item of catalog.data ?? []) map.set(item.id, item);
    return map;
  });

  const itemOptions = createMemo(() =>
    activeItems().map((item) => ({ value: item.id, label: `${item.name} — ${rp(item.price)}` })),
  );

  const portions = createMemo(() => rows().reduce((sum, row) => sum + row.portions, 0));
  const total = createMemo(() =>
    rows().reduce((sum, row) => sum + (itemsById().get(row.menuItemId)?.price ?? 0) * row.portions, 0),
  );

  function addRow() {
    const first = activeItems()[0];
    if (!first) return;
    setRows((current) => [...current, { menuItemId: first.id, portions: 50 }]);
  }

  function updateRow(index: number, patch: Partial<ItemRow>) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setError(null);
    if (rows().length === 0) {
      setError({ message: 'Tambahkan minimal satu hidangan.' });
      return;
    }
    if (!serviceDate()) {
      setError({ message: 'Tanggal layanan wajib diisi.' });
      return;
    }
    setBusy(true);
    try {
      const result = await api.post<CreatedOrderDto>('/admin/orders', {
        source: source(),
        serviceDate: serviceDate(),
        customerName: name().trim(),
        customerPhone: phone().trim(),
        ...(email().trim() ? { customerEmail: email().trim() } : {}),
        items: rows().map((row) => ({ menuItemId: row.menuItemId, portions: row.portions })),
        addressLine: addressLine().trim(),
        district: district().trim(),
        paymentMethod: method(),
        ...(method() === 'va' ? { vaBank: vaBank() } : {}),
        ...(notes().trim() ? { notes: notes().trim() } : {}),
      });

      const po = quotation.data?.purchaseOrder;
      if (po && !po.orderId) {
        try {
          await api.patch(`/admin/purchase-orders/${po.id}/link-order`, {
            orderId: result.order.id,
          });
          await queryClient.invalidateQueries({ queryKey: ['quotations'] });
          await queryClient.invalidateQueries({ queryKey: ['quotation', quotationId()] });
          setCreated(result);
          void navigate({ to: '/quotations', search: { toast: 'order-linked' } });
          return;
        } catch (linkErr) {
          setLinkWarning(
            linkErr instanceof ApiError
              ? `Order terbuat, tetapi gagal menautkan ke PO: ${linkErr.message}`
              : 'Order terbuat, tetapi gagal menautkan ke PO. Tautkan manual dari halaman quotation.',
          );
        }
      }

      setCreated(result);
    } catch (err) {
      if (err instanceof ApiError) {
        setError({ message: err.message, ...(err.hint ? { hint: err.hint } : {}) });
      } else {
        setError({ message: 'Gagal membuat order.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppShell
      title="Order manual / PO"
      subtitle="Untuk pesanan telepon, PO korporat, dan pesanan setelah cut-off (dengan audit log)."
      actions={
        <Link class={buttonVariants({ variant: 'outline' })} to="/">
          <ArrowLeft />
          Semua pesanan
        </Link>
      }
    >
      <Show
        when={!created()}
        fallback={
          <Card class="mx-auto max-w-xl">
            <CardHeader>
              <div class="mb-2 flex size-10 items-center justify-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400">
                <CircleCheck class="size-5" />
              </div>
              <CardTitle class="text-xl">Order berhasil dibuat</CardTitle>
              <CardDescription>
                Pesanan manual/PO langsung tercatat dan masuk ke rekap produksi.
              </CardDescription>
              <Show when={linkWarning()}>
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertDescription>{linkWarning()}</AlertDescription>
                </Alert>
              </Show>
            </CardHeader>
            <CardContent class="grid gap-4">
              <dl class="grid gap-3 rounded-lg border p-4 text-sm">
                <div class="flex items-center justify-between gap-4">
                  <dt class="text-muted-foreground">Nomor order</dt>
                  <dd class="font-mono font-medium">{created()!.order.orderNo}</dd>
                </div>
                <div class="flex items-center justify-between gap-4">
                  <dt class="text-muted-foreground">Total</dt>
                  <dd class="font-medium tabular-nums">{rp(created()!.order.total)}</dd>
                </div>
                <div class="flex items-center justify-between gap-4">
                  <dt class="text-muted-foreground">Status</dt>
                  <dd>
                    <StatusBadge status={created()!.order.status} />
                  </dd>
                </div>
              </dl>
              <div class="grid gap-2">
                <p class="text-muted-foreground text-xs">Tautan status untuk pelanggan:</p>
                <code class="bg-muted block overflow-x-auto rounded-md p-2 text-xs">
                  {created()!.statusUrl}
                </code>
              </div>
              <div class="flex flex-wrap gap-2">
                <Link
                  class={buttonVariants()}
                  to="/orders/$orderId"
                  params={{ orderId: created()!.order.id }}
                >
                  Buka detail
                </Link>
                <Link class={buttonVariants({ variant: 'outline' })} to="/">
                  Kembali ke daftar
                </Link>
              </div>
            </CardContent>
          </Card>
        }
      >
        <form onSubmit={submit} class="grid items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div class="grid gap-6">
            <Show when={quotationId()}>
              <Show
                when={quotation.data}
                fallback={
                  <Alert>
                    <AlertTitle>Memuat quotation…</AlertTitle>
                    <AlertDescription>Data pelanggan akan terisi otomatis dari quotation.</AlertDescription>
                  </Alert>
                }
              >
                {(quote) => (
                  <Alert>
                    <AlertTitle>Order dari quotation {quote().name}</AlertTitle>
                    <AlertDescription>
                      <Show
                        when={quote().purchaseOrder}
                        fallback="Quotation ini belum punya PO; order tetap dibuat sebagai order PO."
                      >
                        {(po) => (
                          <>
                            Sumber PO {po().poNumber} · total disepakati {rp(po().agreedTotal)}.
                          </>
                        )}
                      </Show>
                    </AlertDescription>
                  </Alert>
                )}
              </Show>
            </Show>

            <Card>
              <CardHeader>
                <CardTitle>Sumber &amp; pelanggan</CardTitle>
                <CardDescription>Data kontak dipakai untuk notifikasi status pesanan.</CardDescription>
              </CardHeader>
              <CardContent class="grid gap-4">
                <div class="grid gap-4 sm:grid-cols-2">
                  <div class="grid gap-2">
                    <Label for="source">Sumber</Label>
                    <Select
                      id="source"
                      value={source()}
                      onChange={(value) => setSource(value as 'po' | 'manual')}
                      options={SOURCE_OPTIONS}
                      disabled={Boolean(quotationId())}
                      aria-label="Sumber order"
                    />
                  </div>
                  <div class="grid gap-2">
                    <Label for="date">Tanggal layanan</Label>
                    <DatePicker id="date" required value={serviceDate()} onChange={setServiceDate} />
                  </div>
                </div>

                <div class="grid gap-4 sm:grid-cols-2">
                  <div class="grid gap-2">
                    <Label for="name">Nama pelanggan</Label>
                    <Input
                      id="name"
                      required
                      value={name()}
                      onInput={(event) => setName(event.currentTarget.value)}
                    />
                  </div>
                  <div class="grid gap-2">
                    <Label for="phone">Nomor HP</Label>
                    <Input
                      id="phone"
                      required
                      placeholder="0812xxxxxxx"
                      value={phone()}
                      onInput={(event) => setPhone(event.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="grid gap-4 sm:grid-cols-2">
                  <div class="grid gap-2">
                    <Label for="email">Email (opsional)</Label>
                    <Input
                      id="email"
                      type="email"
                      value={email()}
                      onInput={(event) => setEmail(event.currentTarget.value)}
                    />
                  </div>
                  <div class="grid gap-2">
                    <Label for="method">Pembayaran</Label>
                    <Select
                      id="method"
                      value={method()}
                      onChange={(value) => setMethod(value as 'cash' | 'qris' | 'va')}
                      options={METHOD_OPTIONS}
                      aria-label="Metode pembayaran"
                    />
                  </div>
                  <Show when={method() === 'va'}>
                    <div class="grid gap-2">
                      <Label for="va-bank">Bank Virtual Account</Label>
                      <Select
                        id="va-bank"
                        value={vaBank()}
                        onChange={(value) => setVaBank(value as 'bca' | 'bri' | 'mandiri' | 'bsi')}
                        options={VA_BANK_OPTIONS}
                        aria-label="Bank Virtual Account"
                      />
                    </div>
                  </Show>
                </div>

                <div class="grid gap-2">
                  <Label for="address">Alamat</Label>
                  <Input
                    id="address"
                    required
                    value={addressLine()}
                    onInput={(event) => setAddressLine(event.currentTarget.value)}
                  />
                </div>

                <div class="grid gap-4 sm:grid-cols-2">
                  <div class="grid gap-2">
                    <Label for="district">Kecamatan</Label>
                    <Input
                      id="district"
                      value={district()}
                      onInput={(event) => setDistrict(event.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="grid gap-2">
                  <Label for="notes">Catatan</Label>
                  <Textarea
                    id="notes"
                    rows={2}
                    value={notes()}
                    onInput={(event) => setNotes(event.currentTarget.value)}
                  />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="grid gap-1.5">
                    <CardTitle>Hidangan</CardTitle>
                    <CardDescription>{portionsCeilingLabel()}</CardDescription>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addRow}
                    disabled={!catalog.data?.length}
                  >
                    <Plus />
                    Hidangan
                  </Button>
                </div>
              </CardHeader>
              <CardContent class="grid gap-3">
                <Show when={rows().length === 0}>
                  <div class="text-muted-foreground rounded-lg border border-dashed p-4 text-center text-xs">
                    Belum ada hidangan. Tambahkan baris lalu pilih hidangannya.
                  </div>
                </Show>
                <For each={rows()}>
                  {(row, index) => (
                    <div class="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_auto]">
                      <div class="grid gap-2">
                        <Label>Hidangan</Label>
                        <Select
                          value={row.menuItemId}
                          onChange={(value) => updateRow(index(), { menuItemId: value })}
                          options={itemOptions()}
                          aria-label="Pilih hidangan"
                        />
                      </div>
                      <div class="grid gap-2">
                        <Label>Porsi</Label>
                        <Input
                          type="number"
                          min={1}
                          value={row.portions}
                          onInput={(event) =>
                            updateRow(index(), { portions: Number(event.currentTarget.value) })
                          }
                        />
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Hapus hidangan"
                        onClick={() => setRows((current) => current.filter((_, i) => i !== index()))}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  )}
                </For>
              </CardContent>
            </Card>
          </div>

          <aside class="grid gap-4 lg:sticky lg:top-20">
            <Card>
              <CardHeader>
                <CardTitle>Ringkasan</CardTitle>
                <CardDescription>Periksa total sebelum menyimpan.</CardDescription>
              </CardHeader>
              <CardContent class="grid gap-3">
                <div class="flex items-center justify-between text-sm">
                  <span class="text-muted-foreground">Total porsi</span>
                  <strong class="tabular-nums">{portions()}</strong>
                </div>
                <div class="flex items-center justify-between text-sm">
                  <span class="text-muted-foreground">Total harga</span>
                  <strong class="tabular-nums">{rp(total())}</strong>
                </div>
                <Separator />
                <p class="text-muted-foreground text-xs leading-relaxed">
                  Order manual/PO dapat menembus cut-off dan tidak memerlukan CAPTCHA, tetapi tetap tercatat
                  di audit log.
                </p>
              </CardContent>
            </Card>

            <Show when={error()}>
              <Alert variant="destructive">
                <CircleAlert />
                <AlertTitle>{error()!.message}</AlertTitle>
                <Show when={error()!.hint}>
                  <AlertDescription>{error()!.hint}</AlertDescription>
                </Show>
              </Alert>
            </Show>

            <Button
              type="submit"
              size="lg"
              class="w-full"
              disabled={busy() || Boolean(quotationId() && quotation.isLoading)}
            >
              {busy() ? 'Membuat order…' : 'Buat order'}
            </Button>
          </aside>
        </form>
      </Show>
    </AppShell>
  );
}
