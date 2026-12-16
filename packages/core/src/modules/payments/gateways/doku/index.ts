import { randomInt } from 'node:crypto';
import { AppError } from '../../../../lib/ids';
import type { PaymentGateway, ChargeInput, ChargeResult, WebhookRequestContext, PaymentNotification, PaymentInquiryInput, PaymentInquiryResult } from '../types';
import { getDokuConfig, type DokuConfig } from './config';
import { DokuHttpClient, DokuHttpError } from './client';
import {
  buildDokuQrisRequest,
  buildDokuVaRequest,
  buildDokuQrisInquiryRequest,
  buildDokuVaStatusRequest,
  DOKU_QRIS_CREATE_ENDPOINT,
  DOKU_QRIS_INQUIRY_ENDPOINT,
  DOKU_VA_CREATE_ENDPOINT,
  DOKU_VA_STATUS_ENDPOINT,
  normalizeDokuQrisResponse,
  normalizeDokuVaResponse,
  normalizeDokuQrisInquiryResponse,
  normalizeDokuVaStatusResponse,
} from './payment';
import type { DokuQrisResponse, DokuVaResponse, DokuQrisInquiryResponse, DokuVaStatusResponse } from './payment';
import { createTransactionSignature, serializeDokuRequestBody } from './signature';
import {
  buildDokuVaPaymentNotificationAcknowledgement,
  normalizeDokuVaPaymentNotification,
  verifyDokuVaNotificationSignature,
} from './notification';
import { DokuTokenProvider } from './token';

function createDokuTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new RangeError('Timestamp DOKU tidak valid.');
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface DokuPaymentGatewayOptions {
  config?: DokuConfig;
  fetchImplementation?: typeof fetch;
  timeoutMs?: number;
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
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    this.tokenProvider = new DokuTokenProvider({ config: this.config, httpClient: this.httpClient });
    this.now = options.now ?? (() => new Date());
    this.createExternalId = options.createExternalId ?? (() => String(Date.now()) + String(randomInt(100_000, 999_999)));
    this.capabilities = {
      methods: ['va', ...(this.config.qris ? (['qris'] as const) : [])],
      supportsRefund: false,
      supportsInquiry: true,
      // Capabilities are gateway-wide; inquiry is available for QRIS and confirmed VA channels.
      supportsWebhook: false, supportsIdempotency: false,
    };
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    if (input.method === 'qris' && !this.config.qris) throw new AppError('PAYMENT_ERROR', 'Konfigurasi QRIS DOKU belum lengkap.');
    if (input.method !== 'qris' && input.method !== 'va') throw new AppError('PAYMENT_ERROR', 'Metode pembayaran DOKU belum didukung.');
    let requestSubmitted = false;
    try {
      const endpoint = input.method === 'qris' ? DOKU_QRIS_CREATE_ENDPOINT : DOKU_VA_CREATE_ENDPOINT;
      const request = input.method === 'qris' ? buildDokuQrisRequest(input, this.config) : buildDokuVaRequest(input, this.config);
      const timestamp = createDokuTimestamp(this.now());
      const accessToken = await this.tokenProvider.getAccessToken();
      const body = serializeDokuRequestBody(request);
      const signature = createTransactionSignature({
        method: 'POST', endpoint, accessToken, body, timestamp, clientSecret: this.config.clientSecret,
      });
      // X-EXTERNAL-ID is also our provider-side correlation reference. Keep it
      // attached to sanitized transport errors for operational investigation.
      const requestId = this.createExternalId();
      if (!requestId.trim() || requestId.length > 36) {
        throw new AppError('PAYMENT_ERROR', 'ID korelasi request DOKU tidak valid.');
      }
      requestSubmitted = true;
      const response = await this.httpClient.request<DokuQrisResponse | DokuVaResponse>(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', authorization: 'Bearer ' + accessToken,
          'x-partner-id': this.config.clientId, 'x-external-id': requestId,
          'x-timestamp': timestamp, 'x-signature': signature, 'channel-id': this.config.channelId,
        },
        body,
      }, { requestId });
      const responseCode = response.responseCode;
      if (responseCode && !responseCode.startsWith('200')) {
        throw new AppError(
          'PAYMENT_ERROR',
          'DOKU menolak pembuatan tagihan ' + input.method.toUpperCase() + '.',
          {
            details: {
              providerCode: responseCode,
              outcomeUnknown: responseCode.startsWith('5'),
            },
          },
        );
      }
      return input.method === 'qris'
        ? normalizeDokuQrisResponse(response as DokuQrisResponse, input)
        : normalizeDokuVaResponse(response as DokuVaResponse, input);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof DokuHttpError) {
        throw new AppError(
          'PAYMENT_ERROR',
          'Gateway DOKU gagal membuat tagihan ' + input.method.toUpperCase() + '.',
          {
            cause: error,
            details: {
              requestId: error.requestId,
              providerStatus: error.status,
              ...(error.providerCode ? { providerCode: error.providerCode } : {}),
              ...(error.providerMessage ? { providerMessage: error.providerMessage } : {}),
              outcomeUnknown: requestSubmitted && (
                error.status === 0 ||
                error.status === 409 ||
                error.status >= 500 ||
                (error.status >= 200 && error.status < 300)
              ),
            },
          },
        );
      }
      throw new AppError(
        'PAYMENT_ERROR',
        'Gateway DOKU gagal membuat tagihan ' + input.method.toUpperCase() + '.',
        {
          cause: error,
          details: { outcomeUnknown: requestSubmitted },
        },
      );
    }
  }

  async inquireCharge(input: PaymentInquiryInput): Promise<PaymentInquiryResult> {
    if (input.method === 'va') {
      if (!input.channel) {
        throw new AppError('PAYMENT_ERROR', 'Channel VA wajib untuk Check Status DOKU.');
      }
      try {
        const request = buildDokuVaStatusRequest({
          gatewayRef: input.gatewayRef,
          channel: input.channel,
        }, this.config);
        const timestamp = createDokuTimestamp(this.now());
        const accessToken = await this.tokenProvider.getAccessToken();
        const body = serializeDokuRequestBody(request);
        const signature = createTransactionSignature({
          method: 'POST',
          endpoint: DOKU_VA_STATUS_ENDPOINT,
          accessToken,
          body,
          timestamp,
          clientSecret: this.config.clientSecret,
        });
        const requestId = this.createExternalId();
        if (!requestId.trim() || requestId.length > 36) {
          throw new AppError('PAYMENT_ERROR', 'ID korelasi inquiry DOKU tidak valid.');
        }
        const response = await this.httpClient.request<DokuVaStatusResponse>(DOKU_VA_STATUS_ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + accessToken,
            'x-partner-id': this.config.clientId,
            'x-external-id': requestId,
            'x-timestamp': timestamp,
            'x-signature': signature,
            'channel-id': this.config.channelId,
          },
          body,
        }, { requestId });
        return normalizeDokuVaStatusResponse(response, {
          gatewayRef: input.gatewayRef,
          expectedAmount: input.expectedAmount,
          ...(input.orderNo ? { orderNo: input.orderNo } : {}),
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (error instanceof DokuHttpError) {
          throw new AppError('PAYMENT_ERROR', 'Gateway DOKU gagal memeriksa status VA.', {
            cause: error,
            details: {
              requestId: error.requestId,
              providerStatus: error.status,
              ...(error.providerCode ? { providerCode: error.providerCode } : {}),
              ...(error.providerMessage ? { providerMessage: error.providerMessage } : {}),
            },
          });
        }
        throw new AppError('PAYMENT_ERROR', 'Gateway DOKU gagal memeriksa status VA.', { cause: error });
      }
    }
    if (input.method !== 'qris') {
      throw new AppError('PAYMENT_ERROR', 'Inquiry DOKU hanya tersedia untuk QRIS dan VA.');
    }
    if (!this.config.qris) {
      throw new AppError('PAYMENT_ERROR', 'Konfigurasi QRIS DOKU belum lengkap.');
    }
    try {
      const request = buildDokuQrisInquiryRequest({
        gatewayRef: input.gatewayRef,
        partnerReferenceNo: input.partnerReferenceNo,
        merchantId: this.config.qris.merchantId,
      });
      const timestamp = createDokuTimestamp(this.now());
      const accessToken = await this.tokenProvider.getAccessToken();
      const body = serializeDokuRequestBody(request);
      const signature = createTransactionSignature({
        method: 'POST',
        endpoint: DOKU_QRIS_INQUIRY_ENDPOINT,
        accessToken,
        body,
        timestamp,
        clientSecret: this.config.clientSecret,
      });
      const requestId = this.createExternalId();
      if (!requestId.trim() || requestId.length > 36) {
        throw new AppError('PAYMENT_ERROR', 'ID korelasi inquiry DOKU tidak valid.');
      }
      const response = await this.httpClient.request<DokuQrisInquiryResponse>(DOKU_QRIS_INQUIRY_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + accessToken,
          'x-partner-id': this.config.clientId,
          'x-external-id': requestId,
          'x-timestamp': timestamp,
          'x-signature': signature,
          'channel-id': this.config.channelId,
        },
        body,
      }, { requestId });
      return normalizeDokuQrisInquiryResponse(response, {
        gatewayRef: input.gatewayRef,
        partnerReferenceNo: input.partnerReferenceNo,
        expectedAmount: input.expectedAmount,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof DokuHttpError) {
        throw new AppError('PAYMENT_ERROR', 'Gateway DOKU gagal memeriksa status QRIS.', {
          cause: error,
          details: {
            requestId: error.requestId,
            providerStatus: error.status,
            ...(error.providerCode ? { providerCode: error.providerCode } : {}),
            ...(error.providerMessage ? { providerMessage: error.providerMessage } : {}),
          },
        });
      }
      throw new AppError('PAYMENT_ERROR', 'Gateway DOKU gagal memeriksa status QRIS.', { cause: error });
    }
  }

  verifyWebhook(rawBody: string, signature: string | null, context?: WebhookRequestContext): boolean {
    return verifyDokuVaNotificationSignature(rawBody, signature, context, {
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
    });
  }

  normalizeWebhook(
    rawBody: string,
    _signature: string | null,
    context?: WebhookRequestContext,
  ): PaymentNotification {
    return normalizeDokuVaPaymentNotification(rawBody, context);
  }

  buildWebhookAcknowledgement(rawBody: string): Record<string, unknown> {
    return buildDokuVaPaymentNotificationAcknowledgement(rawBody);
  }
}
