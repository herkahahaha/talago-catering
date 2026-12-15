import type { DokuConfig } from './config';
import type { ChargeInput, ChargeResult } from '../types';

export const DOKU_QRIS_CREATE_ENDPOINT = '/snap-adapter/b2b/v1.0/qr/qr-mpm-generate';

export interface DokuQrisRequestBody {
  partnerReferenceNo: string;
  amount: { value: string; currency: 'IDR' };
  merchantId: string;
  terminalId: string;
  validityPeriod: string;
  additionalInfo: { postalCode: string; feeType: '1' };
}

export interface DokuQrisResponse {
  responseCode?: string;
  responseMessage?: string;
  referenceNo?: string;
  partnerReferenceNo?: string;
  qrContent?: string;
  validityPeriod?: string;
  terminalId?: string;
}

export function buildDokuQrisRequest(input: ChargeInput, config: DokuConfig): DokuQrisRequestBody {
  if (!config.qris) throw new Error('Konfigurasi QRIS DOKU belum lengkap.');
  if (input.method !== 'qris') throw new Error('Request QRIS hanya menerima metode qris.');

  const partnerReferenceNo = input.idempotencyKey ?? input.orderId;
  if (partnerReferenceNo.length > 64) {
    throw new Error('Partner reference DOKU melebihi 64 karakter.');
  }

  return {
    partnerReferenceNo,
    amount: { value: input.amount.toFixed(2), currency: 'IDR' },
    merchantId: config.qris.merchantId,
    terminalId: config.qris.terminalId,
    validityPeriod: input.expiresAt.toISOString(),
    additionalInfo: {
      postalCode: config.qris.postalCode,
      feeType: config.qris.feeType,
    },
  };
}

export function normalizeDokuQrisResponse(
  response: DokuQrisResponse,
  input: ChargeInput,
): ChargeResult {
  if (!response.responseCode?.startsWith('200')) {
    throw new Error('DOKU menolak pembuatan tagihan QRIS.');
  }
  if (!response.referenceNo?.trim() || !response.qrContent?.trim()) {
    throw new Error('Response QRIS DOKU tidak memiliki reference atau QR content.');
  }

  const expiresAt = response.validityPeriod ? new Date(response.validityPeriod) : input.expiresAt;
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new Error('Response QRIS DOKU memiliki validityPeriod yang tidak valid.');
  }

  return {
    gatewayRef: response.referenceNo,
    reference: response.qrContent,
    instructions: 'Pindai kode QRIS melalui aplikasi bank atau dompet digital yang mendukung QRIS.',
    expiresAt,
    payload: {
      qrPayload: response.qrContent,
      ...(response.terminalId ? { terminalId: response.terminalId } : {}),
      provider: 'doku',
    },
  };
}
