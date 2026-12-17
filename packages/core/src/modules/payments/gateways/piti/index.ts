import { AppError } from '../../../../lib/ids';
import type {
  ChargeInput,
  ChargeResult,
  PaymentGateway,
  PaymentGatewayCapabilities,
  PaymentNotification,
  WebhookRequestContext,
} from '../types';
import type { PitiConfig } from './config';
import { normalizePitiPaymentEvent } from './notification';
import {
  buildPitiCreatePaymentRequest,
  normalizePitiCreatePaymentResponse,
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
 * Belum diimplementasikan: `inquireCharge` (endpoint check untuk QRIS belum
 * diverifikasi di sandbox) dan `cancelCharge` (tidak ada endpoint cancel).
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
      supportsInquiry: false,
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
    const json = await this.post(PITI_CREATE_PAYMENT_PATH, body, input.idempotencyKey.trim());
    return normalizePitiCreatePaymentResponse(json, input, body.reference);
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
  ): PaymentNotification {
    return normalizePitiPaymentEvent(rawBody);
  }

  private async post(path: string, body: unknown, idempotencyKey: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImplementation(`${this.config.apiBaseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Outcome belum diketahui. Pemulihan lewat outbox dengan key yang sama.
      throw new AppError(
        'PAYMENT_ERROR',
        'Permintaan tagihan ke Piti gagal atau melewati batas waktu. Status akan direkonsiliasi.',
      );
    }

    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) throw mapPitiHttpError(response.status, json);
    return json;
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
