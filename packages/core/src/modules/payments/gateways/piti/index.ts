import { AppError } from '../../../../lib/ids';
import type {
  ChargeInput,
  ChargeResult,
  PaymentGateway,
  PaymentGatewayCapabilities,
  PaymentInquiryInput,
  PaymentInquiryResult,
  PaymentNotification,
  RenewChargeInput,
  WebhookRequestContext,
} from '../types';
import type { PitiConfig } from './config';
import { normalizePitiPaymentEvent } from './notification';
import {
  buildPitiCreatePaymentRequest,
  buildPitiPaymentPath,
  buildPitiRenewQrPath,
  normalizePitiCreatePaymentResponse,
  normalizePitiInquiryResponse,
  normalizePitiRenewResponse,
  PITI_CREATE_PAYMENT_PATH,
} from './payment';
import { verifyPitiWebhookSignature } from './signature';

export { parsePitiConfig, type PitiConfig, type PitiConfigSource } from './config';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface PitiPaymentGatewayOptions {
  config: PitiConfig;
  fetchImplementation?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

/**
 * Adapter Piti untuk QRIS dan Virtual Account.
 *
 * Adapter tidak mengakses database dan tidak mengubah state order. Retry create
 * tidak dilakukan di sini; pemulihan dilakukan oleh outbox (ADR 0009) dengan
 * `Idempotency-Key` yang sama, karena Piti mendukung idempotensi.
 *
 * `renewCharge` memperbarui QR QRIS pada payment yang sama. `inquireCharge` memakai
 * `GET /v1/payments/{id}`. `cancelCharge` belum tersedia karena Piti belum
 * memiliki endpoint pembatalan yang diverifikasi.
 */
export class PitiPaymentGateway implements PaymentGateway {
  readonly name = 'piti';
  readonly capabilities: PaymentGatewayCapabilities;
  private readonly config: PitiConfig;
  private readonly fetchImplementation: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(options: PitiPaymentGatewayOptions) {
    this.config = options.config;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.capabilities = {
      methods: this.config.vaBanks.length > 0 ? ['qris', 'va'] : ['qris'],
      supportsRefund: false,
      supportsInquiry: true,
      supportsWebhook: true,
      supportsIdempotency: true,
    };
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.idempotencyKey?.trim()) {
      throw new AppError('PAYMENT_ERROR', 'Idempotency key wajib untuk membuat tagihan Piti.');
    }
    // Validasi seluruhnya dilakukan sebelum request keluar ke jaringan.
    const body = buildPitiCreatePaymentRequest(input, this.config, this.now());
    const json = await this.post(PITI_CREATE_PAYMENT_PATH, {
      body,
      idempotencyKey: input.idempotencyKey.trim(),
    });
    return normalizePitiCreatePaymentResponse(json, input, body.reference);
  }

  /**
   * Menanyakan status tagihan dengan `GET /v1/payments/{id}`. Dipakai worker
   * rekonsiliasi untuk tagihan yang notifikasinya tidak sampai. Struktur respons
   * diasumsikan sama dengan respons create; divalidasi ketat, dan gagal tertutup
   * jika tidak cocok.
   */
  async inquireCharge(input: PaymentInquiryInput): Promise<PaymentInquiryResult> {
    if (input.method !== 'qris' && input.method !== 'va') {
      throw new AppError('PAYMENT_ERROR', 'Metode inquiry Piti belum didukung.');
    }
    const { status, json } = await this.send('GET', buildPitiPaymentPath(input.gatewayRef));
    if (status === 404) return { status: 'not_found' };
    if (status < 200 || status >= 300) throw mapPitiHttpError(status, json);
    return normalizePitiInquiryResponse(json, {
      gatewayRef: input.gatewayRef,
      method: input.method,
      expectedAmount: input.expectedAmount,
    });
  }

  async renewCharge(input: RenewChargeInput): Promise<ChargeResult> {
    // Renew tidak memakai Idempotency-Key. Piti menjadikannya aman untuk diulang.
    const json = await this.post(buildPitiRenewQrPath(input.gatewayRef));
    return normalizePitiRenewResponse(json, input);
  }

  verifyWebhook(rawBody: string, signature: string | null, _context?: WebhookRequestContext): boolean {
    return verifyPitiWebhookSignature({
      rawBody,
      header: signature,
      secret: this.config.webhookSecret,
      nowMs: this.now().getTime(),
    });
  }

  normalizeWebhook(
    rawBody: string,
    _signature: string | null,
    _context?: WebhookRequestContext,
  ): PaymentNotification | null {
    return normalizePitiPaymentEvent(rawBody);
  }

  private async post(
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<unknown> {
    const { status, json } = await this.send('POST', path, options);
    if (status < 200 || status >= 300) throw mapPitiHttpError(status, json);
    return json;
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchImplementation(`${this.config.apiBaseUrl}${path}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Outcome belum diketahui. Pemulihan lewat outbox dengan key yang sama.
      // Untuk GET, pemanggil worker akan mencoba lagi pada siklus berikutnya.
      throw new AppError(
        'PAYMENT_ERROR',
        'Permintaan tagihan ke Piti gagal atau melewati batas waktu. Status akan direkonsiliasi.',
      );
    }

    const json: unknown = await response.json().catch(() => null);
    return { status: response.status, json };
  }
}

function mapPitiHttpError(status: number, json: unknown): AppError {
  const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
  // Hanya kode berbentuk snake_case yang ditampilkan; nilai lain disembunyikan.
  const safeCode = typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : null;

  if (safeCode === 'payment_unavailable') {
    return new AppError('PAYMENT_ERROR', 'Piti belum dapat membuat tagihan. Belum ada dana yang ditagihkan.');
  }
  return new AppError(
    'PAYMENT_ERROR',
    `Piti menolak permintaan tagihan (HTTP ${status}${safeCode ? `: ${safeCode}` : ''}).`,
  );
}
