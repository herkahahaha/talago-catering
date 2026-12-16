# ADR 0009 — Konsistensi charge pembayaran dan single-flight webhook

- **Status:** Diterima
- **Tanggal:** 2026-12-13
- **Berkaitan dengan:** [ADR 0007](0007-doku-payment-gateway.md) (payment gateway adapter), [ADR 0008](0008-payment-ui-compatibility.md) (kontrak payment untuk UI)
- **Ruang lingkup:** Urutan pembuatan charge eksternal terhadap transaksi DB, pemulihan charge yang tertinggal, dan penjaminan satu pemroses per event webhook. Tidak mengubah kontrak DTO publik maupun pemilihan gateway default.

## 1. Konteks

Implementasi sebelumnya memanggil `PaymentGateway.createCharge()` **di dalam** transaksi yang juga menulis baris `payments`. Bila commit gagal setelah provider menerima request, terbentuk charge eksternal yang tidak punya baris payment — tidak dapat direkonsiliasi atau dibatalkan dari database.

Deduplikasi webhook hanya memakai `event_id` unik. Dua retry provider yang datang bersamaan untuk event yang belum selesai sama-sama lolos pengecekan `processed_at`, sehingga keduanya dapat menjalankan transisi/refund untuk event yang sama secara simultan.

## 2. Keputusan

### D1 — Charge dibuat setelah commit (saga/outbox)

1. Transaksi DB hanya menulis baris `payments` dengan `charge_state='pending'`, `gateway_ref` placeholder unik, dan `charge_idempotency_key`, ditambah satu baris `payment_charge_outbox`.
2. Pemanggilan provider dilakukan **setelah** transaksi commit. Hasil sukses menyimpan `gateway_ref`, reference, instruksi, payload, dan `charge_state='created'`; hasil gagal menandai payment/outbox `failed` dengan pesan yang disanitasi.
3. Dispatch diklaim atomik per baris outbox dengan lease. Hanya pemegang klaim yang memanggil provider; proses lain menunggu state terbaru.
4. Outbox yang macet boleh diambil alih setelah lease habis hanya bila provider menyatakan `supportsIdempotency`, sehingga retry memakai key yang sama dan tidak membuat charge ganda.
5. Baris legacy tanpa outbox dianggap sudah `created`; migrasi tidak mengubah data historis.
6. `resumePendingCharges()` menjadi entry point pemulihan (dapat dipanggil worker terjadwal). Provider tanpa idempotensi tidak di-retry otomatis setelah outcome tidak diketahui; baris ditandai perlu rekonsiliasi manual.

### D2 — Webhook single-flight dengan lease

1. Setiap event webhook diklaim dengan `locked_at`/`locked_by`/`attempts` pada `webhook_events`.
2. Event selesai → `duplicate`; event yang sedang dipegang proses lain → `in_progress` tanpa efek; event dengan lease kedaluwarsa boleh diambil alih (retry setelah crash).
3. `processed_at` hanya ditulis oleh pemegang lease. Pemrosesan yang gagal melepas lease agar retry provider dapat mencoba lagi tanpa menunggu kedaluwarsa.

## 3. Invarian

- Tidak ada panggilan provider di dalam transaksi yang menulis payment/order.
- Setiap charge eksternal dapat dipetakan ke satu baris payment lewat `gateway_ref` atau `charge_idempotency_key`.
- Maksimal satu attempt `pending` aktif per order (tidak berubah).
- Dua dispatch bersamaan memanggil provider paling banyak satu kali.
- Dua pemrosesan webhook bersamaan untuk `event_id` yang sama tidak menghasilkan efek bisnis ganda.

## 4. Alternatif yang ditolak

- **Mempertahankan charge di dalam transaksi:** kegagalan commit meninggalkan charge yatim.
- **Menghapus/mengulang charge tanpa idempotency key:** berisiko tagihan ganda pada provider.
- **Lock in-process (mutex) untuk webhook:** tidak berlaku lintas proses/instance API-worker.
- **`SELECT ... FOR UPDATE` selama panggilan provider:** menahan koneksi dan lock DB selama I/O eksternal.

## 5. Konsekuensi

- Diperlukan migrasi baru (`payments.charge_state`, `payments.charge_idempotency_key`, tabel `payment_charge_outbox`, kolom lease pada `webhook_events`).
- Baris `payments` sementara berisi `gateway_ref` placeholder sampai dispatch sukses; placeholder tidak pernah dikembalikan ke UI karena dispatch diselesaikan sebelum response.
- Worker rekonsiliasi terjadwal masih pekerjaan terpisah; saat ini pemulihan tersedia sebagai fungsi `resumePendingCharges()`.
- Lease webhook default 60 detik harus lebih panjang dari durasi pemrosesan normal; event yang diproses lebih lama dapat diambil alih.

## 6. Rollback

Rollback kode pada gateway `mock` tidak menghapus baris payment/outbox yang sudah ada. Outbox yang masih `pending` dapat diselesaikan versi lama secara manual atau dibiarkan sebagai histori; tidak ada charge yang dianggap lunas tanpa webhook yang tervalidasi.
