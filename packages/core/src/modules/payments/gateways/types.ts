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
  /** True when the provider recorded a payment after its expiry (provider-neutral late payment flag). */
  paidLate?: boolean;
}

export interface PaymentInquiryInput {
  method: PaymentMethod;
  gatewayRef: string;
  /** Original partner reference returned by the create request. */
  partnerReferenceNo: string;
  expectedAmount: number;
  /** Provider channel selector needed by gateways with per-channel status APIs. */
  channel?: VirtualAccountBank;
  /** Merchant order number used for cross-checking provider responses. */
  orderNo?: string;
}

export interface PaymentInquiryResult {
  status: 'settled' | 'pending' | 'refunded' | 'cancelled' | 'failed' | 'not_found';
  amount?: number;
  paidAt?: string;
}

export interface WebhookRequestContext {
  method: string;
  /** Exact request path received by the API, excluding query parameters. */
  path: string;
  headers: Record<string, string | undefined>;
}

export interface RenewChargeInput {
  /** Provider reference (payment id) of the existing charge. */
  gatewayRef: string;
  /** Reference that the caller already stores for this payment attempt. */
  reference: string;
  /** Amount of the existing charge; the renewed charge must match it. */
  amount: number;
}

export interface CancelChargeInput {
  gatewayRef: string;
  reason: string;
}

export interface PaymentGateway {
  readonly name: string;
  readonly capabilities: PaymentGatewayCapabilities;
  createCharge(input: ChargeInput): Promise<ChargeResult>;
  /** Optional provider status inquiry. Unsupported payment methods must fail closed. */
  inquireCharge?(input: PaymentInquiryInput): Promise<PaymentInquiryResult>;
  /**
   * Menutup tagihan yang masih aktif sebelum membuat attempt baru.
   * Opsional: adapter yang belum mendukung pembatalan harus dibiarkan
   * tanpa implementasi agar service tidak mengklaim tagihan sudah batal.
   */
  cancelCharge?(input: CancelChargeInput): Promise<boolean>;
  /**
   * Memperbarui QR pada payment yang sama tanpa membuat attempt baru.
   * Opsional: hanya adapter yang mendukung renew QR yang mengimplementasikannya.
   */
  renewCharge?(input: RenewChargeInput): Promise<ChargeResult>;
  verifyWebhook(rawBody: string, signature: string | null, context?: WebhookRequestContext): boolean;
  /**
   * Kembalikan `null` untuk event yang sah tetapi tidak perlu diproses
   * (mis. `webhook.test` atau tipe event baru yang belum dikenal).
   */
  normalizeWebhook?(
    rawBody: string,
    signature: string | null,
    context?: WebhookRequestContext,
  ): PaymentNotification | null;
  /** Optional provider-specific HTTP 200 acknowledgement body. */
  buildWebhookAcknowledgement?(rawBody: string): Record<string, unknown>;
}
