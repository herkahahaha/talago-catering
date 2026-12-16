import type { DokuConfig } from './config';
import { DokuHttpClient } from './client';
import { createB2BTokenSignature, serializeDokuRequestBody } from './signature';

interface DokuTokenResponse {
  accessToken: string;
  tokenType?: string;
  expiresIn: number;
}

export interface DokuTokenProviderOptions {
  config: Pick<DokuConfig, 'clientId' | 'merchantPrivateKey' | 'tokenUrl'>;
  httpClient: DokuHttpClient;
  now?: () => number;
  createTimestamp?: () => string;
  expirySafetyWindowMs?: number;
}

export class DokuTokenProvider {
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private pendingRequest: Promise<string> | null = null;
  private readonly now: () => number;
  private readonly createTimestamp: () => string;
  private readonly expirySafetyWindowMs: number;

  constructor(private readonly options: DokuTokenProviderOptions) {
    this.now = options.now ?? Date.now;
    this.createTimestamp = options.createTimestamp ?? (() => new Date(this.now()).toISOString());
    this.expirySafetyWindowMs = options.expirySafetyWindowMs ?? 30_000;
  }

  async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - this.expirySafetyWindowMs > this.now()) {
      return this.cachedToken.value;
    }

    if (this.pendingRequest) return this.pendingRequest;

    this.pendingRequest = this.requestAccessToken();
    try {
      return await this.pendingRequest;
    } finally {
      this.pendingRequest = null;
    }
  }

  private async requestAccessToken(): Promise<string> {
    const timestamp = this.createTimestamp();
    const signature = createB2BTokenSignature({
      clientId: this.options.config.clientId,
      timestamp,
      merchantPrivateKey: this.options.config.merchantPrivateKey,
    });
    const body = serializeDokuRequestBody({ grantType: 'client_credentials' });

    const response = await this.options.httpClient.request<DokuTokenResponse>(
      this.options.config.tokenUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-key': this.options.config.clientId,
          'x-timestamp': timestamp,
          'x-signature': signature,
        },
        body,
      },
    );

    if (
      typeof response.accessToken !== 'string' ||
      response.accessToken.length === 0 ||
      !Number.isFinite(response.expiresIn) ||
      response.expiresIn <= 0
    ) {
      throw new Error('Response access token DOKU tidak valid.');
    }

    this.cachedToken = {
      value: response.accessToken,
      expiresAt: this.now() + response.expiresIn * 1_000,
    };
    return response.accessToken;
  }
}
