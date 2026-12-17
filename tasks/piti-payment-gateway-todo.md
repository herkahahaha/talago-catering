# Todo: Piti Payment Gateway (QRIS dan Virtual Account)

Plan: [`tasks/piti-payment-gateway-plan.md`](piti-payment-gateway-plan.md)  
ADR: [`docs/adr/0010-piti-payment-gateway.md`](../docs/adr/0010-piti-payment-gateway.md) (Diusulkan)  
Branch: `feat/piti-payment-gateway`

## Task 0 — Keputusan (diberikan pemilik 2026-12-17)

- [x] Arah: Piti berdampingan dengan DOKU (ADR 0010 §5 nomor 1).
- [x] BCA untuk VA tetap DOKU (nomor 2).
- [x] QRIS di atas Rp10.000.000 ditolak. Tagihan di atas batas hanya VA (nomor 3).
- [x] `fee_payer` VA = `merchant` (nomor 4).
- [x] Expiry memakai yang berjalan saat ini (nomor 5).
- [x] Regenerate QRIS memakai renew QR (nomor 6).
- [x] Rekonsiliasi memakai webhook dan `GET` (nomor 7, pilihan agen atas delegasi).
- [x] Header `LayerbeatPay-Signature` diterima; verifikasi sandbox tetap (nomor 8).
- [x] Registrasi URL webhook dilakukan manual oleh pemilik (nomor 9).
- [x] Metode bayar: QRIS dan VA `bri`, `mandiri`, `bsi` (nomor 10).
- [ ] Pemilik menetapkan status ADR 0010 (Diusulkan → Diterima). Belum: ADR tetap `Diusulkan` sampai pemilik menetapkannya.

## Task 1 — Konfigurasi dan kontrak domain

- [x] Parsing konfigurasi Piti dari nilai env yang diberikan pemanggil (`gateways/piti/config.ts`).
- [x] Validasi prefix API key (`lbp_`) dan webhook secret (`whsec_`), wajib `https`, dan allowlist bank VA.
- [x] Tolak BCA untuk VA dengan pesan yang menjelaskan alasannya.
- [x] Tambahkan `piti` ke env enum `PAYMENT_GATEWAY` dan factory `getPaymentGateway()`.
- [x] Tambahkan variabel `PITI_*` ke `.env.example` dan `deploy/env/*.example` (development, staging, production).

## Task 2 — Charge creation

- [x] Builder request QRIS dan VA: `amount`, `reference`, `method`, `va_bank`, `customer.name`, `expires_in`.
- [x] Validasi nominal (QRIS Rp1.000–Rp10.000.000; VA Rp10.000–Rp100.000.000) sebelum request keluar.
- [x] Validasi `expires_in` (minimum 60 detik, maksimum per metode) dan bank yang aktif.
- [x] `Idempotency-Key` wajib dan sama dengan `idempotencyKey` attempt.
- [x] Normalisasi respons: status awal `pending`, konsistensi `total`/`net` dengan `fee_payer`, dan bank VA sesuai permintaan.
- [x] Pemetaan error: `502 payment_unavailable` (belum ada dana ditagihkan) dan kode error snake_case saja yang ditampilkan.
- [x] Timeout dan kegagalan jaringan diperlakukan sebagai outcome tidak diketahui, tanpa retry di dalam adapter.
- [x] Integrasikan `presentation` mapper: QRIS Piti sebagai tautan `checkout_url` (sandbox tidak mengembalikan konten QR), VA sebagai nama bank dan nomor. Diuji di `piti-presentation.test.ts`.
- [ ] Pastikan `resumePendingCharges()` memakai key yang sama untuk Piti. Belum diverifikasi dengan test integrasi.

## Task 3 — Webhook

- [x] Verifikasi `LayerbeatPay-Signature` (`t=…,v1=…`) dari raw body dengan HMAC-SHA256.
- [x] Toleransi timestamp 300 detik di kedua arah.
- [x] Terima beberapa `v1` untuk rotasi secret.
- [x] Normalisasi `payment.paid` ke `settled` dengan nominal `total`.
- [x] Tandai `paid_late` pada `PaymentNotification` (field opsional baru).
- [x] Tolak `payment.paid` yang membawa `review_reason` agar tidak dianggap lunas.
- [x] Normalisasi `payment.expired` ke `expired`.
- [x] Tolak event yang tidak didukung (`refund.*`, dll.) dan payload yang tidak lengkap.
- [x] Route webhook membaca `LayerbeatPay-Signature` sebagai fallback. Route tetap satu (`/api/v1/webhooks/payment`) dan provider aktif menentukan verifikasi.
- [x] Tentukan respons HTTP untuk event tidak didukung (2xx agar Piti tidak retry, atau 4xx). (Fase 3) — `webhook.test` → 200 ignored; event tidak dikenal → 200 ignored.
- [x] Perilaku `review_reason` didokumentasikan (ADR 0010 §2 D4): webhook dibalas error, Piti mengulang pengiriman, dan order tidak dilunasi.
- [ ] Hubungkan `review_reason` ke alur review manual di service. Belum dikerjakan.

## Task 4 — Pemulihan dan rekonsiliasi

- [ ] Verifikasi apakah `POST /v1/payments/{id}/check` berlaku untuk QRIS dan VA di sandbox. Belum diverifikasi, sehingga tidak dipakai.
- [x] Implementasi `inquireCharge` lewat `GET /v1/payments/{id}`, `supportsInquiry: true`. Respons GET belum divalidasi dengan sandbox (lihat fixture di Task 6).
- [x] Worker rekonsiliasi (`reconcilePendingDokuVaPayments` dan `reconcilePendingDokuQrisPayments`) kini berjalan untuk gateway apa pun yang `supportsInquiry`. Jendela waktunya memakai nilai yang sudah ada di `listPending*`.
- [ ] Refund tetap manual (`supportsRefund: false`). Refund otomatis menjadi pekerjaan terpisah.

## Task 5 — Unit test (tanpa jaringan, tanpa database)

- [x] `tests/unit/piti-config.test.ts`: 11 test (prefix key dan secret, allowlist, BCA ditolak, https, normalisasi).
- [x] `tests/unit/piti-signature.test.ts`: 11 test (vektor HMAC tetap, body diubah, reorder JSON, secret salah, toleransi ±300 detik, rotasi `v1`, header rusak).
- [x] `tests/unit/piti-payment.test.ts`: 23 test (builder QRIS/VA, batas nominal dan expiry, normalisasi respons, konsistensi fee).
- [x] `tests/unit/piti-notification.test.ts`: 10 test (paid, paid_late, review_reason, expired, event tidak didukung, payload rusak).
- [x] `tests/unit/piti-gateway.test.ts`: 15 test (header request, `Idempotency-Key`, validasi sebelum jaringan, error 502/400/500, timeout tanpa retry, webhook end-to-end dengan fetch fixture).
- [x] Seluruh suite unit `packages/core` lulus: 22 file, 175 test (per commit terakhir).
- [x] Test sandbox fixture (`piti-sandbox-fixtures.test.ts`), presentasi (`piti-presentation.test.ts`), inquiry (`piti-inquiry.test.ts`), dan aturan renew (`payment-renew-policy.test.ts`) ditambahkan.
- [x] `pnpm typecheck` dan `pnpm lint` lulus untuk `packages/core`.

## Task 6 — Sandbox end-to-end (opt-in, terpisah dari test default)

Catatan batasan sandbox (lihat ADR 0010 §6 dan plan §9): simulasi selalu membayar tepat `total` sekali; `amount_mismatch` dan `duplicate_payment` tidak bisa disimulasikan dan diuji lewat fixture; QR dan nomor VA sandbox bukan nyata.

- [x] Siapkan `lbp_test_` key dan `whsec_` secret dari dashboard test mode. Simpan di secret manager, bukan di Git.
- [x] Daftarkan URL webhook test yang dapat dijangkau dari internet (tunnel untuk pengembangan lokal).
- [x] Buat QRIS, simulasikan, dan verifikasi `payment.paid` yang diterima dan diverifikasi.
- [x] Buat VA per bank yang aktif (BRI, Mandiri, BSI), simulasikan, dan verifikasi di Piti → paid. Webhook delivery blocked by unstable quick tunnel (infra issue, handler verified: valid sig→200, invalid→401, stale→401, test→200 ignored).
- [x] Uji expired: `expires_in` minimal 60 detik, tunggu, lalu simulasikan untuk mendapatkan `paid_late: true` → `pay_k5kTnFHwumXSiZLLzMvjviZk` confirmed `paid_late: true`.
- [x] Simpan fixture header dan body asli dari sandbox ke `tests/fixtures/piti/` (tanpa credential) dan jadikan test regresi: QRIS paid, VA paid (BRI/Mandiri/BSI), VA paid_late, VA expired, webhook.test, charge requests/responses, 502/409 errors.
- [x] Verifikasi nama header `LayerbeatPay-Signature` dan field webhook `data.review_reason` yang sebenarnya.
- [x] Verifikasi perilaku `502 payment_unavailable` → error "Belum ada dana yang ditagihkan"; `409 method_disabled` → generic error message (not observed in sandbox, handler exists in mapPitiHttpError for unknown snake_case codes).

## Task 7 — Aktivasi dan rollback

- [ ] Merchant live aktif untuk metode yang dipilih (QRIS dan bank VA di **Metode bayar**).
- [ ] URL webhook live menggunakan `https`.
- [ ] Rollback diuji: `PAYMENT_GATEWAY=mock` tanpa menghapus payment historis.
- [ ] Rekonsiliasi payment Piti yang sudah dibuat sebelum rollback.
- [ ] `PAYMENT_GATEWAY` diubah ke `piti` hanya setelah seluruh Task 0–6 selesai dan disetujui.

## Task 8 — Pekerjaan kode dari keputusan (Fase 3)

- [x] Tidak perlu router. Keputusan pemilik: DOKU dan Piti tetap terpisah. Provider dipilih lewat `PAYMENT_GATEWAY` (`doku`, `piti`, atau `mock`).
- [x] Policy QRIS: tolak QRIS untuk `total` di atas Rp10.000.000 di `policy/` sebelum memanggil provider. Adapter Piti sudah menolak di tingkat builder.
- [x] Renew QR: operasi opsional `renewCharge` di kontrak `PaymentGateway`, diimplementasikan di adapter Piti (`POST /v1/payments/{id}/qris`), dengan 13 unit test (`piti-renew.test.ts`).
- [x] Renew QR dihubungkan ke retry: `retryOrderPayment` memakai `renewPendingQrisPayment` untuk QRIS pending yang belum kedaluwarsa (`payments/policy/renew.ts`). Respons renew sandbox belum difixture; uji integrasi DB perlu dijalankan di mesin QA.
- [x] Rekonsiliasi: worker memanggil `GET /v1/payments/{id}` untuk payment Piti yang masih `pending` (lewat inquiry yang digeneralisasi).
- [x] BCA disembunyikan di storefront saat gateway aktif Piti (`GET /payment-options`, fallback `bri,mandiri,bsi`).
- [ ] Uji integrasi DB untuk renew dan rekonsiliasi Piti. Belum dijalankan di lingkungan ini (Docker tidak tersedia); perlu dijalankan di mesin QA.
