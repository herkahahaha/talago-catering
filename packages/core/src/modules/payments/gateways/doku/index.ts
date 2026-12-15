import { randomInt } from 'node:crypto';
import { AppError } from '../../../../lib/ids';
import type { PaymentGateway, ChargeInput, ChargeResult } from '../types';
import { getDokuConfig, type DokuConfig } from './config';
import { DokuHttpClient } from './client';
import { buildDokuQrisRequest, DOKU_QRIS_CREATE_ENDPOINT, normalizeDokuQrisResponse } from './payment';
import type { DokuQrisResponse } from './payment';
import { createTransactionSignature, serializeDokuRequestBody } from './signature';
import { DokuTokenProvider } from './token';

export interface DokuPaymentGatewayOptions {
  config?: DokuConfig;
  fetchImplementation?: typeof fetch;
  now?: () => Date;
  createExternalId?: () => string;
}

export class DokuPaymentGateway implements PaymentGateway {
  readonly name = 'doku';
  readonly capabilities: PaymentGateway['capabilities'];
  private readonly config: DokuConfig;
  private readonly httpClient: DokuHttpClient;
  private readonly tokenProvider: DokuTokenProvider;
  private readonly now: () => Date;
  private readonly createExternalId: () => string;

  constructor(options: DokuPaymentGatewayOptions = {}) {
    this.config = options.config ?? getDokuConfig();
    this.httpClient = new DokuHttpClient({
      baseUrl: this.config.apiBaseUrl,
      ...(options.fetchImplementation ? { fetchImplementation: options.fetchImplementation } : {}),
    });
    this.tokenProvider = new DokuTokenProvider({ config: this.config, httpClient: this.httpClient });
    this.now = options.now ?? (() => new Date());
    this.createExternalId =
      options.createExternalId ?? (() => `${Date.now()}${randomInt(100_000, 999_999)}`);
    this.capabilities = {
      // Do not expose a live method until its notification verification and lifecycle are implemented.
      methods: [],
      supportsRefund: false,
      supportsInquiry: false,
      supportsWebhook: false,
      supportsIdempotency: false,
    };
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    if (input.method !== 'qris' || !this.config.qris) {
      throw new AppError('PAYMENT_ERROR', 'Metode pembayaran DOKU belum dikonfigurasi atau belum didukung.');
    }

    try {
      const timestamp = this.now().toISOString();
      const accessToken = await this.tokenProvider.getAccessToken();
      const body = serializeDokuRequestBody(buildDokuQrisRequest(input, this.config));
      const signature = createTransactionSignature({
        method: 'POST',
        endpoint: DOKU_QRIS_CREATE_ENDPOINT,
        accessToken,
        body,
        timestamp,
        clientSecret: this.config.clientSecret,
      });
      const response = await this.httpClient.request<DokuQrisResponse>(DOKU_QRIS_CREATE_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
          'x-partner-id': this.config.clientId,
          'x-external-id': this.createExternalId(),
          'x-timestamp': timestamp,
          'x-signature': signature,
          'channel-id': this.config.channelId,
        },
        body,
      });

      return normalizeDokuQrisResponse(response, input);
    } catch {
      throw new AppError('PAYMENT_ERROR', 'Gateway DOKU gagal membuat tagihan QRIS.');
    }
  }

  verifyWebhook(_rawBody: string, _signature: string | null): boolean {
    return false;
  }
}
