import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DokuPaymentGateway } from '../../src/modules/payments/gateways/doku';
import type { DokuConfig } from '../../src/modules/payments/gateways/doku/config';
import { buildDokuQrisRequest, buildDokuVaRequest, buildDokuQrisInquiryRequest, buildDokuVaStatusRequest, normalizeDokuQrisResponse, normalizeDokuVaResponse, normalizeDokuQrisInquiryResponse, normalizeDokuVaStatusResponse, DOKU_QRIS_INQUIRY_ENDPOINT, DOKU_VA_STATUS_ENDPOINT } from '../../src/modules/payments/gateways/doku/payment';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

const config = {
  apiBaseUrl: 'https://api-sandbox.doku.com',
  tokenUrl: 'https://api-sandbox.doku.com/authorization/v1/access-token/b2b',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  merchantPrivateKey: 'test-private-key',
  qris: { merchantId: 'merchant-123', terminalId: 'TERM01', postalCode: '12190', feeType: '1' },
  vaBanks: ['bca', 'bri', 'mandiri', 'bsi'],
  vaMerchantBins: { bca: '190089', bri: '139256', mandiri: '861880', bsi: '202020' },
  channelId: 'H2H',
} satisfies DokuConfig;

const input: ChargeInput = {
  orderId: 'order-123',
  orderNo: 'ORD-123',
  amount: 125000,
  method: 'qris',
  expiresAt: new Date('2026-12-15T10:10:00.000Z'),
  customerName: 'Pelanggan Test',
  idempotencyKey: 'pay-test-123',
};

describe('DOKU QRIS request contract', () => {
  it('builds a SNAP QRIS request with fixed merchant data and two-decimal IDR amount', () => {
    expect(buildDokuQrisRequest(input, config)).toEqual({
      partnerReferenceNo: 'pay-test-123',
      amount: { value: '125000.00', currency: 'IDR' },
      merchantId: 'merchant-123',
      terminalId: 'TERM01',
      validityPeriod: '2026-12-15T10:10:00.000Z',
      additionalInfo: { postalCode: '12190', feeType: '1' },
    });
  });

  it('normalizes QR content and provider reference for payment presentation', () => {
    expect(normalizeDokuQrisResponse({
      responseCode: '2004800',
      referenceNo: 'DOKU-REF-123',
      qrContent: '000201010212...',
    }, input)).toMatchObject({
      gatewayRef: 'DOKU-REF-123',
      reference: '000201010212...',
      payload: { qrPayload: '000201010212...', provider: 'doku' },
    });
  });

  it('rejects non-success responses and incomplete provider payloads', () => {
    expect(() => normalizeDokuQrisResponse({ responseCode: '4004700' }, input)).toThrow();
    expect(() => normalizeDokuQrisResponse({ responseCode: '2004800', referenceNo: 'REF' }, input)).toThrow();
    expect(() => normalizeDokuQrisResponse({ responseCode: '2004800', referenceNo: 'REF', qrContent: 'QR', validityPeriod: 'not-a-date' }, input)).toThrow();
  });

  it('rejects non-QRIS input and oversized partner references', () => {
    expect(() => buildDokuQrisRequest({ ...input, method: 'va' }, config)).toThrow();
    expect(() => buildDokuQrisRequest({ ...input, idempotencyKey: 'x'.repeat(65) }, config)).toThrow();
  });
});

describe('DOKU QRIS inquiry contract', () => {
  const expected = {
    gatewayRef: 'DOKU-QRIS-REF',
    partnerReferenceNo: 'pay-test-123',
    expectedAmount: 125000,
  };

  it('builds the SNAP Query QRIS request with service code 47', () => {
    expect(buildDokuQrisInquiryRequest({
      gatewayRef: expected.gatewayRef,
      partnerReferenceNo: expected.partnerReferenceNo,
      merchantId: config.qris.merchantId,
    })).toEqual({
      originalReferenceNo: 'DOKU-QRIS-REF',
      originalPartnerReferenceNo: 'pay-test-123',
      serviceCode: '47',
      merchantId: 'merchant-123',
    });
  });

  it('maps documented QRIS transaction statuses and validates successful amount', () => {
    const response = {
      responseCode: '2005100',
      originalReferenceNo: expected.gatewayRef,
      originalPartnerReferenceNo: expected.partnerReferenceNo,
      serviceCode: '47',
      latestTransactionStatus: '00',
      transactionStatusDesc: 'Success',
      paidTime: '2026-12-15T10:05:00+07:00',
      amount: { value: '125000.00', currency: 'IDR' },
    };
    expect(normalizeDokuQrisInquiryResponse(response, expected)).toEqual({
      status: 'settled',
      amount: 125000,
      paidAt: '2026-12-15T03:05:00.000Z',
    });
    expect(normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '03', amount: undefined, paidTime: undefined,
    }, expected)).toEqual({ status: 'pending' });
    expect(normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '04',
    }, expected).status).toBe('refunded');
    expect(normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '05',
    }, expected).status).toBe('cancelled');
    expect(normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '06',
    }, expected).status).toBe('failed');
    expect(normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '07', amount: undefined, paidTime: undefined,
    }, expected).status).toBe('not_found');
  });

  it('fails closed on mismatched reference, amount, currency, unknown status, and invalid paid time', () => {
    const response = {
      responseCode: '2005100',
      originalReferenceNo: expected.gatewayRef,
      originalPartnerReferenceNo: expected.partnerReferenceNo,
      serviceCode: '47',
      latestTransactionStatus: '00',
      paidTime: '2026-12-15T10:05:00+07:00',
      amount: { value: '125000.00', currency: 'IDR' },
    };
    expect(() => normalizeDokuQrisInquiryResponse({
      ...response, originalReferenceNo: 'OTHER',
    }, expected)).toThrow();
    expect(() => normalizeDokuQrisInquiryResponse({
      ...response, amount: { value: '125001.00', currency: 'IDR' },
    }, expected)).toThrow();
    expect(() => normalizeDokuQrisInquiryResponse({
      ...response, amount: { value: '125000.00', currency: 'USD' },
    }, expected)).toThrow();
    expect(() => normalizeDokuQrisInquiryResponse({
      ...response, latestTransactionStatus: '99',
    }, expected)).toThrow();
    expect(() => normalizeDokuQrisInquiryResponse({
      ...response, paidTime: 'invalid',
    }, expected)).toThrow();
  });
});

describe('DOKU VA Check Status contract', () => {
  const gatewayRef = '190089123456789012345678';
  const partnerServiceId = '   19008';
  const customerNo = gatewayRef.slice(5);
  const expected = { gatewayRef, expectedAmount: 125000, orderNo: 'ORD-VA-123' };
  const paidResponse = {
    responseCode: '2002600',
    responseMessage: 'Successful',
    virtualAccountData: {
      paymentFlagReason: { english: 'Success', indonesia: 'Sukses' },
      partnerServiceId,
      customerNo,
      virtualAccountNo: partnerServiceId + customerNo,
      paymentRequestId: 'PAY-REQ-1',
      paidAmount: { value: '125000.00', currency: 'IDR' },
      trxDateTime: '2026-12-16T10:05:00+07:00',
    },
    additionalInfo: { trxId: 'ORD-VA-123', acquirer: { id: 'BCA' } },
  };

  it('builds a signed Check Status request from the stored VA number', () => {
    expect(buildDokuVaStatusRequest({ gatewayRef, channel: 'bca' }, config)).toEqual({
      partnerServiceId,
      customerNo,
      virtualAccountNo: partnerServiceId + customerNo,
      additionalInfo: { channel: 'VIRTUAL_ACCOUNT_BCA' },
    });
  });

  it('maps only a verified Success response to a settled event', () => {
    expect(normalizeDokuVaStatusResponse(paidResponse, expected)).toEqual({
      status: 'settled',
      amount: 125000,
      paidAt: '2026-12-16T03:05:00.000Z',
    });
    expect(normalizeDokuVaStatusResponse({
      ...paidResponse,
      virtualAccountData: { ...paidResponse.virtualAccountData, paymentFlagReason: { english: 'Pending' } },
    }, expected)).toEqual({ status: 'pending' });
  });

  it('fails closed on mismatched VA, order, amount, currency, or invalid paid time', () => {
    expect(() => normalizeDokuVaStatusResponse({
      ...paidResponse,
      virtualAccountData: { ...paidResponse.virtualAccountData, virtualAccountNo: '   190089000000000000000' },
    }, expected)).toThrow();
    expect(() => normalizeDokuVaStatusResponse({
      ...paidResponse, additionalInfo: { trxId: 'OTHER' },
    }, expected)).toThrow();
    expect(() => normalizeDokuVaStatusResponse({
      ...paidResponse,
      virtualAccountData: { ...paidResponse.virtualAccountData, paidAmount: { value: '125001.00', currency: 'IDR' } },
    }, expected)).toThrow();
    expect(() => normalizeDokuVaStatusResponse({
      ...paidResponse,
      virtualAccountData: { ...paidResponse.virtualAccountData, paidAmount: { value: '125000.00', currency: 'USD' } },
    }, expected)).toThrow();
    expect(() => normalizeDokuVaStatusResponse({
      ...paidResponse,
      virtualAccountData: { ...paidResponse.virtualAccountData, trxDateTime: 'invalid' },
    }, expected)).toThrow();
  });
});

describe('DOKU VA DGPC request contract', () => {
  it.each([
    ['bca', 'VIRTUAL_ACCOUNT_BCA'],
    ['bri', 'VIRTUAL_ACCOUNT_BRI'],
    ['mandiri', 'VIRTUAL_ACCOUNT_BANK_MANDIRI'],
    ['bsi', 'VIRTUAL_ACCOUNT_BSI'],
  ] as const)('builds a closed-amount %s request using its DGPC BIN', (bank, dokuChannel) => {
    const vaInput: ChargeInput = { ...input, method: 'va', channel: bank, orderNo: 'ORD-VA-123' };
    const request = buildDokuVaRequest(vaInput, config);
    const merchantBin = config.vaMerchantBins[bank];
    const partnerServiceId = bank === 'bsi' ? '2020' : merchantBin.slice(0, -1);
    const customerNo = bank === 'bsi' ? '20' : merchantBin.slice(-1);
    expect(request.partnerServiceId).toBe(partnerServiceId.padStart(8, ' '));
    expect(request.customerNo).toBe(customerNo);
    expect(request.virtualAccountNo).toBe(request.partnerServiceId + customerNo);
    expect(request).toMatchObject({
      virtualAccountName: 'Pelanggan Test', trxId: 'ORD-VA-123',
      totalAmount: { value: '125000.00', currency: 'IDR' },
      additionalInfo: { channel: dokuChannel }, virtualAccountTrxType: 'C',
      expiredDate: '2026-12-15T17:10:00+07:00',
    });
  });

  it('normalizes the VA number and expiry', () => {
    const vaInput: ChargeInput = { ...input, method: 'va', channel: 'bca' };
    expect(normalizeDokuVaResponse({
      responseCode: '2002700',
      virtualAccountData: {
        virtualAccountNo: '  190089123456789012345678',
        expiredDate: '2026-12-15T10:10:00.000Z',
        additionalInfo: { channel: 'VIRTUAL_ACCOUNT_BCA' },
      },
    }, vaInput)).toMatchObject({
      gatewayRef: '190089123456789012345678',
      reference: '190089123456789012345678',
      payload: { provider: 'doku', channel: 'VIRTUAL_ACCOUNT_BCA' },
    });
  });

  it('rejects missing bank, disabled bank, and invalid BIN', () => {
    const vaInput: ChargeInput = { ...input, method: 'va', channel: 'bca' };
    expect(() => buildDokuVaRequest({ ...vaInput, channel: undefined }, config)).toThrow();
    expect(() => buildDokuVaRequest(vaInput, { ...config, vaBanks: ['bri'] })).toThrow();
    expect(() => buildDokuVaRequest(vaInput, {
      ...config, vaMerchantBins: { ...config.vaMerchantBins, bca: 'not-a-bin' },
    })).toThrow();
  });
});

describe('DOKU QRIS adapter transport', () => {
  it('requests a B2B token then sends a signed SNAP QRIS request', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000001',
      fetchImplementation: async (request, init = {}) => {
        const url = String(request);
        calls.push({ url, init });
        if (url.endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '2004800',
          referenceNo: 'DOKU-QRIS-REF',
          partnerReferenceNo: 'pay-test-123',
          qrContent: '000201010212...',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const charge = await gateway.createCharge(input);

    expect(gateway.capabilities.methods).toEqual(['va', 'qris']);
    expect(charge.gatewayRef).toBe('DOKU-QRIS-REF');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://api-sandbox.doku.com/snap-adapter/b2b/v1.0/qr/qr-mpm-generate');
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-token-test');
    expect(headers.get('x-partner-id')).toBe('client-id');
    expect(headers.get('x-external-id')).toBe('202612151000000001');
    expect(headers.get('x-timestamp')).toBe('2026-12-15T10:00:00Z');
    expect(headers.get('x-signature')).toBeTruthy();
    expect(headers.get('channel-id')).toBe('H2H');
    expect(JSON.parse(String(calls[1]?.init.body))).toMatchObject({
      partnerReferenceNo: 'pay-test-123',
      amount: { value: '125000.00', currency: 'IDR' },
    });
  });
});


describe('DOKU QRIS inquiry adapter transport', () => {
  it('requests a B2B token then sends a signed QRIS inquiry request', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000003',
      fetchImplementation: async (request, init = {}) => {
        const url = String(request);
        calls.push({ url, init });
        if (url.endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '2005100',
          originalReferenceNo: 'DOKU-QRIS-REF',
          originalPartnerReferenceNo: 'pay-test-123',
          serviceCode: '47',
          latestTransactionStatus: '00',
          paidTime: '2026-12-15T10:05:00+07:00',
          amount: { value: '125000.00', currency: 'IDR' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const result = await gateway.inquireCharge!({
      method: 'qris',
      gatewayRef: 'DOKU-QRIS-REF',
      partnerReferenceNo: 'pay-test-123',
      expectedAmount: 125000,
    });

    expect(result).toEqual({
      status: 'settled',
      amount: 125000,
      paidAt: '2026-12-15T03:05:00.000Z',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://api-sandbox.doku.com' + DOKU_QRIS_INQUIRY_ENDPOINT);
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-token-test');
    expect(headers.get('x-partner-id')).toBe('client-id');
    expect(headers.get('x-external-id')).toBe('202612151000000003');
    expect(headers.get('x-signature')).toBeTruthy();
    expect(headers.get('channel-id')).toBe('H2H');
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      originalReferenceNo: 'DOKU-QRIS-REF',
      originalPartnerReferenceNo: 'pay-test-123',
      serviceCode: '47',
      merchantId: 'merchant-123',
    });
  });

  it('requests a B2B token then sends a signed Check Status VA request', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const gatewayRef = '190089123456789012345678';
    const partnerServiceId = '   19008';
    const customerNo = gatewayRef.slice(5);
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-16T03:00:00.000Z'),
      createExternalId: () => '202612161000000007',
      fetchImplementation: async (request, init = {}) => {
        const url = String(request);
        calls.push({ url, init });
        if (url.endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '2002600',
          virtualAccountData: {
            paymentFlagReason: { english: 'Success' },
            virtualAccountNo: partnerServiceId + customerNo,
            paymentRequestId: 'PAY-REQ-1',
            paidAmount: { value: '125000.00', currency: 'IDR' },
            trxDateTime: '2026-12-16T10:05:00+07:00',
          },
          additionalInfo: { trxId: 'ORD-VA-123' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const result = await gateway.inquireCharge!({
      method: 'va',
      gatewayRef,
      partnerReferenceNo: 'ORD-VA-123',
      expectedAmount: 125000,
      channel: 'bca',
      orderNo: 'ORD-VA-123',
    });

    expect(result).toEqual({ status: 'settled', amount: 125000, paidAt: '2026-12-16T03:05:00.000Z' });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://api-sandbox.doku.com' + DOKU_VA_STATUS_ENDPOINT);
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-token-test');
    expect(headers.get('x-external-id')).toBe('202612161000000007');
    expect(headers.get('x-signature')).toBeTruthy();
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      partnerServiceId,
      customerNo,
      virtualAccountNo: partnerServiceId + customerNo,
      additionalInfo: { channel: 'VIRTUAL_ACCOUNT_BCA' },
    });
  });
});

describe('DOKU ambiguous create outcomes', () => {
  it('keeps an explicit DOKU 4xx response classified as a definite rejection', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000005',
      fetchImplementation: async (request) => {
        if (String(request).endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '4004700',
          responseMessage: 'Invalid request',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    await expect(gateway.createCharge(input)).rejects.toMatchObject({
      code: 'PAYMENT_ERROR',
      details: { providerCode: '4004700', outcomeUnknown: false },
    });
  });

  it('marks a transport timeout as unknown instead of a definite provider rejection', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000004',
      fetchImplementation: async (request) => {
        if (String(request).endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('socket timeout');
      },
    });

    await expect(gateway.createCharge(input)).rejects.toMatchObject({
      code: 'PAYMENT_ERROR',
      details: { providerStatus: 0, outcomeUnknown: true },
    });
  });
});

describe('DOKU VA adapter transport', () => {
  it('requests a B2B token then sends a signed SNAP VA DGPC request', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const vaInput: ChargeInput = { ...input, method: 'va', channel: 'bca', orderNo: 'ORD-VA-123' };
    const gateway = new DokuPaymentGateway({
      config: { ...config, merchantPrivateKey: privateKey },
      now: () => new Date('2026-12-15T10:00:00.000Z'),
      createExternalId: () => '202612151000000002',
      fetchImplementation: async (request, init = {}) => {
        const url = String(request);
        calls.push({ url, init });
        if (url.endsWith('/authorization/v1/access-token/b2b')) {
          return new Response(JSON.stringify({ accessToken: 'access-token-test', expiresIn: 900 }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          responseCode: '2002700',
          virtualAccountData: {
            partnerServiceId: '  190089',
            customerNo: '12345678901234567890',
            virtualAccountNo: '  19008912345678901234567890',
            virtualAccountName: 'Pelanggan Test',
            trxId: 'ORD-VA-123',
            totalAmount: { value: '125000.00', currency: 'IDR' },
            virtualAccountTrxType: 'C',
            expiredDate: '2026-12-15T10:10:00.000Z',
            additionalInfo: { channel: 'VIRTUAL_ACCOUNT_BCA' },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const charge = await gateway.createCharge(vaInput);

    expect(gateway.capabilities.methods).toEqual(['va', 'qris']);
    expect(charge.gatewayRef).toBe('19008912345678901234567890');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://api-sandbox.doku.com/virtual-accounts/bi-snap-va/v1.1/transfer-va/create-va');
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-token-test');
    expect(headers.get('x-partner-id')).toBe('client-id');
    expect(headers.get('x-external-id')).toBe('202612151000000002');
    expect(headers.get('x-signature')).toBeTruthy();
    expect(headers.get('channel-id')).toBe('H2H');
    expect(JSON.parse(String(calls[1]?.init.body))).toMatchObject({
      partnerServiceId: '   19008',
      customerNo: '9',
      virtualAccountNo: '   190089',
      totalAmount: { value: '125000.00', currency: 'IDR' },
      additionalInfo: { channel: 'VIRTUAL_ACCOUNT_BCA' },
      virtualAccountTrxType: 'C',
    });
  });
});
