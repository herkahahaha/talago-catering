import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  cancelOrder,
  completeRefund,
  createAdminOrder,
  dispatchPaymentCharge,
  getAdminOrderDetail,
  getLatestPaymentForOrder,
  getOrderDtoById,
  getPaymentGateway,
  getRefundsForOrder,
  handlePaymentWebhook,
  listPaymentsForOrder,
  reconcileCompletedRefunds,
  resumePendingCharges,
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
  await configureDay(ctx, ctx.date, { maxRegular: 200, maxPo: 5_000, holdCeiling: 200 });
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
  // Order QRIS dibuat dengan hold dan tagihannya langsung dibuat oleh
  // createAdminOrder (sama seperti checkout tamu).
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

  it('mengarantina unknown charge outcome dan memblokir retry/metode baru', async () => {
    const created = await newQrisOrder('081234560105');
    const [attempt] = await listPaymentsForOrder(ctx.db, created.order.id);
    await ctx.db.execute(
      sql`UPDATE payments SET charge_state = 'pending' WHERE id = ${attempt!.id}`,
    );
    await ctx.db.execute(
      sql`UPDATE payment_charge_outbox SET status = 'unknown', locked_at = NULL WHERE payment_id = ${attempt!.id}`,
    );

    const dispatch = await dispatchPaymentCharge(ctx.db, attempt!.id);
    expect(dispatch.outcome).toBe('in_progress');
    expect(dispatch.errorMessage).toContain('tidak akan dikirim ulang otomatis');

    await expect(retryOrderPayment(ctx.db, {
      orderId: created.order.id,
      method: 'va',
      vaBank: 'bca',
    })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const attempts = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: 'pending', chargeState: 'pending' });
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
  it('menyediakan metode gateway untuk retry ketika payment belum pernah terbentuk', async () => {
    const created = await createAdminOrder(
      ctx.db,
      {
        source: 'po',
        serviceDate: ctx.date,
        customerName: 'Kantor Tes Payment Tanpa Tagihan',
        customerPhone: '081234560399',
        items: [{ menuItemId: ctx.menu.ayam.id, portions: 10 }],
        addressLine: 'Ambil di tempat',
        district: 'Sintang Kota',
        paymentMethod: 'qris',
      },
      { id: ctx.adminId, label: 'Admin Tes' },
    );

    // Simulasikan data lama/gagal: order tanpa baris payment sama sekali.
    await ctx.db.execute(sql`
      DELETE FROM payment_charge_outbox WHERE order_id = ${created.order.id}
    `);
    await ctx.db.execute(sql`DELETE FROM payments WHERE order_id = ${created.order.id}`);

    const order = await getOrderDtoById(ctx.db, created.order.id);
    expect(order.payment).toBeNull();
    expect(order.availableActions).toMatchObject({
      canRegeneratePayment: true,
      regenerationMethod: 'qris',
    });
  });

  it('menyesuaikan simulasi, regenerate, dan cancel dengan expiry payment', async () => {
    const created = await newQrisOrder('081234560301');
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);

    const active = await getOrderDtoById(ctx.db, created.order.id);
    expect(active.availableActions).toEqual({
      canCancelOrder: true,
      canSimulatePayment: true,
      canRegeneratePayment: false,
      regenerationMethod: null,
    });

    await expirePayment(first!.id);
    const expired = await getOrderDtoById(ctx.db, created.order.id);
    expect(expired.availableActions).toEqual({
      canCancelOrder: true,
      canSimulatePayment: false,
      canRegeneratePayment: true,
      regenerationMethod: 'qris',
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
      regenerationMethod: null,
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
    const [queuedRefund] = await getRefundsForOrder(ctx.db, created.order.id);
    expect(queuedRefund?.status).toBe('queued');
    const secondSettle = await settle(attempt!.gatewayRef, attempt!.amount);
    expect(secondSettle.outcome).toBe('duplicate');
    expect(await getRefundsForOrder(ctx.db, created.order.id)).toHaveLength(1);

    await completeRefund(
      ctx.db,
      queuedRefund!.id,
      { channel: 'gateway_manual', reference: 'MANUAL-REFUND-001' },
      { id: ctx.adminId, label: 'Admin Tes' },
    );
    const afterRefund = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(afterRefund[0]!.status).toBe('refunded');
    expect((await getRefundsForOrder(ctx.db, created.order.id))[0]!.status).toBe('completed');
  });

  it('refund dari pembatalan tetap queued sampai dikonfirmasi selesai', async () => {
    const created = await newQrisOrder('081234560205');
    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    await settle(payment!.gatewayRef, payment!.amount);

    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Pelanggan membatalkan setelah pembayaran',
      byAdmin: true,
    });

    const [paidAttempt] = await listPaymentsForOrder(ctx.db, created.order.id);
    const [refund] = await getRefundsForOrder(ctx.db, created.order.id);
    expect(paidAttempt!.status).toBe('paid');
    expect(refund!.status).toBe('queued');

    await completeRefund(
      ctx.db,
      refund!.id,
      { channel: 'gateway_manual', reference: 'MANUAL-REFUND-002' },
      { id: ctx.adminId, label: 'Admin Tes' },
    );

    const [refundedAttempt] = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(refundedAttempt!.status).toBe('refunded');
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

describe('payment/refund reconciliation worker', () => {
  it('sinkronkan payment menjadi refunded jika proses sebelumnya berhenti setelah refund completed', async () => {
    const created = await newQrisOrder('081234560501');
    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    await settle(payment!.gatewayRef, payment!.amount);

    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Refund reconciliation test',
      byAdmin: true,
    });

    const [refund] = await getRefundsForOrder(ctx.db, created.order.id);
    expect(refund!.status).toBe('queued');

    // Simulasikan crash setelah refund tersimpan completed, sebelum payment di-update.
    await ctx.db.execute(
      sql`UPDATE refunds SET status = 'completed', completed_at = now() WHERE id = ${refund!.id}`,
    );

    const firstRun = await reconcileCompletedRefunds(ctx.db);
    expect(firstRun.scannedCompleted).toBeGreaterThanOrEqual(1);
    expect(firstRun.synchronizedPayments).toBe(1);
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('refunded');

    const secondRun = await reconcileCompletedRefunds(ctx.db);
    expect(secondRun.scannedCompleted).toBe(0);
    expect(secondRun.synchronizedPayments).toBe(0);
  });

  it('tidak menyelesaikan refund queued secara otomatis dan melaporkan yang menunggu manual', async () => {
    const created = await newQrisOrder('081234560502');
    const payment = await getLatestPaymentForOrder(ctx.db, created.order.id);
    await settle(payment!.gatewayRef, payment!.amount);

    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Manual refund remains queued',
      byAdmin: true,
    });

    const [refund] = await getRefundsForOrder(ctx.db, created.order.id);
    await ctx.db.execute(
      sql`UPDATE refunds SET created_at = now() - interval '2 days' WHERE id = ${refund!.id}`,
    );

    const summary = await reconcileCompletedRefunds(ctx.db, { manualReviewAfterMs: 24 * 60 * 60_000 });
    expect(summary.queuedAwaitingManualAction).toBeGreaterThanOrEqual(1);
    expect((await getRefundsForOrder(ctx.db, created.order.id))[0]!.status).toBe('queued');
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('paid');
  });
});

describe('webhook recovery', () => {
  it('memproses ulang event yang tersimpan tetapi belum ditandai selesai', async () => {
    const created = await newQrisOrder('081234560401');
    const [payment] = await listPaymentsForOrder(ctx.db, created.order.id);
    const eventId = `retry-${crypto.randomUUID()}`;
    const body = {
      eventId,
      gatewayRef: payment!.gatewayRef,
      status: 'settled' as const,
      amount: payment!.amount,
      paidAt: new Date().toISOString(),
    };
    await ctx.db.execute(sql`
      INSERT INTO webhook_events (event_id, gateway_ref, event_type, payload)
      VALUES (${eventId}, ${payment!.gatewayRef}, 'settled', ${JSON.stringify(body)}::jsonb)
    `);
    const rawBody = JSON.stringify(body);
    const result = await handlePaymentWebhook(ctx.db, { rawBody, signature: signWebhookPayload(rawBody) });
    expect(result.outcome).toBe('processed');
    const eventResult = await ctx.db.execute(
      sql`SELECT processed_at FROM webhook_events WHERE event_id = ${eventId}`,
    );
    expect(eventResult.rows[0]?.processed_at).not.toBeNull();
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('paid');
  });

  it('menolak pemrosesan ganda saat lease masih dipegang proses lain', async () => {
    const created = await newQrisOrder('081234560402');
    const [payment] = await listPaymentsForOrder(ctx.db, created.order.id);
    const eventId = `lease-${crypto.randomUUID()}`;
    const body = {
      eventId,
      gatewayRef: payment!.gatewayRef,
      status: 'settled' as const,
      amount: payment!.amount,
      paidAt: new Date().toISOString(),
    };
    await ctx.db.execute(sql`
      INSERT INTO webhook_events (event_id, gateway_ref, event_type, payload, locked_at, locked_by, attempts)
      VALUES (${eventId}, ${payment!.gatewayRef}, 'settled', ${JSON.stringify(body)}::jsonb, now(), 'worker-a', 1)
    `);

    const rawBody = JSON.stringify(body);
    const blocked = await handlePaymentWebhook(ctx.db, { rawBody, signature: signWebhookPayload(rawBody) });
    expect(blocked.outcome).toBe('in_progress');
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('pending');
    const blockedRow = await ctx.db.execute(
      sql`SELECT processed_at FROM webhook_events WHERE event_id = ${eventId}`,
    );
    expect(blockedRow.rows[0]?.processed_at).toBeNull();

    // Lease kedaluwarsa: retry provider boleh mengambil alih dan menyelesaikan event.
    await ctx.db.execute(sql`
      UPDATE webhook_events SET locked_at = now() - interval '10 minutes' WHERE event_id = ${eventId}
    `);
    const retried = await handlePaymentWebhook(ctx.db, { rawBody, signature: signWebhookPayload(rawBody) });
    expect(retried.outcome).toBe('processed');
    const doneRow = await ctx.db.execute(
      sql`SELECT processed_at, locked_by FROM webhook_events WHERE event_id = ${eventId}`,
    );
    expect(doneRow.rows[0]?.processed_at).not.toBeNull();
    expect(doneRow.rows[0]?.locked_by).toBeNull();
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('paid');
  });

  it('dua retry event yang sama secara bersamaan hanya berefek sekali', async () => {
    const created = await newQrisOrder('081234560403');
    const [attempt] = await listPaymentsForOrder(ctx.db, created.order.id);
    await cancelOrder(ctx.db, {
      orderId: created.order.id,
      actor: { type: 'staff', id: ctx.adminId, label: 'Admin Tes' },
      reason: 'Uji single-flight webhook',
      byAdmin: true,
    });

    const body = {
      eventId: `race-${crypto.randomUUID()}`,
      gatewayRef: attempt!.gatewayRef,
      status: 'settled' as const,
      amount: attempt!.amount,
      paidAt: new Date().toISOString(),
    };
    const rawBody = JSON.stringify(body);
    const signature = signWebhookPayload(rawBody);

    const results = await Promise.all([
      handlePaymentWebhook(ctx.db, { rawBody, signature }),
      handlePaymentWebhook(ctx.db, { rawBody, signature }),
    ]);
    const outcomes = results.map((result) => result.outcome);
    expect(outcomes.filter((outcome) => outcome === 'processed')).toHaveLength(1);
    expect(outcomes.every((outcome) => ['processed', 'duplicate', 'in_progress'].includes(outcome))).toBe(
      true,
    );
    expect(await getRefundsForOrder(ctx.db, created.order.id)).toHaveLength(1);
    expect((await listPaymentsForOrder(ctx.db, created.order.id))[0]!.status).toBe('paid');
  });
});

async function markChargeForRecovery(paymentId: string, orderId: string) {
  await ctx.db.execute(sql`
    UPDATE payments
    SET status = 'pending',
        charge_state = 'pending',
        gateway_ref = ${`PENDING-${paymentId}`},
        reference = NULL,
        instructions = NULL,
        payload = NULL
    WHERE id = ${paymentId}
  `);
  await ctx.db.execute(sql`
    UPDATE payment_charge_outbox
    SET status = 'pending',
        attempts = 0,
        locked_at = NULL,
        updated_at = now() - interval '5 minutes'
    WHERE order_id = ${orderId}
  `);
}

describe('charge outbox (saga)', () => {
  it('memanggil provider setelah baris payment/outbox commit, bukan di dalam transaksi', async () => {
    const created = await createAdminOrder(
      ctx.db,
      {
        source: 'po',
        serviceDate: ctx.date,
        customerName: 'Kantor Saga Outbox',
        customerPhone: '081234560501',
        items: [{ menuItemId: ctx.menu.ayam.id, portions: 50 }],
        addressLine: 'Ambil di tempat',
        district: 'Sintang Kota',
        paymentMethod: 'qris',
      },
      { id: ctx.adminId, label: 'Admin Tes' },
    );

    // Tagihan pertama sudah dibuat createAdminOrder. Kedaluwarsakan agar retry
    // benar-benar membuat attempt baru dan memanggil provider.
    const [first] = await listPaymentsForOrder(ctx.db, created.order.id);
    await expirePayment(first!.id);

    const gateway = getPaymentGateway();
    const original = gateway.createCharge.bind(gateway);
    let visibleInOtherConnection = -1;
    const spy = vi.spyOn(gateway, 'createCharge').mockImplementation(async (input) => {
      const seen = await ctx.handle.pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM payments WHERE order_id = $1',
        [created.order.id],
      );
      visibleInOtherConnection = seen.rows[0]?.count ?? -1;
      return original(input);
    });

    try {
      const retried = await retryOrderPayment(ctx.db, { orderId: created.order.id, method: 'qris' });
      expect(retried.payment.gatewayRef).toMatch(/^MOCK-/);
    } finally {
      spy.mockRestore();
    }

    // Koneksi lain melihat baris payment saat provider dipanggil → transaksi
    // pembuatan sudah commit sebelum charge eksternal dibuat. Attempt lama
    // tetap tersimpan sebagai histori, sehingga total dua baris yang terlihat.
    expect(visibleInOtherConnection).toBe(2);

    const outbox = await ctx.db.execute(sql`
      SELECT status, idempotency_key, attempts
      FROM payment_charge_outbox WHERE order_id = ${created.order.id}
    `);
    expect(outbox.rows[0]?.status).toBe('dispatched');
    expect(outbox.rows[0]?.idempotency_key).toMatch(/^pay_/);
    expect(outbox.rows[0]?.attempts).toBe(1);
  });

  it('melanjutkan outbox yang tertinggal dengan idempotency key yang sama', async () => {
    const created = await newQrisOrder('081234560502');
    const [payment] = await listPaymentsForOrder(ctx.db, created.order.id);
    const before = await ctx.db.execute(sql`
      SELECT idempotency_key FROM payment_charge_outbox WHERE payment_id = ${payment!.id}
    `);
    const storedKey = before.rows[0]?.idempotency_key as string;
    expect(storedKey).toMatch(/^pay_/);

    await markChargeForRecovery(payment!.id, created.order.id);

    const gateway = getPaymentGateway();
    const original = gateway.createCharge.bind(gateway);
    const keys: string[] = [];
    const spy = vi.spyOn(gateway, 'createCharge').mockImplementation(async (input) => {
      keys.push(input.idempotencyKey ?? '');
      return original(input);
    });
    try {
      const summary = await resumePendingCharges(ctx.db, { olderThanMs: 0 });
      expect(summary.dispatched).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }

    expect(keys).toContain(storedKey);
    const [recovered] = await listPaymentsForOrder(ctx.db, created.order.id);
    expect(recovered!.chargeState).toBe('created');
    expect(recovered!.gatewayRef).toMatch(/^MOCK-/);
    expect(recovered!.instructions).toBeTruthy();

    const outbox = await ctx.db.execute(sql`
      SELECT status FROM payment_charge_outbox WHERE payment_id = ${payment!.id}
    `);
    expect(outbox.rows[0]?.status).toBe('dispatched');

    // Tidak ada yang tersisa untuk dilanjutkan.
    const again = await resumePendingCharges(ctx.db, { olderThanMs: 0 });
    expect(again.scanned).toBe(0);
  });

  it('dispatch bersamaan hanya memanggil provider satu kali', async () => {
    const created = await newQrisOrder('081234560503');
    const [payment] = await listPaymentsForOrder(ctx.db, created.order.id);
    await markChargeForRecovery(payment!.id, created.order.id);

    const gateway = getPaymentGateway();
    const original = gateway.createCharge.bind(gateway);
    let calls = 0;
    const spy = vi.spyOn(gateway, 'createCharge').mockImplementation(async (input) => {
      calls += 1;
      return original(input);
    });

    let results: Awaited<ReturnType<typeof dispatchPaymentCharge>>[] = [];
    try {
      results = await Promise.all(
        Array.from({ length: 4 }, () => dispatchPaymentCharge(ctx.db, payment!.id)),
      );
    } finally {
      spy.mockRestore();
    }

    expect(calls).toBe(1);
    expect(results.every((result) => result.outcome === 'dispatched')).toBe(true);
    const attempts = await ctx.db.execute(sql`
      SELECT attempts FROM payment_charge_outbox WHERE payment_id = ${payment!.id}
    `);
    expect(attempts.rows[0]?.attempts).toBe(1);
  });
});
