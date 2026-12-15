import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../../src/env';
import { getDokuConfig } from '../../src/modules/payments/gateways/doku/config';

const dokuEnvKeys = [
  'DOKU_API_BASE_URL',
  'DOKU_TOKEN_URL',
  'DOKU_CLIENT_ID',
  'DOKU_CLIENT_SECRET',
  'DOKU_MERCHANT_PRIVATE_KEY',
  'DOKU_QRIS_MERCHANT_ID',
  'DOKU_QRIS_TERMINAL_ID',
  'DOKU_QRIS_POSTAL_CODE',
  'DOKU_VA_BANKS',
  'DOKU_VA_PARTNER_SERVICE_IDS',
  'DOKU_VA_PARTNER_SERVICE_IDS',
] as const;

const originalEnv = new Map(dokuEnvKeys.map((key) => [key, process.env[key]]));

function setBaseDokuEnv(): void {
  process.env.DOKU_API_BASE_URL = 'https://api-sandbox.doku.com';
  process.env.DOKU_CLIENT_ID = 'client-id';
  process.env.DOKU_CLIENT_SECRET = 'client-secret';
  process.env.DOKU_MERCHANT_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\\nfixture\\n-----END PRIVATE KEY-----';
  process.env.DOKU_VA_BANKS = 'bca,bri,mandiri,bsi';
  process.env.DOKU_VA_PARTNER_SERVICE_IDS = 'bca=190089,bri=139256,mandiri=861880,bsi=202020';
  process.env.DOKU_VA_PARTNER_SERVICE_IDS = 'bca=190089,bri=139256,mandiri=861880,bsi=202020';
}

describe('DOKU configuration', () => {
  beforeEach(() => {
    for (const key of dokuEnvKeys) delete process.env[key];
    setBaseDokuEnv();
    resetEnvCache();
  });

  afterEach(() => {
    for (const key of dokuEnvKeys) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCache();
  });

  it('allows VA configuration without QRIS provisioning', () => {
    const config = getDokuConfig();

    expect(config.vaBanks).toEqual(['bca', 'bri', 'mandiri', 'bsi']);
    expect(config.vaPartnerServiceIds).toEqual({ bca: '190089', bri: '139256', mandiri: '861880', bsi: '202020' });
    expect(config.qris).toBeUndefined();
    expect(config.tokenUrl).toBe('https://api-sandbox.doku.com/authorization/v1/access-token/b2b');
    expect(config.channelId).toBe('H2H');
    expect(config.merchantPrivateKey).toContain('\n');
  });

  it('requires common SNAP credentials', () => {
    delete process.env.DOKU_CLIENT_ID;
    resetEnvCache();

    expect(() => getDokuConfig()).toThrow('DOKU_CLIENT_ID');
  });

  it('rejects partial QRIS provisioning', () => {
    process.env.DOKU_QRIS_MERCHANT_ID = 'mall-id';
    resetEnvCache();

    expect(() => getDokuConfig()).toThrow('Konfigurasi QRIS harus diisi lengkap');
  });

  it('includes QRIS only when all merchant values are provided', () => {
    process.env.DOKU_QRIS_MERCHANT_ID = 'mall-id';
    process.env.DOKU_QRIS_TERMINAL_ID = 'terminal-01';
    process.env.DOKU_QRIS_POSTAL_CODE = '12345';
    resetEnvCache();

    expect(getDokuConfig().qris).toEqual({
      merchantId: 'mall-id',
      terminalId: 'terminal-01',
      postalCode: '12345',
      feeType: '1',
    });
  });

  it('rejects unsupported VA bank identifiers', () => {
    process.env.DOKU_VA_BANKS = 'bca,unknown-bank';
    resetEnvCache();

    expect(() => getDokuConfig()).toThrow('Bank VA DOKU tidak didukung: unknown-bank');
  });
});
