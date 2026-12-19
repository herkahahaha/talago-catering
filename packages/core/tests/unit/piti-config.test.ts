import { describe, expect, it } from 'vitest';
import { parsePitiConfig } from '../../src/modules/payments/gateways/piti/config';

const valid = {
  PITI_API_KEY: 'lbp_test_abc123',
  PITI_WEBHOOK_SECRET: 'whsec_test_secret_123',
  PITI_VA_BANKS: 'bri,mandiri,bsi',
};

describe('parsePitiConfig', () => {
  it('menerima konfigurasi sandbox dan memakai host default Piti', () => {
    const config = parsePitiConfig(valid);

    expect(config.apiBaseUrl).toBe('https://pay.piti.id');
    expect(config.mode).toBe('test');
    expect(config.vaBanks).toEqual(['bri', 'mandiri', 'bsi']);
  });

  it('menandai mode live bila key tidak memakai prefix lbp_test_', () => {
    const config = parsePitiConfig({ ...valid, PITI_API_KEY: 'lbp_live_xyz' });
    expect(config.mode).toBe('live');
  });

  it('menolak BCA untuk VA karena tidak didukung Piti', () => {
    expect(() => parsePitiConfig({ ...valid, PITI_VA_BANKS: 'bca,bri' })).toThrow(/BCA tidak tersedia/);
  });

  it('menolak bank di luar kontrak domain, termasuk bank yang didukung Piti tetapi tidak ada di kontrak', () => {
    expect(() => parsePitiConfig({ ...valid, PITI_VA_BANKS: 'bni' })).toThrow(
      /Bank VA Piti tidak didukung: bni/,
    );
  });

  it('menghapus duplikat bank dan menormalkan huruf kecil', () => {
    const config = parsePitiConfig({ ...valid, PITI_VA_BANKS: ' BRI, bri ,Mandiri' });
    expect(config.vaBanks).toEqual(['bri', 'mandiri']);
  });

  it('mengizinkan daftar VA kosong untuk QRIS saja', () => {
    expect(parsePitiConfig({ ...valid, PITI_VA_BANKS: '' }).vaBanks).toEqual([]);
  });

  it('menolak API key tanpa prefix lbp_', () => {
    expect(() => parsePitiConfig({ ...valid, PITI_API_KEY: 'sk_test_123' })).toThrow(/prefix lbp_/);
  });

  it('menolak webhook secret tanpa prefix whsec_', () => {
    expect(() => parsePitiConfig({ ...valid, PITI_WEBHOOK_SECRET: 'secret' })).toThrow(/prefix whsec_/);
  });

  it('menyebut nama variabel yang kosong tanpa menampilkan nilainya', () => {
    expect(() => parsePitiConfig({ PITI_WEBHOOK_SECRET: 'whsec_x' })).toThrow(/PITI_API_KEY/);
  });

  it('menolak base URL non-https', () => {
    expect(() => parsePitiConfig({ ...valid, PITI_API_BASE_URL: 'http://pay.piti.id' })).toThrow(/https/);
  });

  it('menghapus slash di akhir base URL', () => {
    expect(parsePitiConfig({ ...valid, PITI_API_BASE_URL: 'https://pay.piti.id//' }).apiBaseUrl).toBe(
      'https://pay.piti.id',
    );
  });
});
