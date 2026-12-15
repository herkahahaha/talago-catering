import { describe, expect, it, vi } from 'vitest';
import { DokuHttpClient, DokuHttpError } from '../../src/modules/payments/gateways/doku/client';

describe('DokuHttpClient', () => {
  it('sends requests through the injected fetch implementation', async () => {
    const fetchImplementation = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"responseCode":"成功"}', { status: 200 }),
    );
    const client = new DokuHttpClient({
      baseUrl: 'https://api-sandbox.doku.com',
      fetchImplementation,
    });

    await expect(client.request('/snap-adapter/test', {
      method: 'POST',
      headers: { 'x-client-key': 'client-id' },
      body: '{}',
    })).resolves.toEqual({ responseCode: '成功' });

    expect(fetchImplementation).toHaveBeenCalledOnce();
    const [url, init] = fetchImplementation.mock.calls[0]!;
    expect(String(url)).toBe('https://api-sandbox.doku.com/snap-adapter/test');
    expect(new Headers(init?.headers).get('accept')).toBe('application/json');
    expect(init?.method).toBe('POST');
  });

  it('maps provider errors without exposing the response body', async () => {
    const fetchImplementation = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"responseCode":"4000001","responseMessage":"Unauthorized Signature","secret":"do-not-leak"}', { status: 400 }),
    );
    const client = new DokuHttpClient({
      baseUrl: 'https://api-sandbox.doku.com',
      fetchImplementation,
    });

    const request = client.request('/snap-adapter/test', {}, { requestId: 'doku-request-123' });
    await expect(request).rejects.toMatchObject({
      name: 'DokuHttpError',
      status: 400,
      providerCode: '4000001',
      providerMessage: 'Unauthorized Signature',
      requestId: 'doku-request-123',
    });
    await expect(request).rejects.not.toThrow('do-not-leak');
  });

  it('rejects non-JSON successful responses', async () => {
    const client = new DokuHttpClient({
      baseUrl: 'https://api-sandbox.doku.com',
      fetchImplementation: vi.fn<typeof fetch>().mockResolvedValue(
        new Response('not-json', { status: 200 }),
      ),
    });

    await expect(client.request('/snap-adapter/test')).rejects.toBeInstanceOf(DokuHttpError);
  });

  it('validates timeout configuration', () => {
    expect(() => new DokuHttpClient({
      baseUrl: 'https://api-sandbox.doku.com',
      timeoutMs: 0,
    })).toThrow(RangeError);
  });
});
