import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDokuConfig } from '../../src/modules/payments/gateways/doku/config';
import { DokuPaymentGateway } from '../../src/modules/payments/gateways/doku';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

const enabled = process.env.DOKU_SANDBOX_TESTS === '1';
const sandboxDescribe = enabled ? describe.sequential : describe.skip;

sandboxDescribe('DOKU sandbox acceptance', () => {
  const config = getDokuConfig();

  if (new URL(config.apiBaseUrl).hostname !== 'api-sandbox.doku.com') {
    throw new Error('Sandbox test hanya boleh berjalan dengan DOKU_API_BASE_URL=https://api-sandbox.doku.com.');
  }

  const gateway = new DokuPaymentGateway({ config });
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const baseInput: Omit<ChargeInput, 'method' | 'channel'> = {
    orderId: randomUUID(),
    orderNo: 'SBX-' + Date.now(),
    amount: 1000,
    expiresAt,
    customerName: 'DOKU Sandbox Test',
    idempotencyKey: 'sbx-' + randomUUID(),
  };

  it('creates a QRIS charge and queries its provider status', async () => {
    const charge = await gateway.createCharge({ ...baseInput, method: 'qris' });
    expect(charge.gatewayRef).toBeTruthy();
    expect(charge.reference).toBeTruthy();
    expect(charge.payload.partnerReferenceNo).toBe(baseInput.idempotencyKey);

    const inquiry = await gateway.inquireCharge!({
      method: 'qris',
      gatewayRef: charge.gatewayRef,
      partnerReferenceNo: String(charge.payload.partnerReferenceNo),
      expectedAmount: baseInput.amount,
    });
    expect(['settled', 'pending', 'refunded', 'cancelled', 'failed', 'not_found']).toContain(inquiry.status);
  });

  it.each(config.vaBanks)('creates a %s Virtual Account', async (bank) => {
    const charge = await gateway.createCharge({
      ...baseInput,
      orderId: randomUUID(),
      orderNo: 'SBX-' + bank.toUpperCase() + '-' + Date.now(),
      idempotencyKey: 'sbx-' + randomUUID(),
      method: 'va',
      channel: bank,
    });
    expect(charge.gatewayRef).toMatch(/^\\d+$/);
    expect(charge.reference).toBe(charge.gatewayRef);
  });
});
