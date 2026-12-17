import { createHmac, timingSafeEqual } from 'node:crypto';

/** Nama header yang didokumentasikan Piti untuk webhook (brand "LayerbeatPay"). */
export const PITI_SIGNATURE_HEADER = 'LayerbeatPay-Signature';
export const PITI_SIGNATURE_TOLERANCE_SECONDS = 300;

export interface ParsedPitiSignature {
  timestampSeconds: number;
  signatures: string[];
}

/**
 * Parse `t=<unix seconds>,v1=<hex>`. Beberapa `v1` diizinkan agar rotasi secret
 * tidak memutus penerimaan. Format yang tidak sesuai menghasilkan `null`.
 */
export function parsePitiSignatureHeader(header: string): ParsedPitiSignature | null {
  let timestampSeconds: number | undefined;
  const signatures: string[] = [];

  for (const part of header.split(',').map((segment) => segment.trim())) {
    const separator = part.indexOf('=');
    if (separator < 1) return null;
    const key = part.slice(0, separator);
    const value = part.slice(separator + 1);

    if (key === 't') {
      if (timestampSeconds !== undefined || !/^\d+$/.test(value)) return null;
      timestampSeconds = Number(value);
    } else if (key === 'v1') {
      if (!/^[0-9a-f]+$/.test(value)) return null;
      signatures.push(value);
    }
  }

  if (timestampSeconds === undefined || signatures.length === 0) return null;
  return { timestampSeconds, signatures };
}

/** HMAC-SHA256 hex atas `${t}.${rawBody}`. Body harus persis seperti diterima. */
export function computePitiSignature(secret: string, timestampSeconds: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`, 'utf8').digest('hex');
}

function constantTimeEqualHex(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export interface VerifyPitiSignatureInput {
  rawBody: string;
  header: string | null;
  secret: string;
  nowMs: number;
}

/** Menolak header kosong, format salah, timestamp di luar toleransi, atau signature yang tidak cocok. */
export function verifyPitiWebhookSignature(input: VerifyPitiSignatureInput): boolean {
  if (!input.header) return false;
  const parsed = parsePitiSignatureHeader(input.header);
  if (!parsed) return false;

  const skewSeconds = Math.abs(input.nowMs / 1000 - parsed.timestampSeconds);
  if (skewSeconds > PITI_SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = computePitiSignature(input.secret, parsed.timestampSeconds, input.rawBody);
  return parsed.signatures.some((signature) => constantTimeEqualHex(signature, expected));
}
