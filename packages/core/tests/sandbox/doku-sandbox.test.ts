import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDokuConfig } from '../../src/modules/payments/gateways/doku/config';
import { DokuPaymentGateway } from '../../src/modules/payments/gateways/doku';
import type { ChargeInput } from '../../src/modules/payments/gateways/types';

const enabled = process.env.DOKU_SANDBOX_TESTS === '1';
const sandboxDescribe = enabled ? describe : describe.skip;
const SANDBOX_MINIMUM_PAYMENT_AMOUNT = 10_000;
const hasAnyQrisConfig = [
  process.env.DOKU_QRIS_MERCHANT_ID,
  process.env.DOKU_QRIS_TERMINAL_ID,
  process.env.DOKU_QRIS_POSTAL_CODE,
].some((value) => Boolean(value?.trim()));

sandboxDescribe('DOKU sandbox acceptance', () => {
  function createSandboxGateway(): { gateway: DokuPaymentGateway; config: ReturnType<typeof getDokuConfig> } {
    const config = getDokuConfig();
    if (new URL(config.apiBaseUrl).hostname !== 'api-sandbox.doku.com') {
      throw new Error('Sandbox test hanya boleh berjalan dengan DOKU_API_BASE_URL=https://api-sandbox.doku.com.');
    }
    return { gateway: new DokuPaymentGateway({ config }), config };
  }

  it.skipIf(!hasAnyQrisConfig)('creates a QRIS charge and queries its provider status', async () => {
    const { gateway } = createSandboxGateway();
    const baseInput: Omit<ChargeInput, 'method' | 'channel'> = {
      orderId: randomUUID(),
      orderNo: 'SBX-' + Date.now(),
      amount: SANDBOX_MINIMUM_PAYMENT_AMOUNT,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      customerName: 'DOKU Sandbox Test',
      idempotencyKey: 'sbx-' + randomUUID(),
    };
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

  it.each(['bca', 'bri', 'mandiri', 'bsi'] as const)('creates a %s Virtual Account', async (bank) => {
    const { gateway, config } = createSandboxGateway();
    if (!config.vaBanks.includes(bank)) {
      throw new Error('Bank ' + bank + ' belum ada di DOKU_VA_BANKS untuk sandbox.');
    }
    const charge = await gateway.createCharge({
      orderId: randomUUID(),
      orderNo: 'SBX-' + bank.toUpperCase() + '-' + Date.now(),
      amount: SANDBOX_MINIMUM_PAYMENT_AMOUNT,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      customerName: 'DOKU Sandbox Test',
      idempotencyKey: 'sbx-' + randomUUID(),
      method: 'va',
      channel: bank,
    });
    expect(charge.gatewayRef).toMatch(/^\\d+$/);
    expect(charge.reference).toBe(charge.gatewayRef);
  });
});
