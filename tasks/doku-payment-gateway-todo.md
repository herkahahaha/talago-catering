# Todo: DOKU Payment Gateway

Plan: [`tasks/doku-payment-gateway-plan.md`](doku-payment-gateway-plan.md)  
ADR: [`docs/adr/0007-doku-payment-gateway.md`](../docs/adr/0007-doku-payment-gateway.md)  
Branch: `feat/doku-payment-gateway`

## Task 1 — Domain contract, channel selection, dan environment

- [x] Scope QRIS + VA BCA, BRI, Mandiri, BSI; ShopeePay/DANA ditunda.
- [x] Tambahkan DOKU environment variables opsional saat gateway bukan DOKU.
- [x] Tambahkan typed config dan validasi kondisional saat DOKU dipilih.
- [x] Tambahkan contoh konfigurasi sandbox dan production tanpa secret.
- [x] Tambahkan input pemilihan bank VA dan validasi allowlist pada checkout; simpan channel ke outbox.
- [x] Pastikan customer name diteruskan ke `ChargeInput`.
- [ ] Implementasikan adapter DOKU setelah seluruh request/response contract diverifikasi.
- [ ] Dapatkan Partner Service ID / BIN DGPC per bank dari DOKU (BCA, BRI, Mandiri, BSI); `merchant_prefix` bukan penggantinya.

## Task 2 — Automated testing (terpisah dari Mock Gateway)

- [x] Unit tests signature/config/token tanpa network, database, credential nyata, atau MockPaymentGateway.
- [x] Unit tests injectable HTTP transport menggunakan fetch fixture.
- [x] Adapter integration test QRIS dengan injectable HTTP transport dan deterministic fixtures. VA adapter tests menyusul setelah request contract/BIN bank dikonfirmasi.
- [ ] Signature tests memakai fixed cryptographic vectors/key pair.
- [ ] Application lifecycle tests tetap memakai Mock Gateway sebagai acceptance metric fitur aplikasi.
- [ ] Sandbox suite opt-in dan terpisah dari default test command.

## Task 3 — DOKU client dan charge creation

- [x] Implementasikan B2B token acquisition, RSA-SHA256 signature, expiry-aware cache, dan concurrent request deduplication.
- [x] Implementasikan SNAP transaction HMAC-SHA512 signature primitive dengan fixed test vector.
- [x] Integrasikan endpoint-specific headers dan transaction signing ke request builder untuk QRIS SNAP.
- [ ] Implementasikan VA DGPC per bank. Dynamic QRIS adapter sudah diimplementasikan; sandbox belum diverifikasi.
- [x] Tambahkan credential DOKU ke env file staging/production yang sudah ada tanpa membuat file credential terpisah.
- [ ] Tambahkan timeout, correlation ID, error mapping, sanitasi log, dan idempotency.
- [ ] Simpan hanya provider response yang sudah disanitasi.

## Task 4 — Webhook

- [ ] Verifikasi notification signature menggunakan raw body/header asli.
- [ ] Normalisasi event dan integrasikan dedupe, amount matching, audit, dan state transition.
- [ ] Uji signature invalid, duplicate, unknown status, unknown reference, dan callback terlambat.

## Task 5 — Sandbox QA

- [ ] Uji QRIS dan VA BCA/BRI/Mandiri/BSI dari create sampai settlement/callback.
- [ ] Uji expiry, callback duplicate/late, amount mismatch, dan provider timeout.

## Task 6 — Release readiness

- [ ] Jalankan lint, typecheck, tests, build, dan rollback drill.
- [ ] Pertahankan `PAYMENT_GATEWAY=mock` sebagai default sampai aktivasi produksi disetujui.
