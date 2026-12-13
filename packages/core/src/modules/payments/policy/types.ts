import type { PaymentMethod } from '@catering/contracts';
import type { PaymentGateway } from '../gateways/types';

export interface PaymentPolicy {
  assertMethodAllowed(gateway: PaymentGateway, method: PaymentMethod): void;
}
