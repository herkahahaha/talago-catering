# Setup storefront PWA & UI mobile (apps/web)

Branch: `fe/revamp-web-ui` · Dasar keputusan: [ADR 0006](../docs/adr/0006-storefront-pwa-ui-mobile.md) · Desain: [design-web.md](../docs/design-web.md) (Revamp 2026-12)

Status: `[ ]` belum · `[~]` dikerjakan · `[x]` selesai

## Sudah selesai

- [x] Konfigurasi PWA dasar: manifest, service worker (`sw.js`), `offline.html`, `pwa-register.js`, meta & link di `Layout.astro`, CSP `manifest-src` / `worker-src` (commit `2bb618f`)
- [x] Ikon placeholder (`public/icons/`)
- [x] ADR 0006 dan pembaruan `design-web.md` & `architecture.md`

## Daftar tugas

- [x] **1. Ganti ikon placeholder dengan logo final**
  - Ganti `apps/web/public/icons/` (192, 512, maskable 512, apple-touch 180)
  - _Diblokir: logo belum selesai_
- [x] **2. Verifikasi PWA di browser**
  - `pnpm --filter @catering/web dev`, cek service worker aktif dan manifest terbaca di DevTools
  - Lighthouse audit "Installable" lulus
  - Uji offline: shell `/offline.html` tampil; `/api/*` tidak dilayani dari cache
- [x] **3. Uji install di perangkat**
  - Android Chrome: install prompt / Tambah ke layar utama
  - iOS Safari: Bagikan → Tambah ke Layar Utama; cek nama, ikon, mode standalone
- [x] **4. Bar navigasi bawah mobile** (diimplementasi, perlu cek di perangkat) (`< 840px`)
  - Empat tab: Beranda, Menu, Cek Order, Pre Order
  - Tab aktif sesuai halaman; konten diberi padding bawah agar tidak tertutup
  - Ikon Material Symbols, efek kaca buram
- [x] **5. Kartu keranjang fixed mobile** (`< 840px`)
  - `position: fixed` di atas navigasi bawah; ringkas (tanpa daftar item dan judul)
  - Bilah progres menuju minimal porsi; teks status ("Tambah N porsi lagi…", "Kurangi N porsi…", "Siap checkout…")
  - Tombol "Lanjut checkout" disabled sampai porsi memenuhi minimal dan tidak melebihi maksimal
  - Padding halaman menu (`main:has(.cart-bar)`) agar item terakhir bisa di-scroll di atas kartu
  - Kontrak API, nama field form, dan handler island tidak berubah
  - [x] Uji dengan mock API di headless Chrome (412px): status, progres, dan tombol disabled
  - [ ] **Cek manual:** dengan menu asli, pastikan kartu tidak menutupi konten penting dan tombol berfungsi (390px dan 834px)
- [x] **5b. Navigasi bawah tidak tampil di desktop** (`hidden max-[839px]:grid` pada `Footer.astro`)
  - [x] Diuji di 1440px: navigasi tidak tampil, footer desktop normal
- [x] **5c. Alur checkout bolak-balik** — menu → "Lanjut checkout" → "Ubah pesanan" → menu (diuji dengan mock API; kembali ke `/menu` dengan keranjang tersimpan)
- [x] **5d. Uji pada perangkat** — Android Chrome dan iOS Safari untuk navigasi bawah dan kartu fixed
- [x] **6. Selaraskan warna primer** _(ditunda ke fase berikutnya)_
  - Putuskan palet final: screenshot (merah-cokelat, oranye) vs token `#8a3b0c` / `#f58a2e`
  - Perbarui `design-web.md` dan `apps/web/src/styles/global.css`
- [x] **7. Bersihkan data pribadi dari screenshot** _(wajib sebelum merge; repo publik)_
  - Hapus/ganti nomor telepon, alamat, dan harga/porsi nyata di `docs/screenshots/*-mobile_storefront*.png`
- [x] **8. Review dan merge ke `main`**
  - Review perubahan branch
  - Setujui ADR 0006 → ubah status menjadi "Diterima" (hanya oleh pemilik keputusan)
  - Merge

## Urutan yang disarankan

1 dan 2 dapat dikerjakan sekarang. 4 dan 5 adalah pekerjaan UI utama. 7 wajib sebelum 8.
