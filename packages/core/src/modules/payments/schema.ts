import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { PaymentMethod, PaymentStatus } from '@catering/contracts';

/**
 * Status internal pembuatan charge, terpisah dari `PaymentStatus` publik.
 *
 * - `pending`  → baris payment sudah commit tetapi provider belum mengonfirmasi charge.
 * - `created`  → provider sudah mengembalikan reference yang tersimpan di `gateway_ref`.
 * - `failed`   → percobaan charge gagal; baris dipertahankan sebagai histori.
 *
 * Baris lama (sebelum migrasi saga) dianggap `created` karena charge-nya memang
 * dibuat lebih dulu lalu disimpan.
 */
export const PAYMENT_CHARGE_STATES = ['pending', 'created', 'failed'] as const;
export type PaymentChargeState = (typeof PAYMENT_CHARGE_STATES)[number];

export const PAYMENT_CHARGE_OUTBOX_STATUSES = ['pending', 'dispatching', 'dispatched', 'unknown', 'failed'] as const;
export type PaymentChargeOutboxStatus = (typeof PAYMENT_CHARGE_OUTBOX_STATUSES)[number];

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull(),
    gatewayRef: text('gateway_ref').notNull(),
    method: text('method').$type<PaymentMethod>().notNull(),
    status: text('status').$type<PaymentStatus>().notNull().default('pending'),
    amount: integer('amount').notNull(),
    reference: text('reference'),
    instructions: text('instructions'),
    payload: jsonb('payload').$type<Record<string, unknown> | null>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    chargeState: text('charge_state').$type<PaymentChargeState>().notNull().default('created'),
    /** Idempotency key yang dikirim ke provider; dipakai ulang saat dispatch diulang. */
    chargeIdempotencyKey: text('charge_idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payments_gateway_ref_uq').on(t.gatewayRef),
    uniqueIndex('payments_charge_idempotency_key_uq').on(t.chargeIdempotencyKey),
    index('payments_order_idx').on(t.orderId),
  ],
);

/**
 * Outbox permintaan charge ke provider.
 *
 * Baris payment + outbox ditulis dalam satu transaksi, lalu pemanggilan provider
 * dilakukan setelah commit. Dengan begitu kegagalan commit tidak pernah
 * meninggalkan charge eksternal tanpa jejak di database, dan crash setelah
 * commit dapat dilanjutkan ulang memakai `idempotency_key` yang sama.
 */
export const paymentChargeOutbox = pgTable(
  'payment_charge_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paymentId: uuid('payment_id').notNull(),
    orderId: uuid('order_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    orderNo: text('order_no').notNull(),
    method: text('method').$type<PaymentMethod>().notNull(),
    amount: integer('amount').notNull(),
    customerName: text('customer_name').notNull().default(''),
    channel: text('channel'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').$type<PaymentChargeOutboxStatus>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_charge_outbox_payment_uq').on(t.paymentId),
    uniqueIndex('payment_charge_outbox_key_uq').on(t.idempotencyKey),
    index('payment_charge_outbox_status_idx').on(t.status, t.createdAt),
  ],
);

/** Deduplikasi webhook. `event_id` unik membuat retry gateway tidak berefek ganda. */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: text('event_id').notNull(),
    gatewayRef: text('gateway_ref').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    /** Lease single-flight: hanya pemegang lease yang boleh memproses event. */
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: text('locked_by'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('webhook_events_event_id_uq').on(t.eventId)],
);
