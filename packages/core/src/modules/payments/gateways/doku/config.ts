import { z } from 'zod';
import { getEnv } from '../../../../env';

const dokuBankSchema = z.enum(['bca', 'bri', 'mandiri', 'bsi']);

const dokuConfigSchema = z.object({
  apiBaseUrl: z.string().url(),
  tokenUrl: z.string().url(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  merchantPrivateKey: z.string().min(1),
  qrisMerchantId: z.string().min(1),
  qrisTerminalId: z.string().min(1),
  qrisPostalCode: z.string().min(1),
  qrisFeeType: z.string().min(1),
  vaBanks: z.array(dokuBankSchema).min(1),
  channelId: z.literal('H2H'),
});

export type DokuConfig = z.infer<typeof dokuConfigSchema>;

/**
 * Read DOKU configuration only when the DOKU adapter is explicitly selected.
 * The merchant private key may be supplied as a PEM value with escaped newlines.
 */
export function getDokuConfig(): DokuConfig {
  const env = getEnv();
  const required: Record<string, string | undefined> = {
    DOKU_CLIENT_ID: env.DOKU_CLIENT_ID,
    DOKU_CLIENT_SECRET: env.DOKU_CLIENT_SECRET,
    DOKU_MERCHANT_PRIVATE_KEY: env.DOKU_MERCHANT_PRIVATE_KEY,
    DOKU_QRIS_MERCHANT_ID: env.DOKU_QRIS_MERCHANT_ID,
    DOKU_QRIS_TERMINAL_ID: env.DOKU_QRIS_TERMINAL_ID,
    DOKU_QRIS_POSTAL_CODE: env.DOKU_QRIS_POSTAL_CODE,
    DOKU_QRIS_FEE_TYPE: env.DOKU_QRIS_FEE_TYPE,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value?.trim())
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(`Konfigurasi DOKU belum lengkap: ${missing.join(', ')}`);
  }

  const merchantPrivateKey = env.DOKU_MERCHANT_PRIVATE_KEY!.replace(/\\n/g, '\n');
  if (!merchantPrivateKey.includes('-----BEGIN') || !merchantPrivateKey.includes('PRIVATE KEY-----')) {
    throw new Error('DOKU_MERCHANT_PRIVATE_KEY harus berisi PEM private key merchant.');
  }

  const vaBanks = env.DOKU_VA_BANKS.split(',')
    .map((bank) => bank.trim().toLowerCase())
    .filter(Boolean);

  const parsed = dokuConfigSchema.safeParse({
    apiBaseUrl: env.DOKU_API_BASE_URL,
    tokenUrl: env.DOKU_TOKEN_URL ?? `${env.DOKU_API_BASE_URL.replace(/\\/$/, '')}/authorization/v1/access-token/b2b`,
    clientId: env.DOKU_CLIENT_ID,
    clientSecret: env.DOKU_CLIENT_SECRET,
    merchantPrivateKey,
    qrisMerchantId: env.DOKU_QRIS_MERCHANT_ID,
    qrisTerminalId: env.DOKU_QRIS_TERMINAL_ID,
    qrisPostalCode: env.DOKU_QRIS_POSTAL_CODE,
    qrisFeeType: env.DOKU_QRIS_FEE_TYPE,
    vaBanks,
    channelId: 'H2H',
  });

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`Konfigurasi DOKU tidak valid: ${issues}`);
  }

  return parsed.data;
}
