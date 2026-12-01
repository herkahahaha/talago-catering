// Daftarkan service worker storefront (ADR 0006). Gagal diam-diam jika browser tidak mendukung.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}
