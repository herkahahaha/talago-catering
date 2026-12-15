export interface DokuHttpClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImplementation?: typeof fetch;
}

export interface DokuRequestOptions extends Omit<RequestInit, 'signal'> {
  signal?: AbortSignal;
}

export class DokuHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly providerCode?: string,
    readonly requestId?: string,
    readonly providerMessage?: string,
  ) {
    super(message);
    this.name = 'DokuHttpError';
  }
}

/**
 * Small injectable transport boundary. Provider-specific signing and headers
 * are composed by token/payment services, not hidden inside this client.
 */
export class DokuHttpClient {
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;
  private readonly fetchImplementation: typeof fetch;

  constructor(options: DokuHttpClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImplementation = options.fetchImplementation ?? fetch;

    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError('DOKU HTTP timeout harus berupa bilangan positif.');
    }
  }

  async request<T>(
    endpoint: string,
    options: DokuRequestOptions = {},
    context: { requestId?: string } = {},
  ): Promise<T> {
    const url = new URL(endpoint.replace(/^\//, ''), this.baseUrl.href.endsWith('/')
      ? this.baseUrl
      : `${this.baseUrl.href}/`);
    const headers = new Headers(options.headers);
    headers.set('accept', 'application/json');

    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImplementation(url, {
        ...options,
        headers,
        signal,
      });
    } catch {
      if (signal.aborted) {
        throw new DokuHttpError('Request ke DOKU timeout atau dibatalkan.', 0, undefined, context.requestId);
      }
      throw new DokuHttpError('Tidak dapat terhubung ke DOKU.', 0, undefined, context.requestId);
    }

    const responseText = await response.text();
    let responseBody: unknown;
    if (responseText.length > 0) {
      try {
        responseBody = JSON.parse(responseText);
      } catch {
        responseBody = undefined;
      }
    }

    if (!response.ok) {
      const body = typeof responseBody === 'object' && responseBody !== null
        ? responseBody as Record<string, unknown>
        : {};
      const providerCode = [body.responseCode, body.errorCode, body.code]
        .find((value): value is string | number => typeof value === 'string' || typeof value === 'number');
      const providerMessage = typeof body.responseMessage === 'string'
        ? body.responseMessage.replace(/[\\r\\n\\t]+/g, ' ').trim().slice(0, 256)
        : undefined;
      throw new DokuHttpError(
        `DOKU merespons HTTP ${response.status}.`,
        response.status,
        providerCode === undefined ? undefined : String(providerCode),
        context.requestId,
        providerMessage,
      );
    }

    if (responseText.length === 0) return undefined as T;
    if (responseBody === undefined) {
      throw new DokuHttpError('Response DOKU bukan JSON yang valid.', response.status, undefined, context.requestId);
    }
    return responseBody as T;
  }
}
