import type { PaymentMethod, PaymentPresentationDto } from '@catering/contracts';

type PaymentPayload = Record<string, unknown> | null;

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function secureHttpUrl(value: unknown): string | null {
  const candidate = stringValue(value);
  if (!candidate) return null;

  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Provider payload disimpan sebagai JSONB, tetapi hanya field yang dikenal
 * dan tervalidasi yang boleh diekspos ke presentation DTO.
 */
export function toPaymentPresentationDto(
  method: PaymentMethod,
  payload: PaymentPayload,
): PaymentPresentationDto {
  const data = payload ?? {};
  const isSimulation = data.simulated === true;

  if (data.presentationType === 'redirect') {
    const checkoutUrl = secureHttpUrl(data.checkoutUrl);
    if (checkoutUrl) return { type: 'redirect', checkoutUrl, isSimulation };
  }

  if (method === 'qris') {
    return {
      type: 'qris',
      qrPayload: stringValue(data.qrPayload) ?? stringValue(data.qrString),
      qrImageUrl: secureHttpUrl(data.qrImageUrl),
      qrExpiresAt: stringValue(data.qrExpiresAt),
      isSimulation,
    };
  }

  if (method === 'va') {
    return {
      type: 'virtual_account',
      bankName: stringValue(data.bankName),
      accountNumber: stringValue(data.accountNumber) ?? stringValue(data.vaNumber),
      isSimulation,
    };
  }

  if (method === 'cash') {
    return { type: 'cash', isSimulation };
  }

  return { type: 'generic', isSimulation };
}
