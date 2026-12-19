import { describe, expect, it } from 'vitest';
import {
  adminCreateOrderSchema,
  createOrderSchema,
  paymentRetrySchema,
} from '@catering/contracts';
import { envSchema } from '../../src/env';

const menuItemId = '11111111-1111-4111-8111-111111111111';
const windowId = '22222222-2222-4222-8222-222222222222';

const validOrder = {
  serviceDate: '2026-11-06',
  items: [{ menuItemId, portions: 50 }],
  delivery: {
    windowId,
    address: { line: 'Jl. Gajah Mada No. 12', district: 'Sintang Kota' },
    recipientName: 'Ibu Rina',
    recipientPhone: '081234567890',
  },
  paymentMethod: 'qris',
  captchaToken: 'challenge.sekret',
  consent: true,
};

describe('payload order tidak dapat membawa nominal dari klien', () => {
  it('payload order yang sah diterima', () => {
    expect(createOrderSchema.safeParse(validOrder).success).toBe(true);
  });

  it.each(['amount', 'total', 'subtotal', 'deliveryFee', 'price', 'unitPrice'])(
    'field uang tambahan "%s" pada order ditolak',
    (field) => {
      const tampered = { ...validOrder, [field]: 1000 };
      expect(createOrderSchema.safeParse(tampered).success).toBe(false);
    },
  );

  it('field uang pada item order ditolak', () => {
    const tampered = {
      ...validOrder,
      items: [{ menuItemId, portions: 50, unitPrice: 1, lineTotal: 50 }],
    };
    expect(createOrderSchema.safeParse(tampered).success).toBe(false);
  });

  it('field uang pada alamat pengiriman ditolak', () => {
    const tampered = {
      ...validOrder,
      delivery: { ...validOrder.delivery, deliveryFee: 0 },
    };
    expect(createOrderSchema.safeParse(tampered).success).toBe(false);
  });

  it('field amount pada payment-retry ditolak', () => {
    expect(paymentRetrySchema.safeParse({ method: 'va', vaBank: 'bca', amount: 1000 }).success).toBe(false);
    expect(paymentRetrySchema.safeParse({ method: 'qris' }).success).toBe(true);
  });

  it('field total pada order admin ditolak', () => {
    const tampered = {
      source: 'manual',
      serviceDate: '2026-11-06',
      customerName: 'Ibu Rina',
      customerPhone: '081234567890',
      items: [{ menuItemId, portions: 50 }],
      paymentMethod: 'cash',
      total: 1000,
    };
    expect(adminCreateOrderSchema.safeParse(tampered).success).toBe(false);
  });
});

describe('env production menolak secret default/placeholder repo', () => {
  const base = {
    NODE_ENV: 'production' as const,
    DATABASE_URL: 'postgres://localhost:5432/db',
    SESSION_SECRET: 'dev-session-secret-change-me-please-32b',
    CAPTCHA_SECRET: 'dev-captcha-secret-change-me-32b',
    PAYMENT_WEBHOOK_SECRET: 'dev-webhook-secret',
    ADMIN_PASSWORD: 'admin12345',
  };

  it('secret bawaan repo ditolak di production', () => {
    const result = envSchema.safeParse(base);
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((issue) => issue.path.join('.'));
      expect(paths).toContain('PAYMENT_WEBHOOK_SECRET');
      expect(paths).toContain('SESSION_SECRET');
    }
  });

  it('placeholder CHANGE_ME ditolak di production', () => {
    const result = envSchema.safeParse({
      ...base,
      SESSION_SECRET: 'CHANGE_ME_SESSION_SECRET_123456',
      CAPTCHA_SECRET: 'x'.repeat(32),
      PAYMENT_WEBHOOK_SECRET: 'y'.repeat(32),
      ADMIN_PASSWORD: 'password-admin-yang-kuat',
    });
    expect(result.success).toBe(false);
  });

  it('secret acak yang kuat diterima di production', () => {
    const result = envSchema.safeParse({
      ...base,
      SESSION_SECRET: 'a'.repeat(48),
      CAPTCHA_SECRET: 'b'.repeat(48),
      PAYMENT_WEBHOOK_SECRET: 'c'.repeat(48),
      ADMIN_PASSWORD: 'password-admin-yang-kuat',
    });
    expect(result.success).toBe(true);
  });

  it('di luar production secret default tetap diterima (dev/test)', () => {
    const result = envSchema.safeParse({ ...base, NODE_ENV: 'development' });
    expect(result.success).toBe(true);
  });
});
