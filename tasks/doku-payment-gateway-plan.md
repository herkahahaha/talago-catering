# Implementation Plan: DOKU Payment Gateway

Status: **Implementation substantially complete — sandbox lifecycle validation and release readiness pending**  
Branch: `feat/doku-payment-gateway`  
Target: menambahkan DOKU di belakang payment gateway abstraction yang sudah ada.

Dokumen ini tidak menggantikan `tasks/plan.md` atau `tasks/todo.md` (Quotation → PO). Ini adalah workstream terpisah.

## Baseline yang sudah ditemukan

- Kontrak `PaymentGateway` dan capability-based policy sudah ada.
- Registry `getPaymentGateway()` memilih adapter berdasarkan `PAYMENT_GATEWAY`.
- Domain `PaymentMethod` saat ini `qris | va | cash`.
- DOKU Direct API SNAP scope: dynamic QRIS + VA BCA, BRI, Mandiri, BSI.
- ShopeePay dan DANA ditunda.

## Prinsip implementasi

1. Provider adapter tidak mengakses DB dan tidak mengubah state order.
2. Domain/regulatory policy berada di `policy/`; adapter hanya mengekspos technical capabilities.
3. Semua channel dipetakan ke kontrak domain yang eksplisit.
4. Bank channel dikendalikan allowlist server, bukan nilai bebas dari client.
5. Webhook memakai raw body + header provider asli; verifikasi sebelum parsing dan mutasi DB.
6. `mock` tetap default sampai sandbox acceptance selesai.
7. Tidak ada secret/token di source code, response, log, atau payload tersimpan.

## Phase 1 — Domain contract dan konfigurasi

- [x] Scope QRIS + VA BCA/BRI/Mandiri/BSI; e-wallet ditunda.
- [x] Tambahkan DOKU env variables yang opsional saat gateway selain DOKU dipilih.
- [x] Tambahkan konfigurasi typed dan validasi kondisional melalui `getDokuConfig()`.
- [x] Sediakan sandbox/production base URL, token URL override, client ID, client secret, merchant private key, QRIS merchant fields, dan VA bank allowlist dalam env file yang sudah ada.
- [x] Tambahkan input pemilihan bank VA yang provider-neutral dan validasi server-side; bank pilihan dipersist ke outbox untuk retry.
- [x] Pastikan customer name diteruskan ke `ChargeInput` dari data order/customer yang benar, termasuk retry dan admin order.
- [x] Konfirmasi Merchant BIN SNAP DGPC dari merchant: BCA 190089 (Partner Service ID 19008, prefix 9), BRI 139256 (13925, prefix 6), Mandiri 861880 (86188, prefix 0), BSI 202020 (Partner Service ID 2020, prefix 20; special case).
- [x] Implementasikan request builder, response normalization, dan signed transport VA DGPC v1.1; webhook/lifecycle tetap menjadi blocker aktivasi.
- [x] Simpan credential DOKU pada env file staging/production yang sama dengan konfigurasi aplikasi; tidak ada env file DOKU terpisah.

## Konfigurasi credential

| Environment variable | Kegunaan |
|---|---|
| `DOKU_API_BASE_URL` | Base URL sandbox atau production |
| `DOKU_TOKEN_URL` | Override endpoint B2B access-token bila berbeda |
| `DOKU_CLIENT_ID` | Client ID SNAP; digunakan sebagai client key/partner ID sesuai endpoint |
| `DOKU_CLIENT_SECRET` | Active Secret Key untuk HMAC-SHA512 request SNAP |
| `DOKU_MERCHANT_PRIVATE_KEY` | RSA private key merchant untuk signature permintaan B2B access-token |
| `DOKU_QRIS_MERCHANT_ID` | Merchant ID QRIS |
| `DOKU_QRIS_TERMINAL_ID` | Terminal ID QRIS |
| `DOKU_QRIS_POSTAL_CODE` | Postal code untuk request QRIS |
| `DOKU_VA_BANKS` | Allowlist internal bank VA: bca,bri,mandiri,bsi |
| `DOKU_VA_MERCHANT_BINS` | Mapping Merchant BIN SNAP DGPC per bank: BCA/BRI/Mandiri memakai digit terakhir sebagai prefix; BSI `202020` dipetakan khusus ke Partner Service ID `2020` + prefix `20`. |

DOKU API Key dashboard tidak dimasukkan ke config SNAP karena belum ada endpoint pada scope Direct API SNAP yang menggunakannya. DOKU Public Key/notification verification key juga belum dipakai sampai format signature notifikasi merchant diverifikasi. Merchant Public Key adalah pasangan publik dari private key merchant; private key tidak boleh dikirim ke DOKU atau disimpan di Git.

## Testing strategy dan acceptance criteria

- **DOKU unit tests** terpisah dari Mock Gateway: crypto/signature vectors, config validation, token cache/expiry, request serialization, response normalization, notification parsing, dan status mapping. Tanpa network, database, atau credential nyata. Untuk SNAP DGPC, Merchant BIN dipetakan per bank: BCA/BRI/Mandiri memakai digit terakhir sebagai Prefix Customer No, sedangkan BSI `202020` adalah pengecualian dengan Partner Service ID `2020` dan prefix `20`. Partner Service ID di-left-pad dengan spasi hingga 8 karakter. Unit test request/response QRIS dan transport adapter dengan HTTP fixture sudah ditulis dan unit/integration suites telah dilaporkan lulus pada 15 Desember 2026. Credential DOKU tetap mengikuti konvensi env file staging/production yang sudah ada.
- **Adapter integration tests** memakai injectable HTTP transport dan deterministic fixtures untuk request/response, timeout, error mapping, webhook verification, duplicate/invalid callback, amount/reference mismatch, dan reconciliation integration.
- **Application lifecycle tests** tetap memakai Mock Gateway untuk membuktikan checkout, persistence, settlement, failure, expiry, dan idempotency pada domain aplikasi.
- **Provider sandbox tests** opt-in dan terpisah, membutuhkan credential dan koneksi DOKU. Suite tersedia melalui `pnpm --filter @catering/core test:sandbox`; suite ini tidak berjalan pada default unit/integration command.

Mock sukses hanya acceptance metric fitur aplikasi, bukan bukti kompatibilitas DOKU. DOKU unit dan adapter integration tests wajib lulus terpisah. Status lulus unit, adapter integration, dan application lifecycle suites berasal dari konfirmasi developer; rerun sandbox setelah perubahan nominal IDR 10.000 dan koreksi regex terbaru masih pending.

## Phase 2 — DOKU client dan charge creation

- [x] Implementasikan B2B token acquisition (RSA-SHA256, cache expiry, concurrent request deduplication).
- [x] Implementasikan SNAP transaction HMAC-SHA512 signing primitive dan deterministic signature test vector.
- [x] Sediakan injectable HTTP transport dengan timeout dan error sanitization.
- [x] Implementasikan endpoint-specific request signing/headers untuk QRIS SNAP dan VA DGPC v1.1; adapter tests memakai HTTP fixtures.
- [x] Implementasikan VA DGPC per bank; capability tetap nonaktif sampai webhook verification/lifecycle dan sandbox diverifikasi.
- [x] Terapkan timeout transport (15 detik default, injectable), correlation ID (`X-EXTERNAL-ID`), error mapping aman, dan sanitasi error; credential/body mentah tidak dimasukkan ke error aplikasi.
- [ ] Selesaikan recovery outcome tidak diketahui untuk VA dan QRIS yang tidak ditemukan. DOKU create timeout/ambiguous response sekarang dikarantina tanpa retry; QRIS Query + admin reconciliation tersedia untuk memeriksa partner reference. `not_found` tetap memerlukan konfirmasi manual DOKU.

## Phase 3 — Webhook dan lifecycle

- [x] Route webhook menerima header SNAP DOKU dan meneruskan method + exact request path ke adapter.
- [x] Verifikasi notification signature SNAP DGPC VA v1.1 dengan HMAC-SHA512, access token dari Authorization, X-TIMESTAMP, X-PARTNER-ID, X-EXTERNAL-ID, CHANNEL-ID, serta request path URL merchant.
- [x] Normalisasi VA payment notification menjadi event domain-neutral; gunakan pipeline existing untuk dedupe, amount/reference matching, audit, dan state transition.
- [ ] Konfirmasi format notifikasi QRIS atau gunakan QRIS Query melalui proses reconciliation admin/terjadwal. Query adapter tersedia, tetapi belum dihubungkan ke state transition aplikasi.
- [x] Implementasikan QRIS Query adapter bertanda tangan untuk transaksi yang memiliki provider reference, termasuk validasi identitas transaksi, amount, paidTime, dan status SNAP 00–07.
- [x] Implementasikan alur admin reconciliation QRIS yang memetakan status settled/failed ke pipeline lifecycle webhook existing; status pending/refunded tidak mengubah order dan not_found tetap dikarantina.
- [ ] Konfirmasi VA inquiry DGPC v1.1 dan kompatibilitasnya untuk keempat bank merchant sebelum implementasi.

## Phase 4 — Sandbox QA

- [x] Konfigurasikan credential sandbox di environment staging yang aman; test process harus menerima environment tersebut secara eksplisit (mis. `source deploy/env/.env.staging`), karena test mode tidak otomatis memuat `.env`.
- [x] Sandbox acceptance VA BCA/BRI/Mandiri/BSI setelah minimum nominal IDR 10.000: 4/4 passed; seluruh transaksi create terdeteksi di dashboard DOKU Sandbox (hasil rerun terbaru dikonfirmasi developer, 16 Desember 2026).
- [ ] QRIS sandbox create + inquiry: test masih skipped (1 skipped); perlu provisioning/config QRIS dan rerun sebelum dinyatakan verified.
- [x] Jalankan payment simulation dari DOKU Sandbox Simulator (`https://sandbox.doku.com/gtw-config-v2/simulator`); developer mengonfirmasi simulator payment berhasil.
- [ ] Verifikasi webhook delivery ke endpoint Talago dan perubahan payment/order state setelah simulator payment. Ini tetap pending sampai ada bukti request log/response dan state aplikasi.
- [ ] Uji expiry, duplicate/late callback, amount mismatch, invalid signature, dan timeout.
- [x] Klarifikasi settlement sandbox: Settlement page tetap kosong setelah payment simulation. Ini bukan acceptance failure; DOKU menjelaskan sandbox/trial tidak menyelesaikan settlement/disbursement. Settlement report hanya berisi transaksi yang dananya sudah settled, jadi tidak dipakai sebagai kriteria kelulusan sandbox.

Catatan sandbox terakhir (16 Desember 2026): acceptance test memakai minimum amount IDR 10.000 melalui `SANDBOX_MINIMUM_PAYMENT_AMOUNT`. Regex assertion VA harus `/^\d+$/`; koreksi terbaru ada pada commit `fb0d23be24` setelah regresi matcher di commit sebelumnya. Rerun terbaru setelah commit koreksi: 4 VA tests passed, 1 QRIS test skipped, 0 failed; transaksi VA terdeteksi di dashboard DOKU Sandbox. Kegagalan `4017300 Unknown Client` sebelumnya disebabkan environment variable DOKU tidak ter-load ke proses test, bukan perubahan nominal; load `deploy/env/.env.staging` ke shell sebelum menjalankan suite.

## Phase 5 — Release readiness

- [ ] Jalankan lint, typecheck, tests, dan build aplikasi terdampak.
- [ ] Uji rollback ke mock tanpa menghapus payment historis.
- [ ] Ubah ADR ke Diterima hanya setelah sandbox dan keputusan terbuka selesai.


### Catatan webhook VA yang sudah diimplementasikan

- Payload callback DGPC v1.1 membawa `partnerServiceId`, `customerNo`, `virtualAccountNo`, `virtualAccountName`, `trxId`, `paymentRequestId`, dan `paidAmount`. `totalAmount` bukan field wajib pada schema notification BCA v1.1; amount domain diambil dari `paidAmount`.
- `X-EXTERNAL-ID` callback dipakai sebagai event ID idempoten. Gateway reference dicocokkan dengan nomor VA yang disimpan pada payment.
- Merchant notification URL harus dikonfigurasi ke route API yang sebenarnya: `/api/v1/webhooks/payment`. DOKU memasukkan path URL merchant tersebut ke string signature; jangan hardcode path endpoint DOKU.
- ACK VA SNAP v1.1 mengembalikan HTTP 200, `responseCode: "2002500"`, `responseMessage: "Success"`, dan `virtualAccountData` yang meng-echo partnerServiceId, customerNo, virtualAccountNo, virtualAccountName, paymentRequestId, dan paidAmount.
- Unit test signature sebelumnya memakai path fixture yang tidak cocok dengan route Hono ter-mount; fixture diperbaiki. Test payload kini mengikuti schema callback BCA v1.1 tanpa mewajibkan `totalAmount`. Rerun lint/typecheck/test masih pending karena environment kerja ini tidak memiliki clone lokal dan koneksi GitHub langsung gagal.
- Response sukses merchant: `2002500` / `Success`.
- QRIS tetap nonaktif sampai mekanisme callback atau query-based reconciliation disepakati dan diuji pada sandbox.


### Inquiry/reconciliation contract findings

- QRIS SNAP exposes Query QRIS at `POST /snap-adapter/b2b/v1.0/qr/qr-mpm-query`. Its documented request requires `originalReferenceNo`, `originalPartnerReferenceNo`, `serviceCode: "47"`, and `merchantId`; response status is returned through `latestTransactionStatus`. This can reconcile a charge after a successful create response, but does not by itself recover a create timeout if DOKU's `referenceNo` was never received.
- DOKU's SNAP VA Check Status API documents `POST /orders/v1.0/transfer-va/status`. The request uses `partnerServiceId`, `customerNo`, and `virtualAccountNo`; `inquiryRequestId` is conditional, `paymentRequestId` is mandatory when payment has happened, and omitting `inquiryRequestId` may return transactions associated with the VA number. The BCA DGPC v1.1 guide points merchants to this API when notifications are missed.
- The published VA response schema includes `virtualAccountData.paymentFlagReason`; BRI/Mandiri examples show `Pending`, but the docs do not establish a reliable terminal paid/pending mapping for our four provisioned banks. Do not reuse `latestTransactionStatus` 00–07 from the Direct Debit section as a VA status map. DOKU also recommends checking status after 60 seconds from payment completion. Sandbox response fixtures for BCA/BRI/Mandiri/BSI are required before implementing a state-changing VA inquiry.
- No provider idempotency guarantee has been confirmed for the current QRIS/VA create endpoints. Keep `supportsIdempotency: false`; never retry an ambiguous create automatically. Inquiry support and an explicit manual-reconciliation state remain open.


### QRIS Query adapter

- Endpoint: `POST /snap-adapter/b2b/v1.0/qr/qr-mpm-query`, service code `47`.
- Request menggunakan provider `referenceNo` dan partner reference dari create request; response wajib cocok pada kedua reference dan service code.
- Status SNAP dipetakan: `00` settled, `01/02/03` pending, `04` refunded, `05` canceled, `06` failed, `07` not found.
- Status settled wajib membawa amount IDR yang sama dengan nominal payment dan `paidTime` valid.
- Inquiry QRIS belum memulihkan create timeout ketika provider reference tidak pernah diterima. Status `not_found` tidak boleh ditafsirkan sebagai izin retry otomatis.
- VA inquiry belum diaktifkan karena kompatibilitas endpoint Check Status yang dipublikasikan belum dikonfirmasi terhadap merchant DGPC v1.1.


### Unknown create outcome handling

- Network timeout, transport failure, HTTP 409/5xx, dan malformed successful response ditandai sebagai outcome tidak diketahui pada adapter DOKU.
- Payment tetap pending dan outbox berpindah ke status `unknown`; worker/replay tidak akan mengirim create request kedua.
- Attempt dengan outbox `unknown` tidak boleh ditutup atau diganti metode sampai status provider direkonsiliasi.
- Admin-only endpoint: `POST /admin/payments/:id/reconcile`. Untuk QRIS, query menggunakan provider reference jika sudah ada atau partner reference sebagai kandidat jika create response timeout.
- Hasil QRIS settled/failed melewati state transition, late-payment, duplicate-payment, dan audit pipeline yang sama dengan webhook. Pending/refunded hanya dicatat; not_found tidak membolehkan retry.
- VA unknown outcome tetap memerlukan inquiry resmi yang cocok dengan merchant DGPC v1.1 atau pemeriksaan manual.
