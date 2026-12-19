import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { configureDay, useTestOrderLimit } from '../helpers';
import { addDays, todayWib } from '../../src/lib/time';
import { setupTestDatabase, teardownTestDatabase, type TestContext } from '../../src/testing';
import {
  createAdminOrder,
  ensureDay,
  getDayRow,
  getLatestPaymentForOrder,
  getPaymentGateway,
} from '../../src/index';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await setupTestDatabase();
  await useTestOrderLimit(ctx);
});

afterAll(async () => {
  await teardownTestDatabase(ctx);
});

describe('order manual/PO dari admin', () => {
  it('PO besar dengan QRIS memakai plafon partisi PO, bukan plafon hold reguler', async () => {
    const date = addDays(todayWib(), 32);
    await ensureDay(ctx.db, date);
    await configureDay(ctx, date, { maxRegular: 200, maxPo: 500, holdCeiling: 100 });

    const created = await createAdminOrder(
      ctx.db,
      {
        source: 'po',
        serviceDate: date,
        customerName: 'PT Pelanggan Tes',
        customerPhone: '081234560032',
        items: [{ menuItemId: ctx.menu.ayam.id, portions: 300 }],
        addressLine: 'Ambil di tempat',
        district: 'Sintang Kota',
        paymentMethod: 'qris',
      },
      { id: ctx.adminId, label: 'Admin Test' },
    );

    expect(created.order.source).toBe('po');
    expect(created.order.portions).toBe(300);
    expect(created.order.status).toBe('pending_payment');

    const day = await getDayRow(ctx.db, date);
    expect(day?.reservedPo).toBe(300);
    expect(day?.heldPo).toBe(300);
    expect(day?.heldRegular).toBe(0);
  });

  it('PO dengan VA membuat charge gateway dan mengembalikan nomor VA', async () => {
    const date = addDays(todayWib(), 33);
    await ensureDay(ctx.db, date);
    await configureDay(ctx, date, { maxRegular: 200, maxPo: 500, holdCeiling: 100 });

    const created = await createAdminOrder(
      ctx.db,
      {
        source: 'po',
        serviceDate: date,
        customerName: 'PT Pelanggan VA',
        customerPhone: '081234560033',
        items: [{ menuItemId: ctx.menu.ayam.id, portions: 60 }],
        addressLine: 'Ambil di tempat',
        district: 'Sintang Kota',
        paymentMethod: 'va',
        vaBank: 'bca',
      },
      { id: ctx.adminId, label: 'Admin Test' },
    );

    expect(created.order.status).toBe('pending_payment');
    expect(created.paymentInstructions?.method).toBe('va');
    expect(created.paymentInstructions?.presentation).toMatchObject({
      type: 'virtual_account',
    });
    expect(created.paymentInstructions?.reference).toBeTruthy();
    expect(created.paymentInstructions?.presentation).toMatchObject({
      accountNumber: created.paymentInstructions?.reference,
    });

    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    expect(payment).toMatchObject({ method: 'va', status: 'pending' });
    const outbox = await ctx.db.execute(
      sql`SELECT channel FROM payment_charge_outbox WHERE payment_id = ${payment!.id}`,
    );
    expect(outbox.rows[0]).toMatchObject({ channel: 'bca' });
  });

  it('PO tunai dicatat lokal tanpa charge gateway', async () => {
    const date = addDays(todayWib(), 34);
    await ensureDay(ctx.db, date);
    await configureDay(ctx, date, { maxRegular: 200, maxPo: 100, holdCeiling: 100 });

    const created = await createAdminOrder(
      ctx.db,
      {
        source: 'po',
        serviceDate: date,
        customerName: 'PT Pelanggan Tunai',
        customerPhone: '081234560034',
        items: [{ menuItemId: ctx.menu.ayam.id, portions: 60 }],
        addressLine: 'Ambil di tempat',
        district: 'Sintang Kota',
        paymentMethod: 'cash',
      },
      { id: ctx.adminId, label: 'Admin Test' },
    );

    expect(created.order.status).toBe('paid');
    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    expect(payment).toMatchObject({ method: 'cash', status: 'paid', amount: created.order.total });
    const outbox = await ctx.db.execute(
      sql`SELECT count(*)::int AS count FROM payment_charge_outbox WHERE payment_id = ${payment!.id}`,
    );
    expect(outbox.rows[0]).toMatchObject({ count: 0 });
  });

  it('charge gagal melepas kapasitas sehingga metode lain bisa dipakai', async () => {
    const date = addDays(todayWib(), 35);
    await ensureDay(ctx.db, date);
    await configureDay(ctx, date, { maxRegular: 200, maxPo: 100, holdCeiling: 100 });

    const makeOrder = (paymentMethod: 'va' | 'qris', vaBank?: 'bri') =>
      createAdminOrder(
        ctx.db,
        {
          source: 'po',
          serviceDate: date,
          customerName: 'PT Pelanggan Ganti Metode',
          customerPhone: '081234560035',
          items: [{ menuItemId: ctx.menu.ayam.id, portions: 100 }],
          addressLine: 'Ambil di tempat',
          district: 'Sintang Kota',
          paymentMethod,
          ...(vaBank ? { vaBank } : {}),
        },
        { id: ctx.adminId, label: 'Admin Test' },
      );

    const gateway = getPaymentGateway();
    const spy = vi.spyOn(gateway, 'createCharge').mockRejectedValueOnce(new Error('gateway down'));
    try {
      await expect(makeOrder('va', 'bri')).rejects.toMatchObject({ code: 'PAYMENT_ERROR' });
    } finally {
      spy.mockRestore();
    }

    const released = await getDayRow(ctx.db, date);
    expect(released?.reservedPo).toBe(0);
    expect(released?.heldPo).toBe(0);

    const retried = await makeOrder('qris');
    expect(retried.order.status).toBe('pending_payment');
    expect(retried.paymentInstructions?.method).toBe('qris');
  });
});
