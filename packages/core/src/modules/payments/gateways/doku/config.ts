import { z } from 'zod';
import { getEnv } from '../../../../env';

const DOKU_SUPPORTED_VA_BANKS = ['bca', 'bri', 'mandiri', 'bsi'] as const;
const dokuBankSchema = z.enum(DOKU_SUPPORTED_VA_BANKS);

const dokuConfigSchema = z.object({
  apiBaseUrl: z.string().url(),
  tokenUrl: z.string().url(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  merchantPrivateKey: z.string().min(1),
  qris: z.object({
    merchantId: z.string().min(1),
    terminalId: z.string().min(1),
    postalCode: z.string().regex(/^\d{1,5}$/),
    feeType: z.literal('1'),
  }).optional(),
  vaBanks: z.array(dokuBankSchema).min(1),
  /** Full SNAP DGPC Merchant BIN; final digit is the customerNo prefix. */
  vaMerchantBins: z.record(z.string(), z.string()),
  channelId: z.literal('H2H'),
});

export type DokuConfig = z.infer<typeof dokuConfigSchema>;

/** Common SNAP credentials are independent from channel-specific provisioning. */
export function getDokuConfig(): DokuConfig {
  const env = getEnv();
  const required: Record<string, string | undefined> = {
    DOKU_CLIENT_ID: env.DOKU_CLIENT_ID,
    DOKU_CLIENT_SECRET: env.DOKU_CLIENT_SECRET,
    DOKU_MERCHANT_PRIVATE_KEY: env.DOKU_MERCHANT_PRIVATE_KEY,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value?.trim())
    .map(([name]) => name);
  if (missing.length) throw new Error(`Konfigurasi DOKU belum lengkap: ${missing.join(', ')}`);

  const merchantPrivateKey = env.DOKU_MERCHANT_PRIVATE_KEY!
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n');
  if (!merchantPrivateKey.includes('-----BEGIN') || !merchantPrivateKey.includes('PRIVATE KEY-----')) {
    throw new Error('DOKU_MERCHANT_PRIVATE_KEY harus berisi PEM private key merchant.');
  }

  const qrisValues = [env.DOKU_QRIS_MERCHANT_ID, env.DOKU_QRIS_TERMINAL_ID, env.DOKU_QRIS_POSTAL_CODE];
  const hasAnyQrisValue = qrisValues.some((value) => Boolean(value?.trim()));
  const hasAllQrisValues = qrisValues.every((value) => Boolean(value?.trim()));
  if (hasAnyQrisValue && !hasAllQrisValues) {
    throw new Error('Konfigurasi QRIS harus diisi lengkap: DOKU_QRIS_MERCHANT_ID, DOKU_QRIS_TERMINAL_ID, DOKU_QRIS_POSTAL_CODE.');
  }

  const vaBanks = env.DOKU_VA_BANKS.split(',').map((bank) => bank.trim().toLowerCase()).filter(Boolean);
  const unsupportedBanks = vaBanks.filter((bank) => !DOKU_SUPPORTED_VA_BANKS.includes(bank as (typeof DOKU_SUPPORTED_VA_BANKS)[number]));
  if (unsupportedBanks.length > 0) {
    throw new Error(`Bank VA DOKU tidak didukung: ${unsupportedBanks.join(', ')}. Pilihan: ${DOKU_SUPPORTED_VA_BANKS.join(', ')}.`);
  }

  const vaMerchantBins: Record<string, string> = {};
  for (const entry of env.DOKU_VA_MERCHANT_BINS.split(',').map((value) => value.trim()).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const bank = entry.slice(0, separator).trim().toLowerCase();
    const merchantBin = entry.slice(separator + 1).trim();
    if (separator < 1 || !DOKU_SUPPORTED_VA_BANKS.includes(bank as (typeof DOKU_SUPPORTED_VA_BANKS)[number]) || !/^[0-9]{2,8}$/.test(merchantBin)) {
      throw new Error('Format DOKU_VA_MERCHANT_BINS tidak valid; gunakan bank=MerchantBIN (SNAP DGPC) dipisahkan koma.');
    }
    if (vaMerchantBins[bank]) throw new Error('Merchant BIN DOKU duplikat untuk bank ' + bank + '.');
    vaMerchantBins[bank] = merchantBin;
  }
  const missingVaBins = vaBanks.filter((bank) => !vaMerchantBins[bank]);
  if (missingVaBins.length) throw new Error('Merchant BIN DOKU belum dikonfigurasi untuk: ' + missingVaBins.join(', ') + '.');

  const parsed = dokuConfigSchema.safeParse({
    apiBaseUrl: env.DOKU_API_BASE_URL,
    tokenUrl: env.DOKU_TOKEN_URL ?? `${env.DOKU_API_BASE_URL.replace(/\/$/, '')}/authorization/v1/access-token/b2b`,
    clientId: env.DOKU_CLIENT_ID,
    clientSecret: env.DOKU_CLIENT_SECRET,
    merchantPrivateKey,
    qris: hasAllQrisValues ? {
      merchantId: env.DOKU_QRIS_MERCHANT_ID,
      terminalId: env.DOKU_QRIS_TERMINAL_ID,
      postalCode: env.DOKU_QRIS_POSTAL_CODE,
      feeType: '1',
    } : undefined,
    vaBanks,
    vaMerchantBins,
    channelId: 'H2H',
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`Konfigurasi DOKU tidak valid: ${issues}`);
  }
  return parsed.data;
}
