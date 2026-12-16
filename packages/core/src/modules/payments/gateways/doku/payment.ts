import type { VirtualAccountBank } from '@catering/contracts';
import type { DokuConfig } from './config';
import type { ChargeInput, ChargeResult } from '../types';

export const DOKU_QRIS_CREATE_ENDPOINT = '/snap-adapter/b2b/v1.0/qr/qr-mpm-generate';
export const DOKU_VA_CREATE_ENDPOINT = '/virtual-accounts/bi-snap-va/v1.1/transfer-va/create-va';
export const DOKU_QRIS_INQUIRY_ENDPOINT = '/snap-adapter/b2b/v1.0/qr/qr-mpm-query';
export const DOKU_VA_STATUS_ENDPOINT = '/orders/v1.0/transfer-va/status';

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
export interface DokuQrisInquiryRequest {
  originalReferenceNo: string;
  originalPartnerReferenceNo: string;
  serviceCode: '47';
  merchantId: string;
}
export interface DokuQrisInquiryResponse {
  responseCode?: string;
  responseMessage?: string;
  originalReferenceNo?: string;
  originalPartnerReferenceNo?: string;
  serviceCode?: string;
  latestTransactionStatus?: string;
  transactionStatusDesc?: string;
  paidTime?: string;
  amount?: { value?: string | number; currency?: string };
}
export type DokuQrisInquiryStatus =
  | 'settled'
  | 'pending'
  | 'refunded'
  | 'cancelled'
  | 'failed'
  | 'not_found';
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
export interface DokuVaStatusRequest {
  partnerServiceId: string;
  customerNo: string;
  virtualAccountNo: string;
  additionalInfo: { channel: string };
}
export interface DokuVaStatusResponse {
  responseCode?: string;
  responseMessage?: string;
  virtualAccountData?: {
    paymentFlagReason?: { english?: string; indonesia?: string };
    partnerServiceId?: string;
    customerNo?: string;
    virtualAccountNo?: string;
    paymentRequestId?: string;
    paidAmount?: { value?: string | number; currency?: string };
    trxDateTime?: string;
  };
  additionalInfo?: { trxId?: string; acquirer?: { id?: string } };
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

function formatDokuVaExpiredDate(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new RangeError('Waktu kedaluwarsa VA tidak valid.');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}+07:00`;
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
    virtualAccountTrxType: 'C', expiredDate: formatDokuVaExpiredDate(input.expiresAt),
  };
}

export function buildDokuQrisInquiryRequest(input: {
  gatewayRef: string;
  partnerReferenceNo: string;
  merchantId: string;
}): DokuQrisInquiryRequest {
  if (!input.gatewayRef.trim() || input.gatewayRef.length > 64) {
    throw new Error('Reference QRIS DOKU tidak valid untuk inquiry.');
  }
  if (!input.partnerReferenceNo.trim() || input.partnerReferenceNo.length > 64) {
    throw new Error('Partner reference QRIS DOKU tidak valid untuk inquiry.');
  }
  if (!input.merchantId.trim() || input.merchantId.length > 64) {
    throw new Error('Merchant ID QRIS DOKU tidak valid untuk inquiry.');
  }
  return {
    originalReferenceNo: input.gatewayRef,
    originalPartnerReferenceNo: input.partnerReferenceNo,
    serviceCode: '47',
    merchantId: input.merchantId,
  };
}

export function normalizeDokuQrisInquiryResponse(
  response: DokuQrisInquiryResponse,
  expected: { gatewayRef: string; partnerReferenceNo: string; expectedAmount: number },
): {
  status: DokuQrisInquiryStatus;
  amount?: number;
  paidAt?: string;
} {
  if (!response.responseCode?.startsWith('200')) {
    throw new Error('DOKU menolak inquiry status QRIS.');
  }
  if (
    response.originalReferenceNo !== expected.gatewayRef ||
    response.originalPartnerReferenceNo !== expected.partnerReferenceNo ||
    response.serviceCode !== '47'
  ) {
    throw new Error('Identitas transaksi pada response inquiry QRIS tidak cocok.');
  }

  const statusMap: Record<string, DokuQrisInquiryStatus> = {
    '00': 'settled',
    '01': 'pending',
    '02': 'pending',
    '03': 'pending',
    '04': 'refunded',
    '05': 'cancelled',
    '06': 'failed',
    '07': 'not_found',
  };
  const status = response.latestTransactionStatus
    ? statusMap[response.latestTransactionStatus]
    : undefined;
  if (!status) throw new Error('Status inquiry QRIS DOKU tidak dikenal.');

  let amount: number | undefined;
  if (response.amount) {
    if (
      response.amount.currency !== 'IDR' ||
      (typeof response.amount.value !== 'string' && typeof response.amount.value !== 'number')
    ) {
      throw new Error('Nominal inquiry QRIS DOKU tidak valid.');
    }
    const parsedAmount = Number(response.amount.value);
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount < 0) {
      throw new Error('Nominal inquiry QRIS DOKU di luar batas.');
    }
    amount = parsedAmount;
    if (status === 'settled' && amount !== expected.expectedAmount) {
      throw new Error('Nominal inquiry QRIS DOKU tidak cocok dengan payment.');
    }
  } else if (status === 'settled') {
    throw new Error('Inquiry QRIS berstatus sukses tanpa nominal transaksi.');
  }

  let paidAt: string | undefined;
  if (response.paidTime) {
    if (!Number.isFinite(Date.parse(response.paidTime))) {
      throw new Error('Waktu pembayaran inquiry QRIS DOKU tidak valid.');
    }
    paidAt = new Date(response.paidTime).toISOString();
  }
  if (status === 'settled' && !paidAt) {
    throw new Error('Inquiry QRIS berstatus sukses tanpa paidTime.');
  }
  return { status, ...(amount !== undefined ? { amount } : {}), ...(paidAt ? { paidAt } : {}) };
}

/** Check Status SNAP VA: reference yang tersimpan sudah dalam bentuk nomor VA tanpa spasi. */
export function buildDokuVaStatusRequest(
  input: { gatewayRef: string; channel: VirtualAccountBank },
  config: DokuConfig,
): DokuVaStatusRequest {
  if (!config.vaBanks.includes(input.channel)) {
    throw new Error('Bank VA DOKU tidak diaktifkan: ' + input.channel + '.');
  }
  const merchantBin = config.vaMerchantBins[input.channel];
  if (!merchantBin || !/^[0-9]{2,8}$/.test(merchantBin)) {
    throw new Error('Merchant BIN SNAP DGPC DOKU belum valid untuk ' + input.channel + '.');
  }
  const gatewayRef = input.gatewayRef.trim();
  if (!gatewayRef.startsWith(merchantBin) || !/^\d+$/.test(gatewayRef)) {
    throw new Error('Nomor VA DOKU tidak cocok dengan merchant BIN yang dikonfigurasi.');
  }
  const partnerServiceId = (
    input.channel === 'bsi' ? '2020' : merchantBin.slice(0, -1)
  ).padStart(8, ' ');
  const customerNo = gatewayRef.slice(partnerServiceId.trim().length);
  if (!customerNo) throw new Error('Nomor VA DOKU tidak memiliki customer number.');
  return {
    partnerServiceId,
    customerNo,
    virtualAccountNo: partnerServiceId + customerNo,
    additionalInfo: { channel: DOKU_VA_CHANNELS[input.channel] },
  };
}

/**
 * Hanya status `Success` yang dianggap lunas. Status lain (Pending/Expired)
 * sengaja dikembalikan sebagai `pending` agar tidak mengubah payment state
 * tanpa bukti pembayaran yang terverifikasi.
 */
export function normalizeDokuVaStatusResponse(
  response: DokuVaStatusResponse,
  expected: { gatewayRef: string; expectedAmount: number; orderNo?: string },
): { status: 'settled' | 'pending'; amount?: number; paidAt?: string } {
  if (!response.responseCode?.startsWith('200')) {
    throw new Error('DOKU menolak Check Status VA.');
  }
  const data = response.virtualAccountData;
  if (!data || data.virtualAccountNo?.trim() !== expected.gatewayRef) {
    throw new Error('Nomor VA pada response Check Status tidak cocok.');
  }
  if (expected.orderNo && response.additionalInfo?.trxId && response.additionalInfo.trxId !== expected.orderNo) {
    throw new Error('Nomor pesanan pada response Check Status tidak cocok.');
  }

  const reason = data.paymentFlagReason?.english?.trim().toLowerCase();
  if (reason !== 'success' && reason !== 'sukses') return { status: 'pending' };

  const rawAmount = data.paidAmount?.value;
  if (
    data.paidAmount?.currency !== 'IDR' ||
    typeof rawAmount !== 'string' ||
    !/^\d+(?:\.00)?$/.test(rawAmount)
  ) {
    throw new Error('Nominal Check Status VA tidak valid.');
  }
  const amount = Number(rawAmount);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Nominal Check Status VA di luar batas.');
  }
  if (amount !== expected.expectedAmount) {
    throw new Error('Nominal Check Status VA tidak cocok dengan payment.');
  }
  if (!data.paymentRequestId?.trim()) {
    throw new Error('Check Status VA sukses tanpa paymentRequestId.');
  }
  if (!data.trxDateTime || !Number.isFinite(Date.parse(data.trxDateTime))) {
    throw new Error('Waktu pembayaran Check Status VA tidak valid.');
  }
  return { status: 'settled', amount, paidAt: new Date(data.trxDateTime).toISOString() };
}

export function normalizeDokuQrisResponse(response: DokuQrisResponse, input: ChargeInput): ChargeResult {
  if (!response.responseCode?.startsWith('200')) throw new Error('DOKU menolak pembuatan tagihan QRIS.');
  if (!response.referenceNo?.trim() || !response.qrContent?.trim()) throw new Error('Response QRIS DOKU tidak memiliki reference atau QR content.');
  const expiresAt = response.validityPeriod ? new Date(response.validityPeriod) : input.expiresAt;
  if (!Number.isFinite(expiresAt.getTime())) throw new Error('Response QRIS DOKU memiliki validityPeriod tidak valid.');
  return {
    gatewayRef: response.referenceNo, reference: response.qrContent,
    instructions: 'Pindai kode QRIS melalui aplikasi bank atau dompet digital yang mendukung QRIS.',
    expiresAt, payload: {
      qrPayload: response.qrContent,
      partnerReferenceNo: response.partnerReferenceNo ?? input.idempotencyKey ?? input.orderId,
      ...(response.terminalId ? { terminalId: response.terminalId } : {}),
      provider: 'doku',
    },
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
