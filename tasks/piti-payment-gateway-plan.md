# Plan: Integrasi Piti untuk QRIS dan Virtual Account

- **Status:** Draft. Adapter dan unit test Fase 2 sudah ada di branch `feat/piti-payment-gateway`. Belum ada sandbox end-to-end.
- **ADR:** [`docs/adr/0010-piti-payment-gateway.md`](../docs/adr/0010-piti-payment-gateway.md) (Diusulkan). Tidak mengubah status ADR 0007.
- **Todo:** [`tasks/piti-payment-gateway-todo.md`](piti-payment-gateway-todo.md)
- **Tanggal:** 2026-12-17
- **Sumber utama:** `docs/adr/0007-doku-payment-gateway.md`, `0008`, `0009`, `docs/architecture.md`, `docs/api.md`, dan kode `packages/core/src/modules/payments/gateways/`
- **Dokumentasi Piti:** `docs.piti.id/id/payments/qris/`, `.../virtual-account/`, `.../webhooks/`, `.../testing/`, `.../idempotency/`

---

## 1. Ringkasan

Piti bisa menjadi kandidat adapter `PaymentGateway` untuk QRIS dan VA. Satu API dengan field `method` (`qris` | `va`) dan `va_bank` lebih sederhana daripada DOKU Direct API SNAP yang dirancang di ADR 0007. Nilai `method` Piti juga sudah sama dengan `PaymentMethod` domain (`qris | va | cash`), sehingga tidak perlu mengubah enum domain.

Ada dua hambatan yang harus diputuskan sebelum implementasi:

1. **BCA tidak tersedia untuk VA di Piti.** Daftar `va_bank` Piti: `mandiri, bri, bni, bsi, cimb, permata, maybank, danamon`. Ruang lingkup ADR 0007 dan kontrak `virtualAccountBankSchema` (`bca | bri | mandiri | bsi`) memuat BCA.
2. **Konflik dengan ADR 0007.** ADR 0007 sudah memilih DOKU (status "Diusulkan", 2026-12-13). Menggantinya dengan Piti harus lewat ADR baru yang merujuk ADR 0007, sesuai `agent-instructions.md` poin 4 dan 5. Tidak boleh diubah diam-diam.

---

## 2. Kesesuaian Piti terhadap kebutuhan ADR

| Kebutuhan (ADR) | Piti | Status |
| :-- | :-- | :-- |
| Adapter di `gateways/`, tanpa SDK pihak ketiga | REST JSON, Bearer key, `Content-Type: application/json` | Cocok |
| Domain method generik (`qris`, `va`) | `method: "qris"` / `"va"` | Cocok, enum domain tidak berubah |
| Bank VA BCA, BRI, Mandiri, BSI | BRI, Mandiri, BSI ada. **BCA tidak ada** | Gap |
| Verifikasi signature dari raw body | Header `LayerbeatPay-Signature`, `t=<unix>,v1=<hex>`, HMAC-SHA256 atas `t + "." + rawBody`, toleransi 5 menit | Cocok, dan bisa menutup catatan replay di `architecture.md` §6 |
| Dedupe event | `id` top-level, at-least-once, retry hingga 9 kali | Cocok |
| Idempotency create-charge | `Idempotency-Key` wajib pada `POST /v1/payments`, maks 255 karakter | Cocok dengan `supportsIdempotency` dan outbox ADR 0009 |
| Status inquiry untuk rekonsiliasi VA | Dokumentasi hanya menyebut `POST /v1/payments/{id}/check` untuk QRIS. Untuk VA hanya `GET /v1/payments/{id}` | **Belum jelas** |
| Pembatalan tagihan lama (regenerate) | Tidak ada endpoint cancel. Ada `POST /v1/payments/{id}/qris` (renew QR, maks 60 QR per payment) | Tidak bisa `cancelCharge`, sesuai ADR 0008 D5 |
| Refund | `POST /v1/payments/{id}/refunds` ada, tetapi ADR 0007 menetapkan refund manual untuk fase pertama | Tidak diaktifkan pada fase 1 |
| Sandbox terpisah | Tidak ada host sandbox. Test key `lbp_test_...` pada host yang sama (`https://pay.piti.id`) | Cocok, dengan catatan di §9 |

---

## 3. Kontrak API yang dipakai

### 3.1 Umum

- Base URL: `https://pay.piti.id`
- Header: `Authorization: Bearer <key>`, `Idempotency-Key`, `Content-Type: application/json`
- Nominal: bilangan bulat rupiah

### 3.2 QRIS

- Buat: `POST /v1/payments` dengan `method: "qris"` (atau tanpa `method`)
- Body: `amount`, `reference`, `description`, `return_url`, `expires_in` (60–3600, default 3600)
- Batas nominal: **Rp1.000 sampai Rp10.000.000**
- Respons penting: `id`, `status`, `amount`, `fee`, `total`, `net`, `fee_payer` (selalu `merchant`), `checkout_url`, `qris.content`, `qris.expires_at`, `expires_at`, `paid_at`, `paid_late`, `review_reason`
- QR diperbarui dengan `POST /v1/payments/{id}/qris` bila `qris.expires_at` hampir habis. Endpoint ini aman dipanggil berulang.
- Status: `pending`, `paid`, `expired`, `failed`, `refunded`

### 3.3 Virtual Account

- Buat: `POST /v1/payments` dengan `method: "va"` dan `va_bank`
- Body tambahan: `customer.name` (kosong = nama bisnis ditampilkan), `expires_in` (60–7200, default 7200)
- Batas nominal: **Rp10.000 sampai Rp100.000.000**, dan batas ini berlaku untuk `total` (termasuk fee yang dibayar customer)
- Respons penting: `va.bank`, `va.bank_name`, `va.number`, `qris: null`, `expires_at`
- Pembayaran dianggap lunas hanya jika nominal transfer sama persis dengan `total`. Nominal berbeda masuk review (`amount_mismatch`).
- Setiap payment mendapat nomor VA sendiri.

### 3.4 Fee

- QRIS: `fee_payer` selalu `merchant`. Jangan menambahkan fee QRIS ke harga customer.
- VA: `fee_payer` diatur per app dan per bank di dashboard (menu **Metode bayar**). Nilai default `merchant`.

---

## 4. Pemetaan ke kontrak internal

### 4.1 `ChargeInput` → request Piti

| Field internal | Field Piti |
| :-- | :-- |
| `amount` | `amount` |
| `method` (`qris` / `va`) | `method` |
| `channel` (`VirtualAccountBank`) | `va_bank` (harus lolos allowlist server) |
| `customerName` | `customer.name` (kirim jika tidak kosong) |
| `expiresAt` | `expires_in = round((expiresAt - now) / 1000)`, dibatasi sesuai method |
| `idempotencyKey` | header `Idempotency-Key` |
| `orderNo` / id attempt | `reference` (pastikan unik per attempt) |

### 4.2 `ChargeResult`

| Field internal | Sumber Piti |
| :-- | :-- |
| `gatewayRef` | `id` |
| `reference` | `reference` (sudah dikirim kita) |
| `instructions` | QRIS: teks dari `qris.content`. VA: "Transfer tepat Rp{total} ke VA {va.bank_name} {va.number}". |
| `expiresAt` | QRIS: `qris.expires_at`. VA: `expires_at`. Payment `expires_at` disimpan sebagai `payment.expiresAt`. |
| `payload` | Metadata non-secret: `fee`, `total`, `net`, `fee_payer`, `checkout_url`, `va.number`. Tanpa key atau secret. |

### 4.3 Presentation (ADR 0008)

- QRIS: `presentation.type = "qris"`. `qris.content` adalah **payload string**, bukan URL gambar. `qrImageUrl` diisi `null`. UI yang merender QR dari payload string.
- VA: `presentation.type = "virtual_account"`, dengan `bank`, `number`, `total`, `expiresAt`.
- `checkout_url` dapat dipakai sebagai fallback. Ini bukan redirect e-wallet.
- **Catatan implementasi:** `ChargeResult.expiresAt` memakai `expires_at` payment. `qris.expires_at` disimpan sebagai `payload.qrisExpiresAt` (lihat ADR 0010 D3).

### 4.4 Status: Piti → internal

| Piti | Kondisi tambahan | Hasil internal | Catatan |
| :-- | :-- | :-- | :-- |
| `pending` | | tetap `pending` | |
| `paid` | `paid_late = false` | `settled` | Order `pending_payment` menjadi `paid` jika hold masih berlaku |
| `paid` | `paid_late = true` | `settled` + outcome `late_paid` | Masuk pipeline `paid_after_expiry` yang sudah ada |
| `paid` | `review_reason` terisi | **Jangan** dianggap lunas | Masuk review manual. Nilai: `duplicate_payment`, `amount_mismatch` |
| `expired` | | `expired` | |
| `failed` | | `failed` (sanitasi pesan) | Charge tidak pernah dibuat di sisi customer |
| `refunded` | | tidak diproses otomatis | Rekonsiliasi manual (ADR 0007 §8) |
| nilai lain | | tolak (fail closed) | Sesuai invariant ADR 0007 |

### 4.5 Webhook: Piti → normalisasi

- Header: `LayerbeatPay-Signature` (catatan: nama header memakai brand "LayerbeatPay", bukan Piti. Verifikasi di sandbox.)
- Verifikasi: parse `t` dan `v1`. Tolak jika `|now - t| > 300` detik. Hitung HMAC-SHA256 dengan secret `whsec_...` atas `${t}.${rawBody}`. Bandingkan dengan `timingSafeEqual`.
- Event yang dipakai:
  - `payment.paid` → `PaymentNotification` dengan `status: 'settled'`, `eventId = id`, `gatewayRef = data.id`, `amount = data.total` (bukan `data.amount` untuk VA dengan fee customer; perlu diverifikasi), `paidAt = data.paid_at`
  - `payment.expired` → `status: 'expired'`
  - `refund.succeeded` / `refund.failed` → hanya dicatat di audit pada fase 1. Payload refund belum didokumentasikan.
- Urutan wajib sesuai ADR 0007 D4: verifikasi signature → parse → normalisasi → dedupe `id` → cocokkan `gatewayRef` dan nominal → transisi.
- `payment.paid` tetap diproses walaupun sudah menerima `payment.expired`, karena ada pembayaran terlambat.

---

## 5. Desain adapter (`gateways/piti/`)

Mengikuti struktur `gateways/doku/` yang sudah ada:

- `config.ts`: baca `PITI_API_BASE_URL`, `PITI_API_KEY`, `PITI_WEBHOOK_SECRET`, `PITI_VA_BANKS` dari env. Validasi bahwa `va_bank` berada dalam allowlist dan dipetakan dari `VirtualAccountBank`.
- `client.ts`: HTTP client tipis dengan timeout. Tidak menyimpan key di log. Tidak ada retry otomatis di dalam adapter (retry diatur oleh outbox, ADR 0009).
- `payment.ts`: `createCharge`, dan `inquireCharge` untuk QRIS jika `/check` dikonfirmasi. Untuk VA, `inquireCharge` **fail closed** sampai ada bukti endpoint.
- `notification.ts` dan `signature.ts`: `verifyWebhook` dan `normalizeWebhook` dari raw body dan header asli.
- `index.ts`: capabilities:
  - `methods: ['qris', 'va']`
  - `supportsIdempotency: true`
  - `supportsWebhook: true`
  - `supportsRefund: false` (fase 1)
  - `supportsInquiry: true` untuk QRIS, `false` untuk VA sampai terverifikasi
  - `cancelCharge` **tidak diimplementasikan**

Adapter tidak menulis ke database dan tidak mengubah state order. Itu tetap tugas `payments/service.ts`.

### 5.1 Penyesuaian yang diperlukan di luar adapter

- **Route webhook:** `POST /api/v1/webhooks/payment` saat ini memverifikasi `x-payment-signature`. Piti memakai header berbeda, dan ADR 0007 D4 sudah menyarankan route provider-specific. Usulan: `POST /api/v1/webhooks/payment/piti`. Route generik dibiarkan untuk mock.
- **Raw body:** route harus membaca body mentah sebelum parsing JSON. Cek apakah middleware Hono saat ini sudah mempertahankannya.
- **Enum env:** tambahkan `piti` ke `PAYMENT_GATEWAY`. Factory `getPaymentGateway()` harus mengembalikan adapter Piti.
- **Allowlist bank:** `DOKU_VA_BANKS`-like untuk Piti (`PITI_VA_BANKS`). Nilai contoh: `mandiri,bri,bsi`. BCA tidak boleh masuk selama Piti belum mendukungnya.
- **Presentation mapper:** tambahkan cabang Piti. `qris.content` menjadi payload, bukan image URL.
- **Replay timestamp:** `architecture.md` §6 mencatat timestamp belum divalidasi. Dengan `t` dari Piti, toleransi 5 menit bisa diterapkan. Ini perubahan dokumentasi dan kode yang perlu disetujui.

---

## 6. Konfigurasi env (contoh, tidak berisi nilai asli)

```
PAYMENT_GATEWAY=piti
PITI_API_BASE_URL=https://pay.piti.id
PITI_API_KEY=            # lbp_test_... untuk sandbox; dari secret manager
PITI_WEBHOOK_SECRET=     # whsec_... dari dashboard; dari secret manager
PITI_VA_BANKS=mandiri,bri,bsi
```

Credential tidak boleh masuk Git, log, audit payload, atau response API (ADR 0007 §4).

---

## 7. Keputusan terbuka (perlu keputusan Herka)

1. **Arah integrasi:** Piti menggantikan DOKU (ADR 0007), atau dipasang berdampingan? Keputusan ini membutuhkan ADR baru.
2. **BCA:** terima pengurangan ruang lingkup VA ke BRI, Mandiri, BSI, atau tetap pakai DOKU hanya untuk BCA (dua provider).
3. **Batas QRIS Rp10.000.000:** order maksimal 200 porsi (default) bisa melebihi batas ini. Opsi: tolak QRIS di atas batas, arahkan ke VA, atau batasi order.
4. **Fee VA:** `merchant` atau `customer`? Diatur per bank di dashboard Piti, tetapi harga di storefront harus mengikuti keputusan ini.
5. **Expiry vs hold:** hold order 10 menit (`architecture.md` §4). Payment Piti default 3600 detik (QRIS) atau 7200 detik (VA). Usulan: set `expires_in` mengikuti sisa hold, agar tagihan tidak hidup jauh lebih lama dari reservasi. Tetap dengan pipeline `paid_after_expiry`.
6. **Regenerate:** QRIS bisa memakai renew QR (payment sama, QR baru) atau attempt baru (ADR 0008 D5). Untuk VA hanya bisa attempt baru, dan attempt lama tetap berlaku sampai expired.
7. **Status inquiry VA:** konfirmasi ke Piti apakah `POST /v1/payments/{id}/check` berlaku untuk VA. Tanpa ini, worker rekonsiliasi VA hanya bisa mengandalkan webhook dan `GET`.
8. **Nama header:** konfirmasi di sandbox bahwa header yang dikirim adalah `LayerbeatPay-Signature`.
9. **Registrasi URL webhook:** hanya lewat dashboard. API update tidak didokumentasikan. Live wajib `https`. Localhost ditolak, jadi pengembangan lokal butuh tunnel publik.
10. **Aktivasi merchant:** metode mana yang aktif di akun (**Metode bayar**). Pilihan channel harus berasal dari konfigurasi ini, bukan dari contoh dokumentasi (ADR 0007 D3).

---

## 8. Rencana kerja bertahap

**Fase 0: Keputusan (blocker)**
- Jawab keputusan §7 nomor 1–3.
- Tulis ADR baru yang merujuk ADR 0007. Status awal: Diusulkan.

**Fase 1: Spike sandbox (tanpa perubahan kode produksi)**
- Buat akun test di dashboard Piti, catat key `lbp_test_`.
- Buat QRIS dan VA lewat `curl`. Catat bentuk respons sebenarnya.
- Simulasikan pembayaran, expired, dan late payment (`expires_in` minimal 60).
- Daftarkan URL webhook test lewat tunnel. Catat header dan body asli untuk fixture.
- Uji `POST /v1/payments/{id}/check` untuk QRIS dan VA.
- Uji satu bank VA per kandidat (BRI, Mandiri, BSI, dan BNI jika ingin ditambah).

**Fase 2: Adapter dan unit test**
- Implementasikan `gateways/piti/` dengan fixture header dan raw body asli.
- Uji: signature valid, signature salah, `t` lebih dari 5 menit, body yang whitespace-nya berubah, event duplikat, nominal tidak cocok, status tidak dikenal, `review_reason`, `paid_late`, `va_bank` di luar allowlist, `idempotency_mismatch`, `502 payment_unavailable`.

**Fase 3: Integrasi ke modul payments**
- Route webhook provider-specific.
- Factory dan env `piti`.
- Presentation mapper untuk QRIS dan VA.
- `resumePendingCharges()` memakai `Idempotency-Key` yang sama (`supportsIdempotency: true`).

**Fase 4: Rekonsiliasi**
- Worker `payment-reconciliation` memakai `/check` untuk QRIS. Untuk VA, ikuti hasil keputusan §7 nomor 7.
- Refund tetap manual sesuai ADR 0007.

**Fase 5: Sandbox end-to-end**
- Checkout QRIS → simulasi → webhook `payment.paid` → order `paid`.
- Checkout VA per bank → simulasi → webhook → order `paid`.
- Expired → simulasi → `paid_late` → `paid_after_expiry`.
- Regenerate, pembatalan order, dan webhook setelah pembatalan.

**Fase 6: Aktivasi produksi**
- Merchant live, key live, webhook live (`https`).
- Tetap `PAYMENT_GATEWAY=mock` sampai checklist lolos. Aktivasi adalah perubahan konfigurasi yang disengaja (ADR 0007 D6).

---

## 9. Batasan sandbox yang perlu diketahui

- Simulasi selalu membayar **tepat `total`, sekali**. Skenario `amount_mismatch` dan `duplicate_payment` **tidak bisa** disimulasikan di sandbox. Keduanya harus diuji dengan fixture.
- Kode QR sandbox **bukan** QRIS nyata. Nomor VA sandbox **tidak bisa** menerima transfer.
- Tidak ada nomor VA atau bank uji yang didokumentasikan.
- Kegagalan jaringan (`502`) dan kegagalan refund tidak bisa disimulasikan.
- Webhook dikirim di mode test, dengan `http` diizinkan tetapi URL harus dapat dijangkau dari internet.
- Idempotency: key berlaku per bisnis dan per mode. Key yang sama dengan body berbeda → `422 idempotency_mismatch`. Setelah `5xx`, key dijalankan ulang kecuali payment sudah tersimpan. Karena itu cek payment sebelum mengirim ulang dengan key baru.

---

## 10. Rollback

1. Konfigurasi: `PAYMENT_GATEWAY=mock`. Hentikan pembuatan charge Piti baru.
2. Webhook: nonaktifkan atau tolak event Piti baru setelah memastikan tidak ada payment pending yang masih menunggu callback.
3. Rekonsiliasi: periksa semua payment Piti yang dibuat via `GET /v1/payments/{id}`. Pembayaran tidak dianggap lunas hanya karena gateway diganti (ADR 0007 §8).
4. Kode: revert adapter setelah rekonsiliasi. Jangan hapus data payment Piti.

---

## 11. Sumber

- ADR 0007, 0008, 0009 dan `docs/architecture.md`, `docs/api.md` (repo `herkahahaha/talago-catering`, branch `main`)
- `packages/core/src/modules/payments/gateways/types.ts`
- `packages/contracts/src/schemas.ts` (`virtualAccountBankSchema`)
- `docs.piti.id/id/payments/qris/`
- `docs.piti.id/id/payments/virtual-account/`
- `docs.piti.id/id/webhooks/`
- `docs.piti.id/id/testing/`
- `docs.piti.id/id/idempotency/`
