/**
 * Bank VA yang dapat dipilih melalui Piti dan juga ada di kontrak domain
 * (`virtualAccountBankSchema`). BCA tidak didukung Piti untuk VA.
 */
export const PITI_SUPPORTED_VA_BANKS = ['bri', 'mandiri', 'bsi'] as const;
export type PitiVaBank = (typeof PITI_SUPPORTED_VA_BANKS)[number];

export const PITI_DEFAULT_API_BASE_URL = 'https://pay.piti.id';

export interface PitiConfig {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly mode: 'test' | 'live';
  readonly vaBanks: readonly PitiVaBank[];
}

export interface PitiConfigSource {
  PITI_API_BASE_URL?: string;
  PITI_API_KEY?: string;
  PITI_WEBHOOK_SECRET?: string;
  PITI_VA_BANKS?: string;
}

/**
 * Membaca konfigurasi Piti dari nilai env yang diberikan pemanggil.
 * Fungsi ini tidak membaca `process.env` sehingga dapat diuji tanpa credential.
 */
export function parsePitiConfig(source: PitiConfigSource): PitiConfig {
  const apiKey = source.PITI_API_KEY?.trim() ?? '';
  const webhookSecret = source.PITI_WEBHOOK_SECRET?.trim() ?? '';

  const missing = [
    ['PITI_API_KEY', apiKey],
    ['PITI_WEBHOOK_SECRET', webhookSecret],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) throw new Error(`Konfigurasi Piti belum lengkap: ${missing.join(', ')}`);

  if (!apiKey.startsWith('lbp_') || /\s/.test(apiKey)) {
    throw new Error('PITI_API_KEY harus berupa API key Piti dengan prefix lbp_.');
  }
  if (!webhookSecret.startsWith('whsec_')) {
    throw new Error('PITI_WEBHOOK_SECRET harus berupa secret webhook Piti dengan prefix whsec_.');
  }

  const apiBaseUrl = (source.PITI_API_BASE_URL?.trim() || PITI_DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(apiBaseUrl);
  } catch {
    throw new Error('PITI_API_BASE_URL tidak valid.');
  }
  if (parsedUrl.protocol !== 'https:') throw new Error('PITI_API_BASE_URL harus memakai https.');

  const requestedBanks = (source.PITI_VA_BANKS ?? '')
    .split(',')
    .map((bank) => bank.trim().toLowerCase())
    .filter(Boolean);
  const vaBanks = [...new Set(requestedBanks)];
  for (const bank of vaBanks) {
    if (bank === 'bca') {
      throw new Error('BCA tidak tersedia untuk Virtual Account Piti. Hapus bca dari PITI_VA_BANKS.');
    }
    if (!PITI_SUPPORTED_VA_BANKS.includes(bank as PitiVaBank)) {
      throw new Error(
        `Bank VA Piti tidak didukung: ${bank}. Pilihan: ${PITI_SUPPORTED_VA_BANKS.join(', ')}.`,
      );
    }
  }

  return {
    apiBaseUrl,
    apiKey,
    webhookSecret,
    mode: apiKey.startsWith('lbp_test_') ? 'test' : 'live',
    vaBanks: vaBanks as PitiVaBank[],
  };
}
