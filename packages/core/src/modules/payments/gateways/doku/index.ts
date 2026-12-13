import { AppError } from '../../../../lib/ids';
import type { PaymentGateway, ChargeInput, ChargeResult } from '../types';

/**
 * DOKU adapter boundary.
 * Do not add endpoint/payload/signature assumptions until the merchant's
 * enabled DOKU product, API version and channel documentation are confirmed.
 */
export class DokuPaymentGateway implements PaymentGateway {
  readonly name = 'doku';
  readonly capabilities = {
    methods: [] as const,
    supportsRefund: false,
    supportsInquiry: false,
    supportsWebhook: false,
    supportsIdempotency: false,
  };

  async createCharge(_input: ChargeInput): Promise<ChargeResult> {
    throw new AppError('PAYMENT_ERROR', 'Adapter DOKU belum diimplementasikan; konfirmasi produk API dan channel merchant terlebih dahulu.');
  }

  verifyWebhook(_rawBody: string, _signature: string | null): boolean {
    return false;
  }
}
