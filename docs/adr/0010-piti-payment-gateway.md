# ADR 0010 — Piti sebagai kandidat payment gateway adapter (QRIS dan Virtual Account)

- **Status:** Diusulkan
- **Tanggal:** 2026-12-17
- **Pemilik keputusan:** Herka
- **Berkaitan dengan:** [ADR 0007](0007-doku-payment-gateway.md) (DOKU sebagai adapter; masih berstatus Diusulkan dan **tidak diubah** oleh ADR ini), [ADR 0008](0008-payment-ui-compatibility.md) (kontrak presentation dan action), [ADR 0009](0009-payment-charge-outbox-dan-webhook-lease.md) (outbox dan single-flight webhook)
- **Ruang lingkup:** Piti API untuk QRIS dan Virtual Account (sandbox dan live). Tidak mencakup e-wallet, kartu kredit, refund otomatis, atau redesign checkout.

> ADR ini adalah **usulan** dan belum menggantikan ADR 0007. Jika disetujui, ADR 0007 harus ditandai digantikan melalui pembaruan status yang dicatat oleh keputusan arsitektur yang berwenang (lihat `docs/agent-instructions.md`). Agen tidak mengubah status ADR ini menjadi diterima.

## 1. Konteks

ADR 0007 merancang DOKU Direct API SNAP untuk QRIS dan VA BCA, BRI, Mandiri, dan BSI. Sebelum DOKU diaktifkan, dokumentasi Piti (`docs.piti.id`) diperiksa sebagai alternatif dengan hasil berikut:

- Satu API untuk QRIS dan VA: `POST /v1/payments` dengan `method: "qris" | "va"`, dan `va_bank` untuk VA. Autentikasi memakai Bearer key. Ini lebih sederhana daripada alur B2B token asimetris dan Merchant BIN DGPC pada DOKU.
- Nilai `method` Piti sama dengan `PaymentMethod` domain (`qris | va | cash`), sehingga enum domain tidak perlu berubah.
- Sandbox memakai host yang sama dengan live (`https://pay.piti.id`) dengan key `lbp_test_...`. Pembayaran uji disimulasikan lewat `POST /v1/payments/{id}/simulate`.
- Webhook ditandatangani dengan header `LayerbeatPay-Signature` berformat `t=<unix>,v1=<hex>`, HMAC-SHA256 atas `${t}.${rawBody}`, dan toleransi timestamp 5 menit. Format ini memenuhi ADR 0007 D4 dan dapat menutup catatan replay di `docs/architecture.md` §6.
- `Idempotency-Key` wajib pada `POST /v1/payments`, sehingga dapat mendukung `supportsIdempotency` dan pemulihan outbox (ADR 0009).

Kendala yang ditemukan:

- **BCA tidak didukung Piti untuk VA.** Daftar `va_bank` Piti: `mandiri, bri, bni, bsi, cimb, permata, maybank, danamon`. Kontrak domain `virtualAccountBankSchema` memuat `bca`.
- Piti tidak mendokumentasikan endpoint cancel tagihan. Endpoint `POST /v1/payments/{id}/qris` hanya memperbarui QR.
- Verifikasi status untuk VA belum jelas. Dokumentasi hanya menyebut `POST /v1/payments/{id}/check` untuk QRIS.
- Batas nominal QRIS Piti adalah Rp10.000.000, sedangkan order dapat mencapai 200 porsi (default).

## 2. Keputusan yang diusulkan

### D1 — Piti adalah adapter `PaymentGateway` yang berdiri sendiri

Piti ditempatkan di `gateways/piti/`, mengikuti struktur `gateways/doku/`, dan berjalan berdampingan dengan DOKU (§5 nomor 1). Adapter tidak mengakses database, tidak mengubah state order, dan tidak menyimpan credential. Kontrak tetap berada di `gateways/types.ts`.

### D2 — Konfigurasi dibaca dari nilai yang diberikan pemanggil

`parsePitiConfig()` menerima nilai env sebagai argumen dan tidak membaca `process.env`. Aturan validasi:

- `PITI_API_KEY` harus berprefix `lbp_`. Mode `test` jika berprefix `lbp_test_`.
- `PITI_WEBHOOK_SECRET` harus berprefix `whsec_`.
- `PITI_API_BASE_URL` default `https://pay.piti.id` dan wajib `https`.
- `PITI_VA_BANKS` dibatasi ke irisan Piti dan kontrak domain: `bri`, `mandiri`, `bsi`. `bca` ditolak dengan pesan yang menjelaskan alasannya. BCA tetap lewat DOKU (§5 nomor 2 dan 10).

### D3 — Pemetaan create charge

- `reference` request = `ChargeInput.idempotencyKey`. Setiap attempt memiliki key sendiri.
- `Idempotency-Key` = `ChargeInput.idempotencyKey`. Retry outbox memakai key yang sama.
- `expires_in` = sisa waktu `expiresAt` dalam detik, dibulatkan ke bawah, dibatasi maksimum per metode (QRIS 3600, VA 7200), dan ditolak bila kurang dari 60 detik.
- Validasi nominal dan bank dilakukan **sebelum** request keluar ke jaringan.
- `ChargeResult.expiresAt` = `expires_at` payment. Untuk QRIS, `qris.expires_at` disimpan di `payload.qrisExpiresAt` sebagai penanda kapan QR perlu diperbarui lewat renew. Keputusan ini sengaja berbeda dari rancangan awal di plan, karena `payment.expiresAt` menurut ADR 0008 adalah batas waktu tagihan, bukan QR.
- Respons create divalidasi konsistensinya: status awal harus `pending`, `total` dan `net` sesuai `fee_payer`, dan bank VA harus sama dengan yang diminta.
- **Bentuk respons sandbox berbeda dari dokumentasi.** Sandbox mengembalikan `va_bank` dan `va_number` sebagai field datar, dan tidak mengembalikan objek `qris` (tidak ada konten QR). Normalizer menerima bentuk datar dan bentuk bersarang dokumentasi. QRIS Piti ditampilkan sebagai tautan ke `checkout_url` (`presentationType: redirect`). Temuan ini ditangkap oleh fixture sandbox (`tests/fixtures/piti/`) dan tidak terlihat dari dokumentasi.

### D4 — Webhook: verifikasi dari raw body, normalisasi ke kontrak domain

- Signature diverifikasi dari raw body dan header `LayerbeatPay-Signature`. Timestamp di luar 300 detik ditolak. Beberapa `v1` diterima untuk rotasi secret.
- `payment.paid` menjadi `settled` dengan nominal **`total`**, yaitu yang dibayar customer.
- `payment.paid` dengan `paid_late: true` menjadi `settled` dengan `paidLate: true`. Field opsional ini ditambahkan ke `PaymentNotification`, dan bersifat backward-compatible. Pipeline `paid_after_expiry` yang sudah ada menangani sisanya.
- `payment.paid` dengan `review_reason` **tidak** dinormalisasi menjadi lunas. Adapter melempar error agar pemanggil menandai review manual (`duplicate_payment`, `amount_mismatch`).
  - Akibatnya, route webhook mengembalikan error untuk event ini, dan Piti mengulang pengiriman sampai beberapa kali. Ini disengaja: pengulangan tidak melunasi order, dan tinjauan dilakukan manual oleh pemilik. Alur tinjauan di service belum dibuat (lihat todo Task 3).
- `webhook.test` dan tipe event lain yang tidak dikenal dinormalisasi menjadi `null` dan dibalas 200 `ignored`, sehingga Piti tidak mengulang pengiriman.
- `payment.expired` menjadi `expired`.
- `refund.succeeded` dan `refund.failed` tidak didukung pada fase ini dan ditolak sebagai event tidak didukung.
- Dedupe menggunakan `id` event, sesuai at-least-once delivery Piti.

### D5 — Capability dan operasi yang belum tersedia

- `supportsIdempotency: true`
- `supportsWebhook: true`
- `supportsRefund: false`. Refund tetap manual sesuai ADR 0007.
- `supportsInquiry: true`. `inquireCharge` memakai `GET /v1/payments/{id}`. Status `paid` dengan `review_reason` ditahan sebagai `pending`. Endpoint `POST /v1/payments/{id}/check` belum dipakai karena belum terverifikasi di sandbox (lihat §5 nomor 7). Struktur respons GET diasumsikan sama dengan respons create dan divalidasi ketat (gagal tertutup).
- `cancelCharge` tidak diimplementasikan. Regenerate VA hanya dapat membuat attempt baru setelah attempt lama kedaluwarsa (ADR 0008 D5). Regenerate QRIS memakai renew QR pada payment yang sama bila payment masih pending dan belum kedaluwarsa, dan gateway mendukung `renewCharge` (§5 nomor 6).

### D6 — Tidak ada aktivasi default

`PAYMENT_GATEWAY` tetap `mock`. Wiring ke env enum, factory, route webhook, dan presentation mapper adalah pekerjaan Fase 3 dan belum termasuk dalam ADR ini. Aktivasi adalah perubahan konfigurasi yang disengaja setelah sandbox lolos.

## 3. Invariants

- Nominal webhook harus sama dengan `total` payment tersimpan sebelum status order berubah.
- Event dengan `review_reason` tidak pernah melunasi order.
- Signature diverifikasi dari raw body sebelum parsing.
- Status Piti yang tidak dikenal tidak dianggap sukses (`payment.paid` hanya diterima bila `status === "paid"`).
- Tidak ada panggilan HTTP di dalam transaksi DB (ADR 0009). Adapter tidak menyimpan state.
- Kode error Piti yang ditampilkan hanya berbentuk `snake_case`; nilai lain disembunyikan.
- Credential tidak masuk ke log, respons API, atau payload tersimpan.

## 4. Alternatif yang ditolak

- **Menerima `va_bank` bebas dari klien.** Allowlist server tetap wajib (ADR 0007 D3).
- **Menambahkan BCA lewat Piti dengan asumsi.** Piti tidak mendukungnya; dokumentasi tidak boleh ditafsirkan melampaui isinya.
- **Memakai `qris.expires_at` sebagai `payment.expiresAt`.** Bertentangan dengan pemisahan payment expiry dan hold expiry pada ADR 0008 D2.
- **Retry create di dalam adapter.** Pemulihan dilakukan oleh outbox ADR 0009 agar tidak ada dua jalur retry.
- **Memetakan `review_reason` menjadi `failed`.** Pembayaran yang sudah diterima tidak boleh ditandai gagal secara otomatis.

## 5. Keputusan pemilik (2026-12-17)

Pemilik keputusan (Herka) menjawab keputusan terbuka sebelumnya. Nomor mengikuti daftar di `tasks/piti-payment-gateway-plan.md` §7. Status ADR ini tetap **Diusulkan** sampai pemilik menetapkannya.

| # | Topik | Keputusan | Dampak pada desain |
| :-- | :-- | :-- | :-- |
| 1 | Arah integrasi | Piti **dipasang berdampingan** dengan DOKU. Provider dapat diganti melalui konfigurasi. ADR 0007 tidak digantikan. | Perlu mekanisme pemilihan provider per channel (lihat §5.1). |
| 2 | BCA untuk VA | Tetap memakai DOKU. Piti tidak dipakai untuk BCA. Pemilik menerima kondisi ini selama fungsi yang berjalan tidak rusak. | Routing VA per bank. |
| 3 | Batas QRIS Rp10.000.000 | Diterima, karena batas ini kebijakan Bank Indonesia. | QRIS tidak ditawarkan untuk tagihan di atas Rp10.000.000; tagihan di atas batas hanya VA. |
| 4 | `fee_payer` VA | `merchant` | Total VA sama dengan `amount`. |
| 5 | Expiry | Memakai expiry yang berjalan saat ini. Tidak diselaraskan dengan hold order. | `ChargeInput.expiresAt` tidak diubah. |
| 6 | Regenerate | QRIS: renew QR (`POST /v1/payments/{id}/qris`) pada payment yang sama. VA: attempt baru setelah attempt lama kedaluwarsa. | Tidak ada attempt baru untuk QRIS; histori tetap tersimpan. |
| 7 | Rekonsiliasi (`check`) | Dipilih tradeoff yang paling efektif: rekonsiliasi lewat webhook dan `GET /v1/payments/{id}`. Endpoint `check` ditambahkan setelah terverifikasi di sandbox. | `supportsInquiry: true` lewat `GET`. `check` belum dipakai. |
| 8 | Header signature | Diterima sebagai `LayerbeatPay-Signature`. Verifikasi nyata tetap dilakukan di sandbox. | Tidak ada perubahan. |
| 9 | Registrasi URL webhook | Dilakukan manual oleh pemilik lewat dashboard. | Tidak ada otomatisasi registrasi. |
| 10 | Metode bayar | VA: bank sama dengan DOKU, kecuali BCA (`bri`, `mandiri`, `bsi`). QRIS: aktif. | Nilai `PITI_VA_BANKS` default: `bri,mandiri,bsi`. |

Catatan: keputusan 7 adalah pilihan agen atas delegasi pemilik ("ambil tradeoff yang paling efektif"). Pemilik dapat mengubahnya.

### 5.1 Konsekuensi untuk implementasi

- **Pemilihan provider:** tidak memakai router per channel. DOKU dan Piti tetap terpisah, dan provider aktif dipilih lewat `PAYMENT_GATEWAY` (`doku`, `piti`, atau `mock`). Mengganti `PAYMENT_GATEWAY` berarti mengganti provider seutuhnya. Ini keputusan pemilik pada 2026-12-18.
- **Policy QRIS:** `policy/` menolak metode QRIS untuk `total` di atas Rp10.000.000 sebelum memanggil provider. Adapter Piti juga menolaknya (sudah diimplementasikan).
- **Renew QR:** `retryOrderPayment` memanggil `renewPendingQrisPayment` bila tagihan QRIS aktif masih pending dan belum kedaluwarsa, serta gateway mendukung `renewCharge`. Tagihan lama tidak ditutup, dan tagihan baru tidak dibuat. Provider dipanggil di luar transaksi DB (ADR 0009). Aturan kelayakan ada di `payments/policy/renew.ts`.
- **Rekonsiliasi:** worker yang sudah ada (`reconcilePendingDokuVaPayments` dan `reconcilePendingDokuQrisPayments`) kini berjalan untuk gateway mana pun yang `supportsInquiry`, termasuk Piti. Nama fungsinya masih memakai awalan `Doku` karena alasan kompatibilitas. Audit dan event id memakai nama provider aktif.
- **Presentasi:** QRIS Piti ditampilkan sebagai tautan checkout. VA Piti ditampilkan dengan nama bank dan nomor VA.
- **Pilihan bank di storefront:** storefront membaca `GET /payment-options`, yang berisi bank VA gateway aktif. BCA tidak ditampilkan saat `PAYMENT_GATEWAY=piti`.

## 6. Verifikasi

Sudah tersedia (unit, tanpa jaringan):

- `tests/unit/piti-config.test.ts`: validasi konfigurasi, termasuk penolakan BCA dan prefix key.
- `tests/unit/piti-signature.test.ts`: vektor HMAC tetap, body yang diubah, toleransi timestamp, rotasi `v1`, dan header rusak.
- `tests/unit/piti-payment.test.ts`: builder request dengan batas nominal dan expiry, serta normalisasi respons dengan konsistensi total dan bank.
- `tests/unit/piti-notification.test.ts`: `payment.paid`, `paid_late`, `review_reason`, `payment.expired`, dan event tidak didukung.
- `tests/unit/piti-gateway.test.ts`: header request, `Idempotency-Key`, validasi sebelum jaringan, pemetaan error, dan timeout tanpa retry.
- `tests/unit/piti-sandbox-fixtures.test.ts`, `piti-presentation.test.ts`: respons create sandbox asli, dan presentasi QRIS serta VA.
- `tests/unit/piti-inquiry.test.ts`: pemetaan status `GET`, 404 menjadi `not_found`, dan penolakan referensi yang tidak valid.
- `tests/unit/payment-renew-policy.test.ts`: aturan kelayakan renew QR.

Belum diverifikasi:

- Sandbox end-to-end dengan `lbp_test_` key untuk: create, simulate, webhook yang benar-benar dikirim Piti, expired, dan `paid_late`. Sebagian sudah dicatat di todo Task 6.
- Respons `GET /v1/payments/{id}` dan `POST /v1/payments/{id}/qris` di sandbox. Keduanya belum ada fixture nyata. Kode mengasumsikan bentuk yang sama dengan create.
- Perilaku `POST /v1/payments/{id}/check` untuk QRIS dan VA.
- Test integrasi DB untuk renew dan rekonsiliasi (`tests/integration`) belum dijalankan di lingkungan ini (Docker tidak tersedia). Perlu dijalankan di mesin QA.

## 7. Migrasi dan rollback

- Tidak ada perubahan skema database pada ADR ini.
- Rollback: `PAYMENT_GATEWAY=mock`. Payment Piti yang sudah dibuat tetap perlu direkonsiliasi lewat `GET /v1/payments/{id}`. Pembayaran tidak dianggap lunas hanya karena gateway diganti. Rekonsiliasi ini hanya berjalan bila gateway aktif mendukung inquiry, jadi rollback ke `mock` berarti tagihan Piti yang tertinggal harus diperiksa manual atau direkonsiliasi sebelum rollback.
