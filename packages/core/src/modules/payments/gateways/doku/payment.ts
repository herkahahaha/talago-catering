import type { VirtualAccountBank } from '@catering/contracts';
import type { DokuConfig } from './config';
import type { ChargeInput, ChargeResult } from '../types';

export const DOKU_QRIS_CREATE_ENDPOINT = '/snap-adapter/b2b/v1.0/qr/qr-mpm-generate';
export const DOKU_VA_CREATE_ENDPOINT = '/virtual-accounts/bi-snap-va/v1.1/transfer-va/create-va';

const DOKU_VA_CHANNELS: Record<VirtualAccountBank, string> = {
  bca: 'VIRTUAL_ACCOUNT_BCA',
  bri: 'VIRTUAL_ACCOUNT_BRI',
  mandiri: 'VIRTUAL_ACCOUNT_BANK_MANDIRI',
  bsi: 'VIRTUAL_ACCOUNT_BSI',
};

export interface DokuQrisRequestBody {
  partnerReferenceNo: string;
  amount: { value: string; currency: 'IDR' };
  merchantId: string;
  terminalId: string;
  validityPeriod: string;
  additionalInfo: { postalCode: string; feeType: '1' };
}
export interface DokuQrisResponse {
  responseCode?: string; responseMessage?: string; referenceNo?: string;
  partnerReferenceNo?: string; qrContent?: string; validityPeriod?: string; terminalId?: string;
}
export interface DokuVaRequestBody {
  partnerServiceId: string; customerNo: string; virtualAccountNo: string;
  virtualAccountName: string; trxId: string;
  totalAmount: { value: string; currency: 'IDR' };
  additionalInfo: { channel: string };
  virtualAccountTrxType: 'C'; expiredDate: string;
}
export interface DokuVaResponse {
  responseCode?: string; responseMessage?: string;
  virtualAccountData?: {
    partnerServiceId?: string; customerNo?: string; virtualAccountNo?: string;
    virtualAccountName?: string; trxId?: string; totalAmount?: { value?: string; currency?: string };
    expiredDate?: string; additionalInfo?: { channel?: string; howToPayPage?: string; howToPayApi?: string };
  };
}

export function buildDokuQrisRequest(input: ChargeInput, config: DokuConfig): DokuQrisRequestBody {
  if (!config.qris) throw new Error('Konfigurasi QRIS DOKU belum lengkap.');
  if (input.method !== 'qris') throw new Error('Request QRIS hanya menerima metode qris.');
  const partnerReferenceNo = input.idempotencyKey ?? input.orderId;
  if (partnerReferenceNo.length > 64) throw new Error('Partner reference DOKU melebihi 64 karakter.');
  return {
    partnerReferenceNo, amount: { value: input.amount.toFixed(2), currency: 'IDR' },
    merchantId: config.qris.merchantId, terminalId: config.qris.terminalId,
    validityPeriod: input.expiresAt.toISOString(),
    additionalInfo: { postalCode: config.qris.postalCode, feeType: config.qris.feeType },
  };
}

export function buildDokuVaRequest(input: ChargeInput, config: DokuConfig): DokuVaRequestBody {
  if (input.method !== 'va' || !input.channel) throw new Error('Request VA DOKU membutuhkan metode va dan bank yang dipilih.');
  if (!config.vaBanks.includes(input.channel)) throw new Error('Bank VA DOKU tidak diaktifkan: ' + input.channel + '.');
  const merchantBin = config.vaMerchantBins[input.channel];
  if (!merchantBin || !/^[0-9]{2,8}$/.test(merchantBin)) throw new Error('Merchant BIN SNAP DGPC DOKU belum valid untuk ' + input.channel + '.');
  if (input.channel === 'bsi' && merchantBin !== '202020') {
    throw new Error('Merchant BIN BSI SNAP DGPC harus 202020 sesuai provisioning merchant.');
  }
  if (!input.customerName.trim() || input.customerName.length > 255) throw new Error('Nama customer VA harus berisi 1-255 karakter.');
  if (!input.orderNo.trim() || input.orderNo.length > 64) throw new Error('Nomor invoice VA DOKU harus berisi 1-64 karakter.');
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Nominal VA harus lebih besar dari nol.');
  if (!Number.isFinite(input.expiresAt.getTime())) throw new Error('Waktu kedaluwarsa VA tidak valid.');

  // BSI's merchant provisioning is exceptional: BIN 202020 maps to
  // Partner Service ID 2020 + customerNo prefix 20 (not 20202 + 0).
  const partnerServiceIdValue = input.channel === 'bsi'
    ? '2020'
    : merchantBin.slice(0, -1);
  const customerNo = input.channel === 'bsi' ? '20' : merchantBin.slice(-1);
  const partnerServiceId = partnerServiceIdValue.padStart(8, ' ');
  return {
    partnerServiceId, customerNo, virtualAccountNo: partnerServiceId + customerNo,
    virtualAccountName: input.customerName.trim(), trxId: input.orderNo,
    totalAmount: { value: input.amount.toFixed(2), currency: 'IDR' },
    additionalInfo: { channel: DOKU_VA_CHANNELS[input.channel] },
    virtualAccountTrxType: 'C', expiredDate: input.expiresAt.toISOString(),
  };
}

export function normalizeDokuQrisResponse(response: DokuQrisResponse, input: ChargeInput): ChargeResult {
  if (!response.responseCode?.startsWith('200')) throw new Error('DOKU menolak pembuatan tagihan QRIS.');
  if (!response.referenceNo?.trim() || !response.qrContent?.trim()) throw new Error('Response QRIS DOKU tidak memiliki reference atau QR content.');
  const expiresAt = response.validityPeriod ? new Date(response.validityPeriod) : input.expiresAt;
  if (!Number.isFinite(expiresAt.getTime())) throw new Error('Response QRIS DOKU memiliki validityPeriod tidak valid.');
  return {
    gatewayRef: response.referenceNo, reference: response.qrContent,
    instructions: 'Pindai kode QRIS melalui aplikasi bank atau dompet digital yang mendukung QRIS.',
    expiresAt, payload: { qrPayload: response.qrContent, ...(response.terminalId ? { terminalId: response.terminalId } : {}), provider: 'doku' },
  };
}

export function normalizeDokuVaResponse(response: DokuVaResponse, input: ChargeInput): ChargeResult {
  if (!response.responseCode?.startsWith('200')) throw new Error('DOKU menolak pembuatan Virtual Account.');
  const virtualAccountNo = response.virtualAccountData?.virtualAccountNo?.trim();
  if (!virtualAccountNo) throw new Error('Response VA DOKU tidak memiliki virtualAccountNo.');
  const expiresAt = response.virtualAccountData?.expiredDate ? new Date(response.virtualAccountData.expiredDate) : input.expiresAt;
  if (!Number.isFinite(expiresAt.getTime())) throw new Error('Response VA DOKU memiliki expiredDate tidak valid.');
  const howToPayPage = response.virtualAccountData?.additionalInfo?.howToPayPage;
  return {
    gatewayRef: virtualAccountNo, reference: virtualAccountNo,
    instructions: 'Transfer ke nomor Virtual Account berikut sesuai nominal pesanan.',
    expiresAt,
    payload: { provider: 'doku', ...(response.virtualAccountData?.additionalInfo?.channel ? { channel: response.virtualAccountData.additionalInfo.channel } : {}), ...(howToPayPage ? { howToPayPage } : {}) },
  };
}
