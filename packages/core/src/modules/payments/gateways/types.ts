import type { PaymentMethod, VirtualAccountBank } from '@catering/contracts';

export interface ChargeInput {
  orderId: string;
  orderNo: string;
  amount: number;
  method: PaymentMethod;
  expiresAt: Date;
  customerName: string;
  /** Provider-specific channel selector, resolved from trusted server configuration. */
  channel?: VirtualAccountBank;
  /**
   * Kunci idempotensi yang dikirim ke provider. Nilainya stabil per payment
   * attempt sehingga dispatch yang diulang setelah crash tidak membuat charge
   * baru pada provider yang mendukung idempotensi.
   */
  idempotencyKey?: string;
}

export interface ChargeResult {
  gatewayRef: string;
  reference: string;
  instructions: string;
  expiresAt: Date;
  payload: Record<string, unknown>;
}

export interface PaymentGatewayCapabilities {
  methods: readonly PaymentMethod[];
  supportsRefund: boolean;
  supportsInquiry: boolean;
  supportsWebhook: boolean;
  supportsIdempotency: boolean;
}

export interface PaymentNotification {
  eventId: string;
  gatewayRef: string;
  status: 'settled' | 'failed' | 'expired';
  amount: number;
  method?: PaymentMethod;
  paidAt?: string;
}

export interface WebhookRequestContext {
  method: string;
  /** Exact request path received by the API, excluding query parameters. */
  path: string;
  headers: Record<string, string | undefined>;
}

export interface CancelChargeInput {
  gatewayRef: string;
  reason: string;
}

export interface PaymentGateway {
  readonly name: string;
  readonly capabilities: PaymentGatewayCapabilities;
  createCharge(input: ChargeInput): Promise<ChargeResult>;
  /**
   * Menutup tagihan yang masih aktif sebelum membuat attempt baru.
   * Opsional: adapter yang belum mendukung pembatalan harus dibiarkan
   * tanpa implementasi agar service tidak mengklaim tagihan sudah batal.
   */
  cancelCharge?(input: CancelChargeInput): Promise<boolean>;
  verifyWebhook(rawBody: string, signature: string | null, context?: WebhookRequestContext): boolean;
  normalizeWebhook?(
    rawBody: string,
    signature: string | null,
    context?: WebhookRequestContext,
  ): PaymentNotification;
}
