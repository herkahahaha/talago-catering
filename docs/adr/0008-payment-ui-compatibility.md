# ADR 0008 — Kontrak pembayaran yang kompatibel dengan UI status pesanan

- **Status:** Diterima
- **Tanggal:** 2026-12-13
- **Berkaitan dengan:** ADR 0007 (payment gateway adapter), kontrak `PaymentDto`, `PaymentInstructionsDto`, dan `OrderDto`
- **Ruang lingkup:** Menjaga kompatibilitas halaman status pesanan saat provider pembayaran diganti; tidak mengubah desain visual frontend atau mengaktifkan provider produksi.

> ADR ini dibuat berdasarkan halaman status pesanan Catering Sintang yang sudah berjalan. Kontrak presentation dan action availability telah mulai diimplementasikan; pekerjaan lifecycle regenerate dan integrasi UI tetap terpisah.

## 1. Konteks UI saat ini

Halaman status pesanan menampilkan dua domain informasi:

### Informasi pesanan
- Nomor pesanan dan status pembayaran.
- Waktu pemesanan dan tanggal layanan.
- Timeline operasional: pesanan dibuat, pembayaran diterima, sedang dimasak, dalam pengantaran, selesai.
- Rincian hidangan, subtotal, ongkir, dan total.

### Informasi pembayaran
- Jenis tagihan, misalnya QRIS.
- Reference/display identifier, misalnya `QRIS-SIM-...`.
- Nominal yang harus dibayar.
- Batas waktu tagihan.
- Instruksi pembayaran dan keterangan mode simulasi.
- Sisa waktu hold pesanan.
- Action UI: simulasi pembayaran, buat tagihan ulang, batalkan pesanan, dan hubungi dapur melalui WhatsApp.

Informasi order dan payment tidak boleh dipaksa menjadi satu lifecycle. Timeline memasak/pengantaran adalah lifecycle order; status paid/pending/expired adalah lifecycle payment.

## 2. Keputusan yang diusulkan

### D1 — Provider response tidak menjadi kontrak frontend

Frontend hanya menerima DTO domain yang stabil. Provider adapter menormalisasi respons provider menjadi data payment internal; presentation mapper menyajikan bentuk yang sesuai untuk UI.

Alur yang diharapkan:

`Provider API → Gateway Adapter → Payment Service → Payment DTO / Presentation → Frontend`

Frontend tidak boleh melakukan branching berdasarkan nama provider seperti DOKU, Midtrans, Xendit, atau Mock.

### D2 — Pisahkan payment expiry dan order hold expiry

Dua waktu berikut memiliki makna berbeda dan wajib dipertahankan sebagai field terpisah:

- `payment.expiresAt`: batas waktu instrumen/tagihan pembayaran yang diterbitkan provider.
- `order.holdExpiresAt`: batas waktu reservasi kapasitas/porsi milik sistem Catering Sintang.

Keduanya boleh memiliki nilai sama pada skenario tertentu, tetapi tidak boleh saling menggantikan. Provider dapat memberi expiry yang berbeda dari hold internal. Countdown masing-masing harus dihitung dari timestamp absolut server, bukan mengandalkan timer yang disimpan di client.

### D3 — Payment presentation bersifat method-specific, bukan provider-specific

Kontrak presentation harus dapat mewakili minimal:

- **QRIS:** reference, nominal, expiry, dan QR payload/image bila provider menyediakannya.
- **Virtual Account:** nama bank/channel, nomor VA, nominal, dan expiry.
- **Redirect/deeplink:** checkout URL/deep link tervalidasi, nominal, dan expiry.
- **Cash/manual:** reference dan instruksi operasional, tanpa mengarang detail instrumen elektronik.

Jangan menyamarkan redirect URL sebagai nomor VA atau mengasumsikan semua provider selalu menyediakan QR image. Field yang tidak tersedia harus nullable/absent secara eksplisit.

### D4 — Action UI harus diekspos sebagai capability/action state

UI tidak boleh menyimpulkan ketersediaan tombol hanya dari `PAYMENT_GATEWAY` atau nama provider.

Kontrak status pembayaran perlu menyatakan action yang diizinkan server untuk payment/order saat ini, minimal:
- `canSimulatePayment`: hanya untuk mode mock/non-production yang memang mengaktifkan simulasi.
- `canRegenerate`: hanya bila order masih eligible dan payment sebelumnya dapat diganti.
- `canCancelOrder`: hanya bila transisi order masih mengizinkan pembatalan.

Action ini adalah otorisasi UX, bukan pengganti validasi server. Setiap endpoint action tetap wajib memeriksa ulang state, expiry, ownership/status token, dan idempotency. Tombol WhatsApp adalah contact action berbasis data kontak bisnis/order, bukan payment gateway capability.

### D5 — Regenerate payment membuat payment attempt baru secara aman

Buat tagihan ulang tidak boleh sekadar mengubah reference pada payment lama. Service harus:
1. Memeriksa order masih pending dan hold belum berakhir.
2. Memeriksa payment attempt sebelumnya masih dapat diganti; bila provider mendukung cancel/expire, jalankan sesuai kontrak provider.
3. Membuat attempt baru dengan reference baru.
4. Menjaga histori attempt sebelumnya untuk audit/reconciliation.
5. Mencegah dua request bersamaan membuat beberapa tagihan aktif.

Jika provider tidak mendukung pembatalan tagihan lama, UI/backend harus mengomunikasikan bahwa attempt lama mungkin masih berlaku sampai expiry. Jangan mengklaim tagihan lama sudah dibatalkan tanpa konfirmasi provider.

### D6 — Mock harus menjadi reference implementation perilaku UI

Mock tetap mendukung metode yang sudah ada (`qris`, `va`, `cash`) dan mempertahankan simulasi pembayaran. Kemampuan simulasi tidak boleh bocor ke adapter produksi atau ditampilkan pada mode produksi.

Mock harus dapat dipakai untuk menguji:
- pending → paid;
- pending → expired/failed;
- payment expiry berbeda dari order hold expiry;
- regenerate attempt;
- cancel order;
- callback/webhook duplikat dan retry.

## 3. Kontrak data yang perlu dipertahankan

DTO saat ini sudah memiliki pemisahan dasar:
- `OrderDto.holdExpiresAt`
- `PaymentDto.expiresAt`
- `PaymentInstructionsDto.reference`, `amount`, `method`, dan `instructions`

Perluasan berikutnya sebaiknya additive dan backward-compatible. Rekomendasi bentuk konseptual:

- Tambahkan discriminated `presentation` pada payment instructions untuk detail method-specific.
- Tambahkan `availableActions` pada status/payment response untuk action UI yang memang didukung.
- Pertahankan field lama selama frontend atau consumer API masih menggunakannya.
- Jangan menambah `ewallet` sebagai domain method hanya karena satu provider memiliki channel e-wallet. Perlu keputusan domain, schema/migration, API validation, dan UI terpisah.

Contoh discriminator konseptual: `qris | virtual_account | redirect | cash`. Ini bukan enum final dan perlu diselaraskan dengan kontrak checkout serta channel merchant yang benar-benar aktif.

## 4. Invariants

1. Nominal payment yang ditampilkan berasal dari payment record, bukan dihitung ulang dari nilai provider yang tidak tervalidasi.
2. Payment expiry dan order hold expiry tidak pernah saling menggantikan.
3. Payment `paid` tidak otomatis berarti order sudah `in_production`; transisi order tetap mengikuti domain workflow.
4. Status provider yang tidak dikenal tidak boleh dipetakan menjadi sukses.
5. Simulasi pembayaran hanya tersedia pada mode mock yang diizinkan server.
6. Regenerate tidak menghapus histori payment attempt sebelumnya.
7. Action UI tidak menggantikan authorization dan state validation di server.
8. Pergantian provider tidak mengubah format informasi inti yang dibutuhkan halaman status pesanan.

## 5. Dampak dan pekerjaan lanjutan

- Review `PaymentInstructionsDto`, `PaymentDto`, dan `OrderDto` sebelum menambah field; pertahankan kompatibilitas consumer.
- Definisikan `PaymentPresentationDto` sebagai discriminated union dan mapper dari normalized gateway result.
- Definisikan action availability dari order/payment state di service, bukan di frontend.
- Implementasikan regenerate/cancel dengan attempt history dan concurrency/idempotency guard.
- Pastikan countdown memakai `payment.expiresAt` dan `order.holdExpiresAt` masing-masing.
- Tambahkan test kontrak untuk mock QRIS, VA, cash, provider redirect, expiry terpisah, serta action availability.
- Update UI secara incremental; jangan mengubah timeline order menjadi payment status.

## 6. Status implementasi

Sudah diimplementasikan secara additive:
- `PaymentPresentationDto` sebagai discriminated union untuk QRIS, VA, redirect, cash, dan fallback generic.
- Mapper payload tersimpan ke presentation DTO; URL image/checkout hanya diekspos bila HTTPS valid.
- Field `presentation` pada `PaymentDto` dan `PaymentInstructionsDto`, tanpa menghapus field legacy.
- `OrderDto.availableActions` untuk simulasi, regenerate, dan pembatalan berdasarkan state order/payment, hold, cutoff, gateway, dan environment.

Ditambahkan setelah review:
- Regenerate attempt aman terhadap concurrency: lock baris order, attempt aktif dikembalikan
  apa adanya, attempt kedaluwarsa ditutup, dan histori attempt tidak dihapus.
- Gateway contract memiliki `cancelCharge?()` opsional; mock mengimplementasikannya. Adapter yang
  belum mendukung pembatalan tidak dipaksa mengklaim tagihan lama sudah batal.
- Pembatalan order menutup attempt `pending`, merefund attempt `paid` sekali, dan menjaga agar
  webhook terlambat tidak menggandakan refund atau menurunkan status final.
- `PaymentDto.createdAt` dan `AdminOrderDetailDto.paymentAttempts` untuk menampilkan histori
  attempt di dashboard.
- Halaman status storefront memakai `availableActions` dari server dan `payment.presentation`
  untuk merender instrumen QRIS/VA/redirect/cash.
- Test unit mapper presentation dan test integrasi lifecycle/regenerate/cancel tersedia.

Belum diverifikasi:
- Uji browser/manual dan sandbox gateway nyata (di luar mock).

## 7. Non-goals

- Tidak menetapkan desain visual baru.
- Tidak mengasumsikan response atau channel API DOKU/Midtrans/Xendit yang belum diverifikasi.
- Tidak menambahkan domain e-wallet atau migrasi database pada ADR ini.
- Tidak menyatakan regenerate, cancel, atau simulasi sudah terimplementasi hanya karena tombolnya terlihat pada screenshot.
- Tidak mengubah default gateway dari mock.
