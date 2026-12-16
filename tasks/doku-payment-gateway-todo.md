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
- [x] Application lifecycle tests tetap memakai Mock Gateway sebagai acceptance metric fitur aplikasi (`checkout-webhook.test.ts`, `payment-lifecycle.test.ts`).
- [x] Sandbox suite opt-in dan terpisah dari default test command (`pnpm --filter @catering/core test:sandbox`).
- [x] Acceptance test menggunakan minimum nominal IDR 10.000 melalui konstanta `SANDBOX_MINIMUM_PAYMENT_AMOUNT` agar transaksi dapat disimulasikan dari dashboard DOKU.

## Task 3 — DOKU client dan charge creation

- [x] Implementasikan B2B token acquisition, RSA-SHA256 signature, expiry-aware cache, dan concurrent request deduplication.
- [x] Implementasikan SNAP transaction HMAC-SHA512 signature primitive dengan fixed test vector.
- [x] Integrasikan endpoint-specific headers dan transaction signing ke request builder untuk QRIS SNAP.
- [x] Implementasikan VA DGPC per bank dengan shared SNAP signing/transport; capability tetap disabled sampai webhook siap.
- [x] Tambahkan credential DOKU ke env file staging/production yang sudah ada tanpa membuat file credential terpisah.
- [x] Tambahkan timeout transport (15 detik default, configurable untuk test), correlation ID via `X-EXTERNAL-ID`, dan error mapping dengan metadata provider yang disanitasi.
- [ ] Selesaikan recovery outcome tidak diketahui untuk VA dan timeout QRIS yang query-nya `not_found`. QRIS Query + admin reconciliation sudah tersedia; hasil `not_found` tetap dikarantina dan tidak boleh memicu retry otomatis. VA inquiry dan idempotency provider belum terverifikasi.

Catatan verifikasi kontrak:
- QRIS Query tersedia dan adapter inquiry sudah diimplementasikan di `DokuPaymentGateway.inquireCharge()` untuk QRIS yang sudah memiliki provider reference. Query membutuhkan `originalReferenceNo`; bila create timeout sebelum reference diterima, status tetap unresolved dan tidak boleh auto-retry.
- VA Check Status SNAP terdokumentasi di `POST /orders/v1.0/transfer-va/status`. Request memakai `partnerServiceId`, `customerNo`, dan `virtualAccountNo`; `inquiryRequestId` conditional dan `paymentRequestId` wajib bila pembayaran sudah terjadi. Jika `inquiryRequestId` tidak dikirim, dokumentasi menyebut response dapat mengembalikan daftar transaksi berdasarkan `virtualAccountNo`.
- Response VA memang memiliki `virtualAccountData` dan `paymentFlagReason`; contoh BRI/Mandiri yang dipublikasikan memperlihatkan `Pending`. Namun dokumentasi VA tidak memberikan mapping status terminal yang cukup jelas untuk membedakan settled/pending secara konsisten. Kode `latestTransactionStatus` 00–07 pada halaman yang sama berada di bagian Direct Debit, jadi tidak boleh dipakai untuk VA.
- Dokumentasi juga mengingatkan Check Status dilakukan setelah 60 detik dari penyelesaian pembayaran. Response sandbox BCA v1.1 sudah terverifikasi: `responseCode: 2002600`, `paymentFlagReason.english: Success`, `paymentRequestId`, dan `trxDateTime` hadir saat lunas; status `Pending`/`Expired` tidak mengubah state. Normalizer dan auto-reconciliation VA sudah diaktifkan untuk seluruh bank yang BIN-nya dikonfigurasi, dengan validasi nomor VA, nominal, dan `trxId`.
- Belum ada jaminan idempotency provider yang terverifikasi. Tetap non-idempotent dan jangan retry create otomatis.
- [x] Simpan hanya provider response yang sudah disanitasi; adapter hanya memetakan field yang diperlukan dan tidak menyimpan raw response.

## Task 4 — Webhook

- [x] Verifikasi signature notification SNAP DGPC VA v1.1 memakai body JSON yang di-minify sesuai kontrak DOKU, header asli, access token, method, dan request path aktual.
- [x] Normalisasi callback VA (event ID dari `X-EXTERNAL-ID`, gateway reference dari `virtualAccountNo`, amount dari `paidAmount`) ke kontrak domain; gunakan pipeline dedupe, amount matching, audit, dan state transition yang sudah ada.
- [x] Uji signature invalid, duplicate, unknown status/reference, dan callback terlambat melalui adapter unit tests serta application lifecycle tests dengan Mock Gateway.
- [x] Implementasikan QRIS Query bertanda tangan dan admin-triggered reconciliation melalui `POST /admin/payments/:id/reconcile`; hasil settled/failed masuk ke pipeline lifecycle yang sama dengan webhook.
- [x] Konfirmasi callback QRIS untuk provisioning merchant ini atau tambahkan reconciliation terjadwal. Jangan aktifkan capability DOKU secara global sebelum seluruh channel memiliki lifecycle terverifikasi.

Catatan implementasi VA:
- Endpoint merchant mengikuti URL yang dikonfigurasi di DOKU Dashboard. Signature memakai exact request path yang diterima API, bukan path endpoint API DOKU.
- Callback VA SNAP DGPC v1.1 membawa pembayaran sukses sebagai event pembayaran; belum ada status field pada payload callback ini. Status dinormalisasi menjadi `settled` hanya untuk callback pembayaran valid. Schema BCA v1.1 mewajibkan `paidAmount`, bukan `totalAmount`.
- API membalas SNAP response `2002500 / Success` beserta `virtualAccountData` yang diwajibkan schema acknowledgement.
- Notification URL Talago yang ter-mount adalah `/api/v1/webhooks/payment`; signature dihitung terhadap request path ini. Test fixture lama memakai path yang keliru dan sudah diperbaiki.
- Rerun lint/typecheck/test setelah koreksi payload dan acknowledgement masih pending; belum ada klaim test lulus untuk commit terbaru.

## Task 5 — Sandbox QA

- [x] Rerun opt-in sandbox suite setelah minimum amount IDR 10.000 dan koreksi regex (`fb0d23be24`): 4 VA tests passed (BCA/BRI/Mandiri/BSI), 1 QRIS test skipped, 0 failed. Keempat VA create terdeteksi di dashboard DOKU Sandbox.
- [ ] Aktifkan/konfigurasikan QRIS sandbox lalu rerun QRIS create + inquiry; saat rerun terakhir test QRIS masih skipped.
- [x] Jalankan payment simulation melalui DOKU Sandbox Simulator (`https://sandbox.doku.com/gtw-config-v2/simulator`); developer mengonfirmasi simulasi berhasil.
- [ ] Verifikasi webhook delivery ke endpoint Talago dan pastikan payment/order state berubah sesuai callback. Catat request headers, HTTP response, dan state DB/log sebagai bukti.
- [ ] Uji expiry, callback duplicate/late, amount mismatch, invalid signature, dan provider timeout.
- [x] Settlement page sandbox tetap kosong setelah simulator payment. DOKU menyatakan akun trial/sandbox tidak menyelesaikan settlement/disbursement; Settlement Report hanya mencakup transaksi yang dananya sudah settled. Jadi settlement dashboard bukan acceptance criterion untuk sandbox.
- [ ] Uji unknown create outcome end-to-end: outbox quarantine, block retry/metode baru, admin QRIS inquiry, settlement atau hasil not_found.

Catatan verifikasi terakhir (16 Desember 2026): `DOKU_CLIENT_ID`, secret, private key, dan base URL tidak otomatis tersedia pada proses Node saat test mode berjalan. Load `deploy/env/.env.staging` ke shell sebelum menjalankan sandbox suite. Error `4017300 Unknown Client` yang sempat muncul berasal dari environment kosong, bukan nominal transaksi. Regex VA terakhir sudah dikoreksi ke `/^\d+$/` pada commit `fb0d23be24`; rerun terbaru telah dikonfirmasi: 4 VA passed, 1 QRIS skipped, 0 failed; semua VA create terlihat di dashboard DOKU Sandbox.

## Task 6 — Release readiness

- [x] Jalankan lint, typecheck, tests, build (rollback drill manual: switch `PAYMENT_GATEWAY=mock`).
- [ ] Pertahankan `PAYMENT_GATEWAY=mock` sebagai default sampai aktivasi produksi disetujui.


Catatan recovery:
- Timeout/network error, HTTP 5xx/409, atau response sukses yang tidak dapat dinormalisasi ditandai `outcomeUnknown`; outbox masuk status `unknown` dan payment tetap pending.
- Dispatch berikutnya tidak akan mengirim create ulang. Attempt juga tidak dapat ditutup/diganti metode sampai admin melakukan reconciliation.
- Admin endpoint hanya untuk role admin. QRIS status settled/failed diteruskan ke pipeline lifecycle webhook yang sama; pending/refunded tidak mengubah order; not_found tetap dikarantina.
- Untuk unknown QRIS, inquiry memakai partner reference yang sudah diketahui sebagai kandidat provider reference. Jika DOKU tidak mengembalikan transaksi dengan reference tersebut, dibutuhkan pemeriksaan manual DOKU; tidak ada retry otomatis.
- VA unknown outcome tetap dikarantina. Endpoint Check Status SNAP sudah diketahui, tetapi belum boleh mengubah state payment sampai response sukses/pending dan perilaku lookup untuk empat bank merchant tervalidasi dari sandbox.
