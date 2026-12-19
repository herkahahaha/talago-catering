// Browser memakai proxy /api se-origin bila PUBLIC_API_URL kosong (default di development),
// sehingga cookie sesi selalu first-party untuk localhost maupun 127.0.0.1.
// Saat SSR (tidak ada window), pakai alamat API absolut langsung.
const BROWSER_ROOT = (import.meta.env.PUBLIC_API_URL || '').replace(/\/$/, '');
const SERVER_ROOT = (
  (typeof process !== 'undefined' && process.env.API_BASE_URL) ||
  import.meta.env.API_BASE_URL ||
  'http://127.0.0.1:3000'
).replace(/\/$/, '');
const API_ROOT = typeof window === 'undefined' ? SERVER_ROOT : BROWSER_ROOT;
const API_PREFIX = API_ROOT ? `${API_ROOT}/api/v1` : '/api/v1';

export class ClientError extends Error {
  code: string;
  hint?: string;
  status: number;

  constructor(status: number, code: string, message: string, hint?: string) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
    this.status = status;
    this.hint = hint;
  }
}

interface Envelope<T> {
  data?: T;
  error?: { code: string; message: string; hint?: string; details?: Record<string, unknown> };
  requestId?: string;
}

/** Batas waktu permintaan agar island tidak terjebak di status "mengirim". */
const REQUEST_TIMEOUT_MS = 20_000;

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json');

  const controller = new AbortController();
  const timedOut = () => controller.abort();
  const timeout = setTimeout(timedOut, REQUEST_TIMEOUT_MS);
  const callerSignal = init.signal ?? null;
  const onCallerAbort = () => controller.abort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      ...init,
      headers,
      credentials: 'include',
      signal: controller.signal,
    });
  } catch {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw new ClientError(
        0,
        'TIMEOUT',
        'Permintaan terlalu lama mendapat jawaban.',
        'Permintaan mungkin sudah tercatat. Periksa halaman penawaran atau hubungi dapur sebelum mengirim ulang.',
      );
    }
    throw new ClientError(0, 'NETWORK_ERROR', 'Tidak dapat menghubungi server. Periksa koneksi Anda.');
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }

  const payload = (await response.json().catch(() => null)) as Envelope<T> | null;
  if (!response.ok || payload?.error) {
    throw new ClientError(
      response.status,
      payload?.error?.code ?? 'INTERNAL_ERROR',
      payload?.error?.message ?? 'Permintaan gagal.',
      payload?.error?.hint,
    );
  }
  return payload!.data as T;
}

export { API_ROOT };
