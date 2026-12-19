import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

/**
 * Memuat .env terdekat (root monorepo) tanpa dependensi tambahan.
 * Node >= 22 menyediakan process.loadEnvFile.
 */
function findEnvFile(start: string): string | null {
  let dir = resolve(start);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let loaded = false;

export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  if (process.env.NODE_ENV === 'test') return;
  const file = findEnvFile(process.cwd());
  if (file && typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(file);
    } catch {
      // .env opsional; variabel bisa datang dari environment proses.
    }
  }
}

/**
 * Nilai default/placeholder yang tertulis di repo. Di production nilai ini
 * berarti siapa pun yang membaca repo dapat memalsukan signature webhook
 * (gateway mock memakai PAYMENT_WEBHOOK_SECRET) dan melunasi order tanpa
 * membayar, jadi konfigurasi seperti itu ditolak saat startup (fail-closed).
 */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'dev-session-secret-change-me-please-32b',
  'dev-captcha-secret-change-me-32b',
  'dev-webhook-secret',
  'admin12345',
]);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ROLE: z.enum(['web', 'worker']).default('web'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  TZ: z.string().default('Asia/Jakarta'),
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_TEST: z.string().optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  APP_URL: z.string().default('http://127.0.0.1:4321'),
  DASHBOARD_URL: z.string().default('http://127.0.0.1:3001'),
  API_BASE_URL: z.string().default('http://127.0.0.1:3000'),
  SESSION_SECRET: z.string().min(16).default('dev-session-secret-change-me-please-32b'),
  CAPTCHA_SECRET: z.string().min(16).default('dev-captcha-secret-change-me-32b'),
  CAPTCHA_PROVIDER: z.enum(['challenge', 'turnstile']).default('challenge'),
  PAYMENT_GATEWAY: z.enum(['mock', 'midtrans', 'xendit', 'doku', 'piti']).default('mock'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8).default('dev-webhook-secret'),
  // Piti values remain optional unless PAYMENT_GATEWAY=piti.
  PITI_API_BASE_URL: z.string().url().default('https://pay.piti.id'),
  PITI_API_KEY: z.string().optional(),
  PITI_WEBHOOK_SECRET: z.string().optional(),
  PITI_VA_BANKS: z.string().default('bri,mandiri,bsi'),
  // DOKU values remain optional while mock/other gateways are selected.
  DOKU_API_BASE_URL: z.string().url().default('https://api-sandbox.doku.com'),
  DOKU_TOKEN_URL: z.string().url().optional(),
  DOKU_CLIENT_ID: z.string().optional(),
  DOKU_CLIENT_SECRET: z.string().optional(),
  DOKU_MERCHANT_PRIVATE_KEY: z.string().optional(),
  DOKU_QRIS_MERCHANT_ID: z.string().optional(),
  DOKU_QRIS_TERMINAL_ID: z.string().optional(),
  DOKU_QRIS_POSTAL_CODE: z.string().optional(),
  DOKU_VA_BANKS: z.string().default('bca,bri,mandiri,bsi'),
  DOKU_VA_MERCHANT_BINS: z.string().default(''),
  ADMIN_EMAIL: z.string().default('admin@catering.local'),
  ADMIN_PASSWORD: z.string().min(8).default('admin12345'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') return;
  const machineSecrets: Array<[string, string]> = [
    ['SESSION_SECRET', env.SESSION_SECRET],
    ['CAPTCHA_SECRET', env.CAPTCHA_SECRET],
    ['PAYMENT_WEBHOOK_SECRET', env.PAYMENT_WEBHOOK_SECRET],
  ];
  for (const [name, value] of machineSecrets) {
    if (value.length < 16 || KNOWN_PLACEHOLDER_SECRETS.has(value) || /change_?me/i.test(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `${name} wajib diisi dengan nilai acak minimal 16 karakter di production (bukan default/placeholder repo).`,
      });
    }
  }
  if (KNOWN_PLACEHOLDER_SECRETS.has(env.ADMIN_PASSWORD) || /change_?me/i.test(env.ADMIN_PASSWORD)) {
    ctx.addIssue({
      code: 'custom',
      path: ['ADMIN_PASSWORD'],
      message: 'ADMIN_PASSWORD wajib diganti dari nilai default repo di production.',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | null = null;

export function getEnv(): Env {
  loadEnv();
  if (!cached) {
    const parsed = envSchema.safeParse(process.env);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Konfigurasi environment tidak valid: ${issues}`);
    }
    cached = parsed.data;
  }
  return cached;
}

/** Dipakai tes yang mengganti DATABASE_URL antar suite. */
export function resetEnvCache(): void {
  cached = null;
  loaded = false;
}

export function isProduction(): boolean {
  return getEnv().NODE_ENV === 'production';
}

export function isTest(): boolean {
  return (process.env.NODE_ENV ?? 'development') === 'test';
}
