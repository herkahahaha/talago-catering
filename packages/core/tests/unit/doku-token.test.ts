import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DokuHttpClient } from '../../../src/modules/payments/gateways/doku/client';
import { DokuTokenProvider } from '../../../src/modules/payments/gateways/doku/token';

function createKeyPair(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return pair;
}

describe('DokuTokenProvider', () => {
  it('requests and caches an access token before expiry', async () => {
    const { privateKey } = createKeyPair();
    let now = Date.parse('2026-12-15T03:00:00.000Z');
    const fetchImplementation = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"accessToken":"token-123","tokenType":"Bearer","expiresIn":900}', { status: 200 }),
    );
    const client = new DokuHttpClient({
      baseUrl: 'https://api-sandbox.doku.com',
      fetchImplementation,
    });
    const provider = new DokuTokenProvider({
      config: {
        clientId: 'client-id',
        merchantPrivateKey: privateKey,
        tokenUrl: 'https://api-sandbox.doku.com/authorization/v1/access-token/b2b',
      },
      httpClient: client,
      now: () => now,
      createTimestamp: () => '2026-12-15T03:00:00.000Z',
    });

    await expect(provider.getAccessToken()).resolves.toBe('token-123');
    await expect(provider.getAccessToken()).resolves.toBe('token-123');
    expect(fetchImplementation).toHaveBeenCalledOnce();

    now += 871_000;
    fetchImplementation.mockResolvedValueOnce(
      new Response('{"accessToken":"token-456","expiresIn":900}', { status: 200 }),
    );
    await expect(provider.getAccessToken()).resolves.toBe('token-456');
    expect(fetchImplementation).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent token requests', async () => {
    const { privateKey } = createKeyPair();
    let resolveResponse!: (response: Response) => void;
    const fetchImplementation = vi.fn<typeof fetch>().mockImplementation(
      () => new Promise((resolve) => { resolveResponse = resolve; }),
    );
    const provider = new DokuTokenProvider({
      config: {
        clientId: 'client-id',
        merchantPrivateKey: privateKey,
        tokenUrl: 'https://api-sandbox.doku.com/authorization/v1/access-token/b2b',
      },
      httpClient: new DokuHttpClient({
        baseUrl: 'https://api-sandbox.doku.com',
        fetchImplementation,
      }),
      createTimestamp: () => '2026-12-15T03:00:00.000Z',
    });

    const first = provider.getAccessToken();
    const second = provider.getAccessToken();
    expect(fetchImplementation).toHaveBeenCalledOnce();
    resolveResponse(new Response('{"accessToken":"shared-token","expiresIn":900}', { status: 200 }));

    await expect(Promise.all([first, second])).resolves.toEqual(['shared-token', 'shared-token']);
  });

  it('rejects malformed token responses', async () => {
    const { privateKey } = createKeyPair();
    const provider = new DokuTokenProvider({
      config: {
        clientId: 'client-id',
        merchantPrivateKey: privateKey,
        tokenUrl: 'https://api-sandbox.doku.com/authorization/v1/access-token/b2b',
      },
      httpClient: new DokuHttpClient({
        baseUrl: 'https://api-sandbox.doku.com',
        fetchImplementation: vi.fn<typeof fetch>().mockResolvedValue(
          new Response('{"accessToken":"","expiresIn":0}', { status: 200 }),
        ),
      }),
    });

    await expect(provider.getAccessToken()).rejects.toThrow('Response access token DOKU tidak valid');
  });
});
