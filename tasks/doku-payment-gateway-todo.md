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
- [x] Terima Merchant BIN SNAP DGPC dari merchant dan derivasi Partner Service ID + Prefix Customer No per bank (BSI exception: `202020` → Partner Service ID `2020`, prefix `20`).
- [x] Implementasikan request builder/response normalization VA DGPC per bank; aktivasi tetap menunggu webhook.

## Task 2 — Automated testing (terpisah dari Mock Gateway)

- [x] Unit tests signature/config/token tanpa network, database, credential nyata, atau MockPaymentGateway.
- [x] Unit tests injectable HTTP transport menggunakan fetch fixture.
- [x] Adapter integration test QRIS dengan injectable HTTP transport dan deterministic fixtures.
- [x] Unit contract tests VA DGPC empat bank, BIN padding, channel mapping, serta response normalization.
- [x] Signature tests memakai fixed HMAC-SHA512 vector dan RSA-SHA256 key pair verification.
- [ ] Application lifecycle tests tetap memakai Mock Gateway sebagai acceptance metric fitur aplikasi.
- [ ] Sandbox suite opt-in dan terpisah dari default test command.

## Task 3 — DOKU client dan charge creation

- [x] Implementasikan B2B token acquisition, RSA-SHA256 signature, expiry-aware cache, dan concurrent request deduplication.
- [x] Implementasikan SNAP transaction HMAC-SHA512 signature primitive dengan fixed test vector.
- [x] Integrasikan endpoint-specific headers dan transaction signing ke request builder untuk QRIS SNAP.
- [x] Implementasikan VA DGPC per bank dengan shared SNAP signing/transport; capability tetap disabled sampai webhook siap.
- [x] Tambahkan credential DOKU ke env file staging/production yang sudah ada tanpa membuat file credential terpisah.
- [x] Tambahkan timeout transport (15 detik default, configurable untuk test), correlation ID via `X-EXTERNAL-ID`, dan error mapping dengan metadata provider yang disanitasi.
- [ ] Verifikasi dukungan idempotency/inquiry DOKU untuk menangani timeout dengan outcome tidak diketahui; jangan retry create-charge secara otomatis sebelum kontraknya jelas.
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
