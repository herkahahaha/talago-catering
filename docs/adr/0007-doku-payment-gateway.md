# ADR 0007 — Integrasi DOKU sebagai payment gateway adapter

- **Status:** Diusulkan
- **Tanggal:** 2026-12-13
- **Pemilik keputusan:** Herka
- **Berkaitan dengan:** [ADR 0002](0002-konversi-quotation-ke-po.md) (pembayaran parsial tetap di level domain), [ADR 0004](0004-tanpa-pembedaan-segmen-pembayaran.md) (tidak ada aturan pembayaran per segmen)
- **Ruang lingkup:** DOKU Direct API SNAP untuk QRIS dan Virtual Account BCA, BRI, Mandiri, dan BSI. ShopeePay dan DANA ditunda; tidak ada redesign checkout atau migrasi gateway produksi.

> ADR ini berstatus **Diusulkan**. Isinya adalah rancangan perubahan dan rekomendasi teknis untuk direview, bukan keputusan yang sudah disetujui. Implementasi tidak boleh dianggap siap produksi sebelum keputusan terbuka dan verifikasi sandbox ditutup.

## 1. Konteks

Payment module telah diarahkan ke struktur provider adapter: kontrak bersama di `gateways/types.ts`, adapter terpisah per provider, policy capability di `policy/`, dan service pembayaran sebagai pemilik lifecycle/persistence.

Kondisi baseline yang ditemukan pada `main`:

- `PAYMENT_GATEWAY` menerima `mock`, `midtrans`, dan `xendit`, tetapi factory `getPaymentGateway()` baru mengembalikan mock.
- `PaymentMethod` adalah `qris | va | cash`. Nilai ini juga digunakan oleh kontrak API dan kolom database; perubahan enum perlu ditinjau terhadap schema dan migrasi.
- `ChargeInput` belum membawa pilihan bank/channel dan service saat ini meneruskan `customerName: ''`.
- Webhook publik memakai kontrak generik `x-payment-signature` dan payload internal `WebhookPaymentInput`. Format header, signature, dan payload provider tidak boleh diasumsikan identik.
- UI checkout dan halaman status sudah ada. Integrasi ini seharusnya mengubah backend dan kontrak seperlunya, bukan membangun checkout baru.

Scaffold awal `payments/doku.ts` yang berisi endpoint dan signature asumtif telah dihapus. DOKU kini memiliki boundary terpisah di `gateways/doku/`; QRIS SNAP dan VA DGPC request/transport sudah diimplementasikan, sedangkan webhook dan lifecycle masih menjadi blocker aktivasi. Keputusan integrasi adalah DOKU Direct API SNAP: VA menggunakan DOKU Generated Payment Code (DGPC), sedangkan QRIS menggunakan dynamic QRIS generate. Bank yang masuk scope: BCA, BRI, Mandiri, dan BSI. ShopeePay/DANA ditunda.

## 2. Tujuan dan non-goals

### Tujuan

1. Menambahkan DOKU sebagai implementasi `PaymentGateway` tanpa SDK pihak ketiga.
2. Memetakan channel provider ke model pembayaran domain yang stabil.
3. Mendukung pembuatan charge QRIS dan VA BCA, BRI, Mandiri, serta BSI sesuai aktivasi merchant.
4. Memverifikasi notifikasi DOKU menggunakan raw request body dan header asli sebelum normalisasi ke event internal.
5. Mempertahankan idempotency, pencocokan nominal, deduplikasi event, audit, dan state transition yang sudah ada.
6. Memudahkan rollback ke mock tanpa mengubah data historis pembayaran.

### Non-goals

- Mengganti payment gateway default produksi secara otomatis.
- Mengubah alur checkout atau halaman status secara visual.
- Mengimplementasikan refund otomatis DOKU pada fase pertama.
- Mengintegrasikan ShopeePay dan DANA pada fase pertama.
- Menganggap semua bank atau wallet tersedia pada merchant tanpa konfirmasi channel aktif dari DOKU.
- Menyimpan credential, private key, atau access token ke database maupun payload pembayaran.

## 3. Rancangan yang diusulkan

### D1 — DOKU mengikuti boundary PaymentGateway

DOKU ditempatkan sebagai adapter di `gateways/doku/` dan dipilih melalui provider registry/factory berdasarkan `PAYMENT_GATEWAY=doku`. Adapter tidak boleh membuat transaksi DB atau mengubah state order secara langsung. Adapter hanya:
- meminta token dan membuat charge ke API DOKU;
- mengembalikan hasil dalam bentuk `ChargeResult`;
- memverifikasi notifikasi provider dan menormalisasi event provider ke kontrak internal.

Kontrak dan capability berada di `gateways/types.ts`; kemampuan provider diekspos melalui `PaymentGatewayCapabilities`. `policy/` memutuskan apakah metode pembayaran boleh dipakai berdasarkan capability, bukan berdasarkan asumsi UI. Xendit dan Midtrans memiliki boundary adapter tersendiri, tetapi belum diaktifkan/diimplementasikan.

Service pembayaran tetap menjadi pemilik penyimpanan payment, status, idempotency, dan relasi order.

### D2 — Pisahkan payment method domain dari channel provider

Nilai domain seperti `qris` dan `va` tetap generik. Kode channel DOKU (misalnya kode bank atau wallet) adalah detail provider, bukan nilai yang boleh tersebar ke UI dan database sebagai enum provider-specific.

Pilihan channel yang diperlukan checkout harus masuk melalui kontrak input yang tervalidasi dan allowlist konfigurasi server. Jangan menerima arbitrary channel ID dari browser.

**Keputusan scope:** `ewallet` belum dibutuhkan pada fase ini karena ShopeePay/DANA ditunda. Domain `PaymentMethod` tetap `qris | va | cash`; pemilihan bank VA dibawa melalui channel field terpisah dan divalidasi server-side. Sebelum fase e-wallet, putuskan apakah:
- menambahkan `ewallet` sebagai metode domain baru beserta migrasi/penyesuaian schema dan UI; atau
- memodelkan pilihan channel melalui field terpisah dengan aturan domain yang eksplisit.

Rekomendasi awal: metode domain tetap generik dan konsisten lintas provider; tambahkan `ewallet` hanya setelah dampak ke PostgreSQL enum, API, storefront, dashboard, retry, dan reporting ditinjau.

### D3 — Konfigurasi channel bersifat eksplisit

Daftar bank VA dan wallet yang dapat dipilih harus berasal dari channel DOKU yang benar-benar aktif pada merchant. Konfigurasi server menjadi allowlist; jangan mengarang dukungan bank berdasarkan contoh dokumentasi.

Jika channel tidak dikonfigurasi atau tidak aktif, request harus gagal sebelum memanggil DOKU dengan error validasi yang aman. Secret dan private key hanya berasal dari environment/secret manager.

### D4 — Webhook dipisahkan menjadi verifikasi provider dan normalisasi domain

Format notifikasi DOKU tidak boleh dipaksa masuk ke satu header signature generik yang kehilangan header asli. Rancangan perlu menyediakan akses ke:
- raw body persis seperti diterima;
- seluruh header relevan DOKU;
- route/provider identity yang jelas.

Urutan wajib: verifikasi signature → parse payload → normalisasi status dan nominal → dedupe event → cocokkan payment reference dan amount → jalankan transisi payment/order yang sudah ada. Event tidak valid tidak boleh membuat perubahan status.

Kontrak interface webhook perlu diperluas secara backward-compatible atau route webhook provider-specific ditambahkan. Pilihan final ditetapkan setelah format notifikasi DOKU yang digunakan merchant dikonfirmasi.

### D5 — Payment policy terpisah dari provider

Aturan domain/regulasi (metode yang boleh digunakan, batas transaksi, kelengkapan data customer, dan aturan bisnis lain) harus berada pada policy layer, bukan disalin ke setiap adapter. Capability provider hanya menyatakan fitur teknis yang tersedia; policy menentukan apakah fitur tersebut boleh digunakan dalam konteks bisnis. Perubahan regulasi dapat diterapkan pada policy tanpa mengubah integrasi API provider.

### D6 — Tidak ada perubahan gateway default otomatis

`mock` tetap menjadi default. Registry dapat memilih adapter melalui `PAYMENT_GATEWAY`, tetapi adapter Xendit/Midtrans/DOKU saat ini masih placeholder dengan capability kosong dan tidak dapat membuat charge. DOKU baru boleh dipakai setelah implementasi, verifikasi, dan sandbox selesai. Penambahan nilai `doku` pada env enum bukan bukti adapter siap dipakai. Rollback operasional dilakukan dengan mengembalikan konfigurasi ke `mock`; pembayaran yang sudah dibuat oleh DOKU tetap perlu direkonsiliasi dan tidak boleh dianggap lunas hanya karena gateway diganti.

## 4. Invariants

- Nominal yang diterima dari notifikasi harus sama dengan nominal payment tersimpan sebelum status order berubah.
- Reference provider harus unik dan dapat dipetakan ke satu payment.
- Event webhook harus idempoten; event duplikat tidak boleh melunasi order dua kali.
- Signature harus diverifikasi dari raw body dan header yang benar-benar dikirim provider.
- Status internal hanya menerima pemetaan eksplisit; status provider yang tidak dikenal tidak boleh dianggap sukses.
- Access token tidak disimpan permanen atau dicatat di log.
- Timeout atau kegagalan create-charge tidak boleh meninggalkan payment pending tanpa reference yang dapat direkonsiliasi.
- Credential DOKU tidak boleh masuk ke Git, log, audit payload, atau response API.

## 5. Alternatif yang ditolak

- **Memanggil DOKU langsung dari route checkout:** mencampur concern HTTP provider dengan lifecycle order dan menyulitkan penggantian gateway.
- **Menyimpan kode bank/wallet DOKU sebagai PaymentMethod:** mengikat domain ke satu provider dan membuat migrasi provider berikutnya lebih mahal.
- **Menganggap semua webhook memakai HMAC atas JSON yang di-serialize ulang:** raw bytes dan header provider harus dipakai sesuai spesifikasi; serialisasi ulang dapat mengubah signature input.
- **Mengaktifkan DOKU sebagai default saat adapter selesai dikodekan:** aktivasi harus menjadi perubahan konfigurasi yang disengaja setelah sandbox dan rekonsiliasi lulus.

## 6. Keputusan terbuka sebelum implementasi selesai

1. Merchant identifiers yang disediakan DOKU untuk QRIS (merchant ID dan terminal ID), serta data postal code yang akan dikirim.
2. Merchant BIN SNAP DGPC diterima dari merchant: BCA `190089` (Partner Service ID `19008`, Prefix Customer No `9`), BRI `139256` (`13925`, `6`), Mandiri `861880` (`86188`, `0`), BSI `202020` (`2020`, `20`; special case). Nilai disimpan dalam `DOKU_VA_MERCHANT_BINS`; BCA/BRI/Mandiri memakai digit terakhir sebagai Prefix Customer No, sedangkan BSI memakai mapping khusus di atas. Partner Service ID di-left-pad dengan spasi sampai 8 karakter.
3. Nilai channel/merchant configuration aktual untuk VA DGPC pada akun sandbox; request API memakai channel `H2H`, sedangkan acquirer/bank harus sesuai konfigurasi merchant.
4. Credential/key material: client ID, client secret, private key/certificate untuk asymmetric B2B token, dan sandbox environment.
5. Notification URL sandbox final yang diterima DOKU dan path yang akan dikonfigurasi pada dashboard.
6. Status inquiry dan check-status endpoint yang tersedia untuk masing-masing metode; dipakai sebagai recovery bila callback terlambat/hilang.
7. Detail data customer yang tersedia saat checkout (nama, nomor telepon, email) untuk memenuhi field provider yang wajib.

## 7. Migrasi dan kompatibilitas

- Jangan mengubah nilai historis `payments.method` atau `gateway_ref`.
- Jika enum domain berubah, tambahkan migrasi baru; jangan mengedit migrasi yang sudah diterapkan.
- Kolom `payments.payload` dapat menyimpan metadata non-secret seperti provider channel dan provider response yang sudah disanitasi.
- `PaymentInstructionsDto` perlu tetap menyajikan instruksi generik; redirect URL e-wallet, jika dipakai, perlu direpresentasikan dengan field kontrak eksplisit dan tervalidasi, bukan disamarkan sebagai nomor VA.
- Pembayaran lama tetap dapat dibaca walau gateway aktif berubah.

## 8. Rollback

Rollback harus dilakukan berlapis:

1. **Konfigurasi:** ubah `PAYMENT_GATEWAY` kembali ke `mock`; hentikan pembuatan charge provider baru.
2. **Webhook:** nonaktifkan route/provider DOKU atau tolak event baru setelah memastikan tidak ada transaksi DOKU pending yang masih perlu callback.
3. **Kode:** revert commit adapter dan integrasi setelah transaksi pending direkonsiliasi. Jangan menghapus data payment DOKU yang sudah tersimpan.
4. **Schema:** hindari rollback destruktif. Jika migrasi enum/kolom sudah dipakai, rollback schema hanya melalui migrasi kompensasi setelah memastikan tidak ada row yang memakai nilai baru.
5. **Rekonsiliasi:** semua transaksi DOKU yang dibuat sebelum rollback harus diperiksa melalui dashboard/inquiry DOKU; perubahan gateway tidak membatalkan kewajiban pembayaran atau refund.

## 9. Verifikasi sebelum status ADR diterima

- Kontrak request/response tiap channel diverifikasi terhadap dokumentasi DOKU yang sesuai dengan produk merchant.
- Tes signature menggunakan fixture header + raw body asli, termasuk body yang whitespace/order key-nya berubah.
- Tes invalid signature, event duplikat, nominal mismatch, unknown status, callback terlambat, dan reference tidak dikenal.
- Tes create-charge timeout dan retry untuk memastikan tidak membuat transaksi ganda.
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, dan build paket/app terdampak lulus.
- Sandbox end-to-end untuk setiap channel yang benar-benar diaktifkan merchant lulus.
- Rollback ke mock diuji tanpa menghapus transaksi historis.
