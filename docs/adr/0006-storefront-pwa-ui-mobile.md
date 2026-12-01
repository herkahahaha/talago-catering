# ADR 0006 — Storefront (web) memakai PWA dengan UI bergaya aplikasi mobile

- **Status:** Diusulkan
- **Tanggal:** 2026-12-01
- **Pemilik keputusan:** Herka
- **Sumber:** Branch `fe/revamp-web-ui`, commit `64c875a` ("add pwa ui for storefront"), tangkapan layar mobile di `docs/screenshots/*-mobile_storefront*.png`
- **Berkaitan dengan:** `docs/design-web.md` (Revamp 2026-11), `docs/architecture.md` §8 (header dan CSP) dan §9 (pemicu pemecahan aplikasi)
- **Menggantikan:** —

> Status tetap "Diusulkan" sampai keputusan ini digabung ke `main` dan disetujui sebagai keputusan arsitektur. Sesuai tata kelola ADR, status tidak diubah secara mandiri.

## 1. Konteks

Storefront `apps/web` (Astro SSR + SolidJS islands) melayani tamu, yang sebagian besar memesan dari ponsel. Revamp 2026-11 menyelaraskan tampilan dengan mockup desktop dan menetapkan breakpoint M3 (compact < 600, medium 600–839, expanded 840–1199, large ≥ 1200). Pada layar kecil, tata letak sudah satu kolom, tetapi navigasi masih berupa tautan halaman biasa di footer. Akibatnya alur utama (cek menu, keranjang, checkout, cek pesanan) terasa seperti situs, bukan aplikasi.

Branch `fe/revamp-web-ui` mulai menyesuaikan UI mobile. Tangkapan layar pada commit `64c875a` memperlihatkan arah berikut:

- **Navigasi bawah** dengan empat tab tetap: Beranda, Menu, Cek Order, Pre Order. Tab aktif diberi warna merah-cokelat. Bar ini berbentuk kapsul melayang dengan efek kaca buram.
- **Beranda** dengan hero terpusat, satu CTA ("Cek Menu & Estimasi"), dan foto utama dengan sudut membulat.
- **Menu** dengan kartu hidangan horizontal (gambar 1:1 di kiri, nama, deskripsi, harga, dan pengendali porsi `- n +`).
- **Keranjang** tampil sebagai kartu ringkasan di akhir daftar menu, dengan tombol "Lanjut checkout" berwarna oranye.
- **Pre Order dan pesanan** berupa kartu-kartu bertumpuk satu kolom dengan sudut 24px, tanpa bar aksi tetap di atas.

Saat ini **belum ada** kode PWA di branch: tidak ada `manifest`, service worker, atau ikon aplikasi. `Layout.astro` baru memiliki `viewport` dan `theme-color`. Commit `64c875a` hanya menambahkan tangkapan layar.

Batasan yang sudah ditetapkan dan tetap berlaku:

- Restyle tidak boleh mengubah rute, handler island, nama field form, atau pemanggilan API (`design-web.md`, Revamp 2026-11).
- HTML tamu bersifat dinamis (cookie sesi `cg_session`) dan tidak di-cache penuh di CDN (`architecture.md` §8–§9).
- Ketersediaan tanggal dan menu harus selalu segar; data itu menentukan apakah PO bisa diterima.

## 2. Keputusan

1. **`apps/web` menjadi Progressive Web App** yang dapat dipasang (installable) di layar utama ponsel: `manifest.webmanifest` dengan `display: standalone`, ikon 192px dan 512px (termasuk versi `maskable`), `theme-color`, dan `name`/`short_name` "Catering Talago".
2. **Navigasi mobile bergaya aplikasi**: bar tab bawah dengan empat tujuan (Beranda, Menu, Cek Order, Pre Order) tampil pada viewport compact dan medium di bawah 840px. Di atas 840px, navigasi kembali ke header dan footer.
3. **Service worker dibatasi pada aset statis.** Service worker meng-cache aset (CSS, JS, font, gambar) dan halaman shell offline sederhana. Service worker **tidak** meng-cache:
   - respons `/api/*` apa pun, termasuk ketersediaan, menu, dan status pesanan;
   - HTML halaman yang memuat data sesi tamu;
   - permintaan POST, PUT, dan PATCH.

   Alasannya: menu dan ketersediaan yang basi dapat menerima PO untuk tanggal yang sudah penuh.
4. **Pembaruan** mengikuti versi build. Pengguna yang sudah memasang aplikasi menerima versi baru pada muat ulang berikutnya, tanpa paksa-muat (force reload) di tengah pengisian form.

## 3. Alasan

| Dimensi | PWA + UI bergaya aplikasi | Hanya responsive web (status sekarang) | Aplikasi native (Expo / React Native) |
| :-- | :-- | :-- | :-- |
| Biaya tambahan | Kecil; satu codebase `apps/web` | Tidak ada | Besar: repo kedua, rilis toko aplikasi |
| Dipasang di layar utama | Ya (Android dan iOS, dengan batasan iOS) | Tidak | Ya |
| Kesesuaian dengan API dan sesi cookie | Sama dengan web saat ini | Sama | Perlu token atau strategi cookie baru |
| Sesuai pemicu PRD §6.3 | Tidak memicu pemecahan (tetap satu `apps/web`) | — | Memicu `packages/ui` dan pemisahan aplikasi |

PWA dipilih karena tamu tidak perlu mengunduh aplikasi dari toko, tetapi tetap mendapat pengalaman seperti aplikasi. Tidak ada perubahan pada topologi di `architecture.md` §1.

Catatan terpisah: pemicu di `architecture.md` §9 ("kurir butuh offline → PWA sendiri") tetap berlaku untuk aplikasi kurir. Keputusan ini tidak mengubah pemicu tersebut.

## 4. Alternatif yang ditolak

- **Tetap responsive web dengan footer sebagai navigasi:** tidak menjawab kebutuhan UI bergaya aplikasi dan tidak bisa dipasang di layar utama.
- **Aplikasi native:** biaya dan kompleksitas tidak sebanding dengan kebutuhan tamu saat ini.
- **Service worker meng-cache seluruh respons termasuk API:** ditolak karena menu dan ketersediaan bisa basi.

## 5. Konsekuensi

- `apps/web/public/` mendapat `manifest.webmanifest` dan ikon; `Layout.astro` mendapat tautan manifest, ikon Apple (`apple-touch-icon`), dan meta `apple-mobile-web-app-*`.
- Service worker dimuat dari `/sw.js` di origin yang sama. **CSP storefront** (`architecture.md` §8) harus mengizinkan `manifest-src 'self'` dan `worker-src 'self'`. Tanpa ini, PWA gagal dimuat diam-diam.
- Batasan iOS Safari: pemasangan ke layar utama dilakukan manual lewat menu Bagikan; notifikasi push hanya tersedia setelah dipasang; background sync tidak tersedia. Fitur-fitur ini **tidak** termasuk dalam ruang lingkup keputusan ini.
- Navigasi bawah menambah ruang di bagian bawah layar. Setiap halaman compact harus memberi padding bawah agar konten tidak tertutup bar.
- **Hal terbuka yang perlu diputuskan sebelum merge:**
  - ~~Keranjang mobile~~ — **diputuskan (2026-12-01):** ringkasan keranjang di mobile berupa kartu *fixed* (`position: fixed`) di bagian bawah viewport (bukan kartu di akhir daftar, dan bukan Floating Mobile Cart Bar dari Revamp 2026-11). Implementasi dan `design-web.md` mengikuti keputusan ini.
  - Warna primer: **ditunda untuk fase ini.** Tangkapan layar (merah-cokelat dan oranye) dipertahankan sebagai acuan sementara; token `#8a3b0c` / `#f58a2e` di `design-web.md` belum diubah. Penyelarasan warna dilakukan di fase berikutnya.
  - Data contoh di tangkapan layar (harga Rp 1, 100 porsi, dan alamat serta nomor telepon) dapat terlihat di repo publik. Ganti dengan data contoh sebelum tangkapan layar dipertahankan di `docs/screenshots/`.

## 5a. Implementasi awal (2026-12-01)

Konfigurasi PWA dasar sudah ada di `apps/web`; logo final belum tersedia sehingga ikon masih placeholder.

- `public/manifest.webmanifest`: `display: standalone`, `start_url: /`, ikon 192/512 dan maskable 512.
- `public/icons/`: ikon placeholder monogram "CT" (`#8a3b0c`). **Ganti dengan logo final** sebelum rilis.
- `public/sw.js`: cache-first untuk `/_astro/*` dan aset statis; navigasi HTML selalu jaringan dengan fallback `/offline.html`; `/api/*` dan non-GET tidak pernah di-cache.
- `public/pwa-register.js` mendaftarkan service worker; `Layout.astro` memuat manifest, ikon, dan meta Apple.
- `middleware.ts`: CSP menambah `manifest-src 'self'` dan `worker-src 'self'`.

### UI mobile (diimplementasi sesudahnya, 2026-12-01)

- **Navigasi bawah** (`Footer.astro`): empat tab, `position: fixed` di bawah 840px. Di atas 840px tidak tampil (`hidden max-[839px]:grid`). Desktop footer disembunyikan di mobile.
- **Kartu keranjang** (`MenuBrowser.tsx`, `global.css`): `position: fixed` di atas navigasi; ringkas (tanpa daftar item dan judul); bilah progres menuju minimal porsi; teks status (kurang/lebih/siap); tombol "Lanjut checkout" disabled sampai porsi memenuhi syarat.
- **Padding halaman**: `main` 9rem; `main:has(.cart-bar)` 14rem.
- Kontrak API, handler island, dan nama field form tidak diubah.

Belum termasuk: ikon final, uji perangkat (Android/iOS), dan penyelarasan warna primer (lihat `design-web.md`).

Catatan verifikasi: pengujian di headless Chrome memakai mock API (`/availability`, `/menu`) dan localStorage keranjang; belum diuji dengan data menu asli.

## 6. Verifikasi

```bash
pnpm --filter @catering/web typecheck
pnpm --filter @catering/web lint
pnpm --filter @catering/web build
```

Uji manual:

- Viewport 390px (compact): bar tab bawah tampil, empat tab berfungsi, tab aktif sesuai halaman.
- Viewport 840px ke atas: navigasi bawah hilang, header dan footer tampil.
- Audit "Installable" di Chrome DevTools (Lighthouse) lulus; ikon tampil di Android dan di layar utama iOS.
- Matikan jaringan: halaman shell tampil; `/api/*` tidak dilayani dari cache.
- Alur pesan Pre Order, keranjang, checkout, dan cek pesanan berjalan tanpa perubahan kontrak API.
