import { AppError } from '../../../../lib/ids';
import type { PaymentGateway, ChargeInput, ChargeResult } from '../types';

/** Adapter boundary only. Implement after merchant KYC and channel/API version confirmation. */
export class XenditPaymentGateway implements PaymentGateway {
  readonly name = 'xendit';
  readonly capabilities = {
    methods: [] as const,
    supportsRefund: false,
    supportsInquiry: false,
    supportsWebhook: false,
    supportsIdempotency: false,
  };

  async createCharge(_input: ChargeInput): Promise<ChargeResult> {
    throw new AppError('PAYMENT_ERROR', 'Adapter Xendit belum diimplementasikan dan belum boleh diaktifkan.');
  }

  verifyWebhook(_rawBody: string, _signature: string | null): boolean {
    return false;
  }
}
