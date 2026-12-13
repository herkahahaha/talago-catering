# Implementation Plan: DOKU Payment Gateway

Status: **Scope confirmed — DOKU Direct API SNAP; implementation in progress**  
Branch: `feat/doku-payment-gateway`  
Target: menambahkan DOKU di belakang payment gateway abstraction yang sudah ada.

Dokumen ini tidak menggantikan `tasks/plan.md` atau `tasks/todo.md` (Quotation → PO). Ini adalah workstream terpisah.

## Baseline yang sudah ditemukan

- Kontrak `PaymentGateway` dan `PaymentGatewayCapabilities` berada di `gateways/types.ts`.
- `MockPaymentGateway` berada di `gateways/mock/index.ts`.
- Policy capability berada di `policy/`; service tidak lagi memiliki implementasi mock.
- Registry `getPaymentGateway()` sudah memilih adapter dari `PAYMENT_GATEWAY` untuk mock, Xendit, Midtrans, dan DOKU.
- Xendit/Midtrans/DOKU masih placeholder dengan capability kosong; policy akan menolak metode pembayaran sampai implementasi adapter tersedia.
- Domain `PaymentMethod` saat ini `qris | va | cash`.
- `ChargeInput` memiliki `customerName`, tetapi service mengirim string kosong.
- API webhook menerima `x-payment-signature` dan payload internal generik.
- Checkout dan payment instructions sudah tersedia; tidak perlu membuat checkout flow baru.
- `PaymentPresentationDto` dan mapper sudah tersedia untuk QRIS, VA, redirect HTTPS, cash, dan fallback generic.
- `OrderDto.availableActions` sudah mengekspos simulasi, regenerate, dan cancel availability berdasarkan state server; endpoint tetap menjadi otoritas final.

## Prinsip implementasi

1. Provider adapter tidak mengakses DB dan tidak mengubah state order.
2. Domain/regulatory policy berada di `policy/`; adapter hanya mengekspos technical capabilities.
2. Semua channel harus dipetakan ke kontrak domain yang eksplisit.
3. Bank/wallet channel dikendalikan allowlist server, bukan nilai bebas dari client.
4. Webhook memakai raw body + header provider asli; verifikasi selalu sebelum parsing dan mutasi DB.
5. `mock` tetap default sampai sandbox acceptance selesai.
6. Tidak ada secret/token di source code, response, log, atau payload tersimpan.
7. Migrasi selalu additive; jangan edit migrasi yang sudah pernah diterapkan.

## Fase dan checkpoint

### Phase 0 — Reconcile scaffold dan dokumentasi

- [x] Review ADR 0007: DOKU Direct API SNAP dipilih untuk fase pertama.
- [x] Validasi ulang file awal `payments/doku.ts`; scaffold asumtif tidak dipakai.
- [x] Hapus atau rewrite bagian scaffold yang tidak didukung dokumentasi resmi merchant.
- [ ] Pastikan semua URL, header, signature string-to-sign, token flow, dan payload per channel tercatat sumber/versinya.

**Checkpoint 0:** tidak ada endpoint, field, atau channel yang hanya berdasarkan asumsi.

### Phase 1 — Domain contract dan konfigurasi

- [x] E-wallet ditunda; `PaymentMethod` tetap `qris | va | cash` pada fase ini.
- [ ] Rancang field checkout untuk memilih bank VA (`bca`, `bri`, `mandiri`, `bsi`); validasi dengan schema dan allowlist server.
- [ ] Propagasikan nama customer yang benar dari checkout/order ke `ChargeInput`.
- [ ] Tambahkan konfigurasi DOKU ke env schema dengan validasi kondisional saat `PAYMENT_GATEWAY=doku`.
- [x] Tambahkan provider registry/factory untuk mock, Xendit, Midtrans, dan DOKU.
- [ ] Ganti placeholder dengan adapter yang sudah diverifikasi; jangan aktifkan provider sebelum acceptance.
- [ ] Tambahkan migrasi DB baru jika enum/kolom domain memang perlu berubah.
- [ ] Pastikan retry payment mempertahankan atau meminta channel baru secara eksplisit.

**Checkpoint 1:** typecheck kontrak, schema, DB migration, dan pemilihan gateway lulus; mock tetap berfungsi.

### Phase 2 — DOKU client dan charge channel

- [ ] Implementasikan token provider sesuai produk DOKU yang digunakan merchant.
- [ ] Implementasikan signature request sesuai SNAP/produk channel yang dikonfirmasi.
- [ ] Implementasikan VA dengan channel bank allowlist.
- [ ] Implementasikan QRIS.
- [x] ShopeePay dan DANA dikeluarkan dari scope fase pertama.
- [ ] Normalisasikan response ke `ChargeResult`; redirect/deeplink harus mendapat field DTO yang tepat.
- [ ] Tambahkan timeout, error mapping, request correlation, dan sanitasi log.
- [ ] Pastikan retry/timeout tidak membuat tagihan ganda atau orphan payment.

**Checkpoint 2:** unit test fixture tiap channel lulus; response provider yang tidak lengkap ditolak dengan aman.

### Phase 3 — Webhook dan lifecycle

- [ ] Tentukan route dan kontrak header webhook DOKU berdasarkan konfigurasi merchant.
- [ ] Perluas interface webhook secara backward-compatible atau tambahkan route DOKU khusus.
- [ ] Verifikasi signature menggunakan raw body dan header asli.
- [ ] Normalisasikan event DOKU ke `WebhookPaymentInput` tanpa mengubah domain lifecycle.
- [ ] Integrasikan dedupe event, amount matching, payment reference matching, audit, dan state transition existing.
- [ ] Tolak signature invalid, amount mismatch, unknown status, dan reference tidak dikenal.
- [ ] Tambahkan strategi rekonsiliasi untuk callback hilang/terlambat jika inquiry API tersedia.

**Checkpoint 3:** webhook mock existing tidak regresi; fixture DOKU valid/invalid dan event duplikat lulus.

### Phase 4 — Sandbox integration

- [ ] Konfigurasikan credential sandbox melalui secret environment lokal/staging, bukan commit.
- [ ] Uji VA untuk setiap bank yang dikonfirmasi aktif.
- [ ] Uji QRIS create, scan, settlement, expired, dan callback.
- [ ] Uji setiap e-wallet yang dikonfirmasi aktif: redirect/deeplink, cancel, success, expired, callback.
- [ ] Uji callback duplikat, callback terlambat, nominal mismatch, dan invalid signature.
- [ ] Verifikasi status order, payment record, audit, dan notifikasi setelah settlement.
- [ ] Simpan bukti QA yang tidak mengandung credential atau data pelanggan sensitif.

**Checkpoint 4:** semua channel yang masuk scope punya bukti sandbox end-to-end dari create sampai status final.

### Phase 5 — Release readiness dan rollback drill

- [ ] Update `docs/api.md`, `docs/architecture.md`, dan env example sesuai implementasi final.
- [ ] Pastikan dokumentasi channel hanya menyebut channel merchant yang benar-benar aktif.
- [ ] Jalankan `pnpm lint`, `pnpm typecheck`, `pnpm test`, dan build aplikasi terdampak.
- [ ] Uji konfigurasi `PAYMENT_GATEWAY=mock` setelah integrasi DOKU terpasang.
- [ ] Lakukan rollback drill: nonaktifkan DOKU untuk charge baru, rekonsiliasi transaksi pending, dan pastikan data historis tetap terbaca.
- [ ] Review keamanan secret, signature, log, timeout, idempotency, dan error handling.
- [ ] Baru setelah itu ubah ADR 0007 menjadi Diterima dan siapkan PR review.

**Checkpoint 5:** seluruh test otomatis, sandbox, dan rollback drill lulus; default tetap mock sampai keputusan release terpisah.

## Scope channel yang disepakati

| Metode | Channel | Fase |
|---|---|---|
| QRIS | Dynamic QRIS | Fase 1 |
| VA | BCA | Fase 1 |
| VA | BRI | Fase 1 |
| VA | Mandiri | Fase 1 |
| VA | BSI | Fase 1 |
| E-wallet | ShopeePay, DANA | Ditunda |

VA menggunakan DOKU Generated Payment Code (DGPC), bukan Merchant Generated Payment Code/Direct Inquiry. Untuk QRIS, DOKU meminta merchant ID, terminal ID, postal code, dan fee type. Credential dan identifier tersebut harus disediakan melalui environment/secret store; tidak ada nilai contoh dokumentasi yang boleh dipakai sebagai konfigurasi merchant.

## Risiko dan mitigasi

| Risiko | Dampak | Mitigasi |
|---|---|---|
| Dokumentasi SNAP/legacy tercampur | Charge atau signature gagal; callback tidak terverifikasi | Tetapkan produk dan versi API per channel sebelum implementasi |
| Channel bank/wallet tidak aktif di merchant | Checkout menawarkan metode yang tidak bisa dibayar | Allowlist konfigurasi dari channel yang dikonfirmasi |
| Domain method tidak merepresentasikan e-wallet | Kontrak API/DB/UI tidak konsisten | Putuskan model domain sebelum menulis migration |
| Callback hilang/terlambat | Order tertahan pending atau status tidak sinkron | Dedupe + inquiry/reconciliation jika didukung |
| Timeout setelah DOKU menerima charge | Retry dapat membuat invoice ganda | Idempotency provider/reference stabil dan proses rekonsiliasi |
| Rollback saat transaksi pending | Status internal tidak sinkron dengan DOKU | Hentikan charge baru, rekonsiliasi transaksi aktif, jangan hapus histori |

## Rollback strategy

- **Rollback konfigurasi (pilihan pertama):** kembalikan `PAYMENT_GATEWAY=mock`; tidak perlu revert schema atau menghapus kode.
- **Rollback kode:** revert commit DOKU setelah charge baru dihentikan dan transaksi pending direkonsiliasi.
- **Rollback schema:** hanya dengan migrasi kompensasi setelah data baru tidak lagi digunakan. Jangan drop enum/kolom yang masih direferensikan payment historis.
- **Rollback webhook:** jangan mematikan callback sebelum memastikan transaksi pending DOKU sudah selesai atau memiliki prosedur inquiry/manual reconciliation.
- **Data:** jangan menghapus payment rows atau webhook events DOKU sebagai bagian rollback.

## Catatan status

Belum ada klaim bahwa implementasi DOKU sudah lolos lint/typecheck/test atau sandbox. Status checklist harus diubah hanya setelah verifikasi benar-benar dijalankan.
