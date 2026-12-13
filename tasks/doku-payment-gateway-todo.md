# Todo: DOKU Payment Gateway

Plan induk: [`tasks/doku-payment-gateway-plan.md`](doku-payment-gateway-plan.md)  
Decision record: [ADR 0007](../docs/adr/0007-doku-payment-gateway.md)  
Branch: `feat/doku-payment-gateway`

> Checklist ini sengaja belum dicentang. Item hanya boleh ditandai selesai setelah perubahan dan verifikasi benar-benar dilakukan.

---

## Task 0 — Refactor gateway boundary dan review dokumentasi

- [x] Pisahkan kontrak gateway ke `gateways/types.ts`.
- [x] Pindahkan mock adapter ke `gateways/mock/index.ts`.
- [x] Tambahkan boundary adapter Xendit, Midtrans, dan DOKU.
- [x] Tambahkan registry provider berdasarkan `PAYMENT_GATEWAY`.
- [x] Tambahkan capability-based policy gate sebelum charge.
- [x] Tambahkan policy layer untuk capability provider.
- [x] Hapus scaffold DOKU lama yang berisi asumsi endpoint/signature.
- [x] Jalankan lint/typecheck/test untuk memvalidasi refactor.
- [x] Tambahkan `PaymentPresentationDto` dan mapper method-specific yang backward-compatible.
- [x] Ekspos action availability order/payment dari server.
- [x] Tambahkan test kontrak untuk presentation mapper dan action availability.



- [ ] Review ADR 0007; konfirmasi keputusan terbuka sebelum mengunci kontrak.
- [ ] Konfirmasi produk API DOKU yang digunakan (SNAP/legacy) untuk masing-masing channel.
- [ ] Konfirmasi channel VA bank dan e-wallet aktif pada akun merchant.
- [ ] Cocokkan setiap endpoint, header, string-to-sign, token flow, payload, response, dan webhook dengan dokumentasi resmi yang relevan.
- [ ] Rewrite/hapus scaffold `packages/core/src/modules/payments/doku.ts` yang tidak tervalidasi.

**Acceptance criteria**
- Tidak ada nilai channel, endpoint, atau field request yang berasal dari asumsi.
- Dokumen mencatat produk API dan versi yang digunakan per channel.

**Dependencies:** None  
**Checkpoint:** ADR terbuka ditutup atau eksplisit ditunda dengan scope yang dipersempit.

---

## Task 1 — Domain contract, channel selection, dan environment

- [ ] Putuskan apakah `ewallet` menjadi `PaymentMethod` domain baru.
- [ ] Putuskan bentuk input pemilihan bank/channel yang tidak mengikat domain ke DOKU.
- [ ] Tambahkan schema validation dan server-side channel allowlist.
- [ ] Pastikan customer name diteruskan ke `ChargeInput` dari data order/customer yang benar.
- [ ] Tambahkan DOKU env config (base URL sandbox/prod, client ID/secret, private key, merchant/channel IDs sesuai kebutuhan aktual).
- [ ] Validasi konfigurasi DOKU hanya saat provider DOKU dipilih.
- [ ] Tambahkan migration baru jika perubahan enum/schema DB diperlukan.
- [ ] Implementasikan provider registry/factory setelah adapter provider siap; pertahankan `mock` sebagai default.
- [ ] Implementasikan policy layer untuk aturan domain/regulasi terpisah dari provider capabilities.
- [ ] Pastikan payment retry mempertahankan pilihan channel atau meminta pilihan baru secara eksplisit.

**Acceptance criteria**
- Mock tetap berjalan tanpa env DOKU.
- Konfigurasi DOKU invalid gagal saat startup/provider dipilih dengan pesan yang tidak membocorkan secret.
- API menolak channel yang tidak ada di allowlist.

**Dependencies:** Task 0  
**Checkpoint:** lint/typecheck dan tes schema/factory lulus.

---

## Task 2 — DOKU client dan charge creation

- [ ] Implementasikan token acquisition sesuai dokumentasi produk DOKU yang dikonfirmasi.
- [ ] Implementasikan request signature sesuai canonical string resmi.
- [ ] Implementasikan VA per bank channel yang disetujui.
- [ ] Implementasikan QRIS.
- [ ] Implementasikan e-wallet per provider/channel yang disetujui.
- [ ] Normalisasikan hasil ke `ChargeResult` dan DTO payment instructions yang sesuai.
- [ ] Tambahkan timeout, request ID, error mapping, dan sanitasi log.
- [ ] Tangani timeout/unknown outcome agar retry tidak membuat charge ganda.
- [ ] Simpan payload response yang disanitasi; jangan simpan token/credential.

**Acceptance criteria**
- Setiap channel punya request/response fixture test.
- Response tidak lengkap atau provider error tidak menghasilkan instruksi pembayaran palsu.
- Nominal dan expiry yang disimpan sama dengan request yang dikirim.

**Dependencies:** Task 1  
**Checkpoint:** unit tests seluruh channel lulus.

---

## Task 3 — Webhook verification dan payment lifecycle

- [ ] Tentukan kontrak route/header webhook sesuai format notifikasi DOKU merchant.
- [ ] Perluas interface webhook atau buat route DOKU khusus tanpa merusak mock.
- [ ] Ambil raw body dan header asli tanpa serialize ulang sebelum signature verification.
- [ ] Implementasikan signature verification dengan test vector resmi.
- [ ] Normalisasikan event DOKU ke schema internal.
- [ ] Integrasikan event dedupe, reference matching, amount matching, audit, dan status transitions.
- [ ] Uji invalid signature, malformed body, unknown status, unknown reference, amount mismatch, duplicate event, dan callback terlambat.
- [ ] Implementasikan inquiry/reconciliation jika tersedia dan dibutuhkan.

**Acceptance criteria**
- Invalid signature tidak menyentuh payment/order state.
- Event duplicate tidak menghasilkan efek ganda.
- Hanya status sukses yang terpetakan eksplisit dan nominal cocok yang dapat melunasi order.
- Webhook mock existing tetap lulus.

**Dependencies:** Task 1, Task 2  
**Checkpoint:** unit/integration tests webhook lulus.

---

## Task 4 — Sandbox QA

- [ ] Siapkan sandbox credentials di environment aman.
- [ ] Uji create VA + transfer/settlement + callback untuk setiap bank aktif.
- [ ] Uji QRIS create + scan + settlement + callback + expiry.
- [ ] Uji e-wallet redirect/deeplink + success/cancel/expiry + callback.
- [ ] Uji callback duplicate, late callback, invalid signature, amount mismatch, dan provider timeout.
- [ ] Verifikasi payment row, order state, audit log, dan notifikasi.
- [ ] Catat hasil QA tanpa credential atau data pribadi.

**Acceptance criteria**
- Setiap channel dalam scope lulus end-to-end sandbox.
- Tidak ada pembayaran sukses yang tidak terhubung ke payment/order yang benar.
- Semua skenario gagal aman dan dapat direkonsiliasi.

**Dependencies:** Task 2, Task 3  
**Checkpoint:** bukti sandbox tersedia untuk direview.

---

## Task 5 — Dokumentasi, release readiness, dan rollback

- [ ] Update `docs/api.md` untuk kontrak checkout/payment/webhook aktual.
- [ ] Update `docs/architecture.md` untuk provider selection dan lifecycle.
- [ ] Update env example tanpa nilai secret.
- [ ] Jalankan `pnpm lint`, `pnpm typecheck`, `pnpm test`, dan build aplikasi terdampak.
- [ ] Verifikasi `PAYMENT_GATEWAY=mock` tetap bekerja.
- [ ] Lakukan rollback drill dengan transaksi DOKU pending/success yang direkonsiliasi.
- [ ] Audit secret handling, signature, timeout, retry, idempotency, dan log.
- [ ] Ubah status ADR 0007 menjadi Diterima hanya setelah keputusan dan verifikasi lengkap.
- [ ] Siapkan PR review dengan hasil test otomatis dan sandbox.

**Acceptance criteria**
- Dokumen sinkron dengan kode.
- Test otomatis dan build lulus.
- Rollback tidak menghapus payment historis atau meninggalkan transaksi aktif tanpa rekonsiliasi.
- Default gateway tetap mock sampai aktivasi produksi disetujui.

**Dependencies:** Task 0–4  
**Checkpoint:** siap untuk review; belum berarti siap live sampai credential production dan aktivasi disetujui.

## Hardening — payment consistency dan recovery

- [x] Webhook event yang tersimpan tetapi belum selesai dapat diproses ulang pada retry provider.
- [x] Refund dibuat idempoten per payment attempt dengan unique constraint database.
- [x] Payment tetap `paid` selama refund masih `queued`; status menjadi `refunded` setelah refund selesai dikonfirmasi.
- [x] Retry penyelesaian refund menyinkronkan ulang status payment bila request sebelumnya terhenti setelah update refund.
- [x] Pembatalan provider dipindahkan setelah commit transaksi order; invoice hanya ditandai expired setelah provider mengonfirmasi.
- [x] Countdown invoice ditampilkan untuk payment pending, tidak hanya simulasi mock.
- [x] Pindahkan charge creation ke pola saga/outbox dengan provider idempotency key.
- [x] Tambahkan worker rekonsiliasi untuk payment/refund yang tertinggal akibat kegagalan proses.

### Catatan implementasi (2026-12-13)

Charge saga/outbox:

- `payments` kini punya `charge_state` (`pending | created | failed`) dan `charge_idempotency_key` unik.
- Tabel `payment_charge_outbox` menyimpan `idempotency_key`, order, metode, nominal, dan lease dispatch.
- Transaksi DB hanya menulis payment + outbox; provider dipanggil setelah commit. Kegagalan provider menandai attempt `failed` dengan pesan tersanitasi.
- `dispatchPaymentCharge()` mengklaim outbox secara atomik (single-flight) dan memakai ulang idempotency key saat retry.
- `resumePendingCharges()` melanjutkan outbox yang tertinggal; provider tanpa `supportsIdempotency` tidak di-retry otomatis setelah outcome tidak diketahui.
- Migrasi: `packages/core/drizzle/0006_payment_charge_outbox.sql`.
- Test: `packages/core/tests/integration/payment-lifecycle.test.ts` — dispatch setelah commit terlihat dari koneksi lain, recovery memakai key yang sama, dan 4 dispatch bersamaan hanya memanggil provider sekali.

Webhook single-flight:

- `webhook_events` mendapat `locked_at`, `locked_by`, `attempts`, `last_error`.
- `claimWebhookEvent()` mengklaim event baru atau mengambil alih lease kedaluwarsa; event yang sedang diproses menghasilkan outcome `in_progress`.
- `markWebhookProcessed()` hanya berlaku untuk pemegang lease; `releaseWebhookClaim()` melepas lease saat pemrosesan gagal.
- Test: lease aktif menolak pemrosesan ganda, lease kedaluwarsa dapat dilanjutkan, dan dua retry bersamaan hanya menghasilkan satu efek/refund.
- Keputusan arsitektur: [`docs/adr/0009-payment-charge-outbox-dan-webhook-lease.md`](../docs/adr/0009-payment-charge-outbox-dan-webhook-lease.md).


Worker rekonsiliasi (pg-boss, zona waktu Asia/Jakarta):

- Queue `payment-reconciliation` berjalan setiap menit dan memanggil `resumePendingCharges()` (maks. 20 outbox per siklus).
- Queue `refund-reconciliation` berjalan setiap lima menit; refund `completed` yang payment-nya belum `refunded` diperbaiki secara idempoten dan diaudit. `payment_reconciled_at` menjadi cursor durable agar batch tidak mengulang record yang sudah sinkron.
- Refund `queued` tidak pernah auto-complete. Refund yang menunggu lebih dari 24 jam dihitung dan ditampilkan di log agar tetap menjadi tindak lanjut manual.
- Test integrasi mensimulasikan crash di antara penyimpanan status refund dan sinkronisasi payment, memastikan retry tidak mengulang record yang sudah sinkron, serta memastikan refund queued tidak disentuh.
- Migrasi: `packages/core/drizzle/0007_refund_payment_reconciled.sql`.
