import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  cancelOrder,
  createAdminOrder,
  getAdminOrderDetail,
  getLatestPaymentForOrder,
  getOrderDtoById,
  getRefundsForOrder,
  handlePaymentWebhook,
  listPaymentsForOrder,
  retryOrderPayment,
  signWebhookPayload,
  updateOrderStatusAdmin,
} from '../../src/index';
import { setupTestDatabase, teardownTestDatabase, type TestContext } from '../../src/testing';
import { configureDay, useTestOrderLimit } from '../helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await setupTestDatabase();
  await useTestOrderLimit(ctx);
  await configureDay(ctx, ctx.date, { maxRegular: 200, maxPo: 500, holdCeiling: 200 });
});

afterAll(async () => {
  await teardownTestDatabase(ctx);
});

async function newQrisOrder(phone = '081234567890') {
  const created = await createAdminOrder(
    ctx.db,
    {
      source: 'po',
      serviceDate: ctx.date,
      customerName: 'Kantor Tes Payment',
      customerPhone: phone,
      items: [{ menuItemId: ctx.menu.ayam.id, portions: 50 }],
      addressLine: 'Ambil di tempat',
      district: 'Sintang Kota',
      paymentMethod: 'qris',
    },
    { id: ctx.adminId, label: 'Admin Tes' },
  );
  // Order QRIS dibuat dengan hold; tagihan baru dibuat saat pelanggan
  // membuka halaman status atau menekan "buat tagihan ulang".
  await retryOrderPayment(ctx.db, { orderId: created.order.id, method: 'qris' });
  return created;
}

async function expirePayment(paymentId: string) {
  await ctx.db.execute(
    sql`UPDATE payments SET expires_at = now() - interval '1 minute' WHERE id = ${paymentId}`,
  );
}

async function settle(gatewayRef: string, amount: number) {
  const body = {
    eventId: `evt-${crypto.randomUUID()}`,
    gatewayRef,
    status: 'settled' as const,
    amount,
    paidAt: new Date().toISOString(),
  };
  const rawBody = JSON.stringify(body);
  return handlePaymentWebhook(ctx.db, { rawBody, signature: signWebhookPayload(rawBody) });
}

describe('regenerate payment attempt', () => {
  it('mengembalikan attempt aktif yang sama tanpa membuat tagihan ganda', async () => {
    const created = await newQrisOrder('081234560101');
    const before = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(before).toHaveLength(1);

    const retried = await retryOrderPayment(ctx.db, { orderId: created.order.id });
    expect(retried.payment.id).toBe(before[0]!.id);

    const after = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(after).toHaveLength(1);
    expect(after[0]!.status).toBe('pending');
  });

  it('menutup attempt kedaluwarsa dan menyimpan histori attempt lama', async () => {
    const created = await newQrisOrder('081234560102');
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);
    await expirePayment(first!.id);

    const retried = await retryOrderPayment(ctx.db, { orderId: created.order.id });
    expect(retried.payment.id).not.toBe(first!.id);

    const attempts = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(attempts).toHaveLength(2);
    expect(attempts.find((row) => row.id === first!.id)?.status).toBe('expired');
    expect(attempts.find((row) => row.id === retried.payment.id)?.status).toBe('pending');
  });

  it('tidak membuat beberapa attempt aktif saat regenerate bersamaan', async () => {
    const created = await newQrisOrder('081234560103');
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);
    await expirePayment(first!.id);

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => retryOrderPayment(ctx.db, { orderId: created.order.id })),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
    const attempts = await listPaymentsForOrder(ctx.db, created.order.id);
    const active = attempts.filter((row) => row.status === 'pending' && row.expiresAt.getTime() > Date.now());
    expect(active).toHaveLength(1);
    expect(attempts.filter((row) => row.status === 'expired')).toHaveLength(1);
  });

  it('mengekspos histori attempt di detail admin', async () => {
    const created = await newQrisOrder('081234560104');
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);
    await expirePayment(first!.id);
    await retryOrderPayment(ctx.db, { orderId: created.order.id });

    const detail = await getAdminOrderDetail(ctx.db, created.order.id);
    expect(detail.order.payment?.status).toBe('pending');
    expect(detail.paymentAttempts).toHaveLength(2);
    expect(detail.paymentAttempts.some((attempt) => attempt.status === 'expired')).toBe(true);
  });
});

describe('availableActions mengikuti state server', () => {
  it('menyesuaikan simulasi, regenerate, dan cancel dengan expiry payment', async () => {
    const created = await newQrisOrder('081234560301');
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);

    const active = await getOrderDtoById(ctx.db, created.order.id);
    expect(active.availableActions).toEqual({
      canCancelOrder: true,
      canSimulatePayment: true,
      canRegeneratePayment: false,
    });

    await expirePayment(first!.id);
    const expired = await getOrderDtoById(ctx.db, created.order.id);
    expect(expired.availableActions).toEqual({
      canCancelOrder: true,
      canSimulatePayment: false,
      canRegeneratePayment: true,
    });

    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'customer', label: 'Pelanggan Tes' },
      reason: 'Batal',
    });
    const cancelled = await getOrderDtoById(ctx.db, created.order.id);
    expect(cancelled.availableActions).toEqual({
      canCancelOrder: false,
      canSimulatePayment: false,
      canRegeneratePayment: false,
    });
  });
});

describe('konsistensi cancel order dan payment', () => {
  it('membatalkan order pending menutup tagihan tanpa refund', async () => {
    const created = await newQrisOrder('081234560201');
    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Pelanggan berubah rencana',
      byAdmin: true,
    });

    const attempts = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe('expired');
    expect(await getRefundsForOrder(ctx.db, created.order.id)).toHaveLength(0);
  });

  it('pembayaran yang masuk setelah cancel dicatat lunas + refund sekali', async () => {
    const created = await newQrisOrder('081234560202');
    const [attempt] = await listPaymentsForOrder(ctx.db, created.order.id);

    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Acara dibatalkan',
      byAdmin: true,
    });

    const firstSettle = await settle(attempt!.gatewayRef, attempt!.amount);
    expect(firstSettle.outcome).toBe('processed');

    const afterFirst = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(afterFirst[0]!.status).toBe('paid');
    expect(await getRefundsForOrder(ctx.db, created.order.id)).toHaveLength(1);

    const secondSettle = await settle(attempt!.gatewayRef, attempt!.amount);
    expect(secondSettle.outcome).toBe('duplicate');
    expect(await getRefundsForOrder(ctx.db, created.order.id)).toHaveLength(1);
  });

  it('order yang sudah selesai tidak bisa dibatalkan', async () => {
    const created = await newQrisOrder('081234560203');
    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    await settle(payment!.gatewayRef, payment!.amount);

    for (const status of ['in_production', 'out_for_delivery', 'delivered'] as const) {
      await updateOrderStatusAdmin(ctx.db, {
        orderId: created.order.id,
        status,
        actor: { id: ctx.adminId, label: 'Admin Tes', role: 'admin' },
      });
    }

    await expect(
      cancelOrder(ctx.db, {
        orderId: created.order.id,
        actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
        reason: 'Terlambat',
        byAdmin: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});
