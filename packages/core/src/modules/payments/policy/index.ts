import type { PaymentMethod } from '@catering/contracts';
import { AppError } from '../../../lib/ids';
import type { PaymentGateway } from '../gateways/types';
import type { PaymentPolicy } from './types';

export class CapabilityPaymentPolicy implements PaymentPolicy {
  assertMethodAllowed(gateway: PaymentGateway, method: PaymentMethod): void {
    if (!gateway.capabilities.methods.includes(method)) {
      throw new AppError('VALIDATION_ERROR', `Metode pembayaran "${method}" tidak tersedia pada gateway "${gateway.name}".`);
    }
  }
}

export function assertPaymentMethodAllowed(gateway: PaymentGateway, method: PaymentMethod): void {
  new CapabilityPaymentPolicy().assertMethodAllowed(gateway, method);
}
