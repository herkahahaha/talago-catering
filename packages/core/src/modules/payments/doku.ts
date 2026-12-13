import { createHash, createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PaymentMethod, WebhookPaymentInput } from '@catering/contracts';
import { getEnv } from '../../env';
import { AppError } from '../../lib/ids';
import type { ChargeInput, ChargeResult, PaymentGateway } from './service';

const TOKEN_PATH = '/authorization/v1/access-token/b2b';
const VA_PATH = '/virtual-accounts/bi-snap-va/v1.1/transfer-va/create-va';
const QRIS_PATH = '/snap-adapter/b2b/v1.0/qr/qr-mpm-generate';
const EWALLET_PATH = '/direct-debit/core/v1/debit/payment-host-to-host';

type DokuTokenResponse = { accessToken?: string; expiresIn?: number; responseMessage?: string };
type DokuApiResponse = Record<string, unknown> & {
  responseCode?: string;
  responseMessage?: string;
  partnerReferenceNo?: string;
  referenceNo?: string;
  qrContent?: string;
  webRedirectUrl?: string;
  virtualAccountData?: { virtualAccountNo?: string };
};

type DokuWebhookHeaders = {
  signature?: string;
  timestamp?: string;
  authorization?: string;
  partnerId?: string;
  requestId?: string;
  channelId?: string;
  path?: string;
};

let cachedToken: { value: string; expiresAt: number } | null = null;
let tokenRequest: Promise<string> | null = null;

function timestamp(): string {
  // DOKU accepts ISO-8601 timestamps with an explicit UTC offset.
  return new Date().toISOString();
}

function externalId(): string {
  return `${Date.now()}${randomBytes(8).toString('hex').replace(/[a-f]/g, '0')}`.slice(0, 32);
}

function amount(value: number): string {
  return `${value.toFixed(2)}`;
}

function signAsymmetric(clientId: string, time: string, privateKey: string): string {
  const signer = createSign('RSA-SHA256');
  signer.update(`${clientId}|${time}`);
  signer.end();
  return signer.sign(privateKey.replace(/\\n/g, '\n'), 'base64');
}

function signSymmetric(method: string, path: string, token: string, body: string, time: string): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const stringToSign = `${method}:${path}:${token}:${bodyHash}:${time}`;
  return createHmac('sha512', getEnv().DOKU_CLIENT_SECRET).update(stringToSign).digest('base64');
}

function secureEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) return cachedToken.value;
  if (tokenRequest) return tokenRequest;

  tokenRequest = (async () => {
    const env = getEnv();
    const time = timestamp();
    const response = await fetch(`${env.DOKU_BASE_URL}${TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CLIENT-KEY': env.DOKU_CLIENT_ID,
        'X-TIMESTAMP': time,
        'X-SIGNATURE': signAsymmetric(env.DOKU_CLIENT_ID, time, env.DOKU_MERCHANT_PRIVATE_KEY),
      },
      body: JSON.stringify({ grantType: 'client_credentials' }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await response.json().catch(() => ({}))) as DokuTokenResponse;
    if (!response.ok || !data.accessToken) {
      throw new AppError('PAYMENT_ERROR', `DOKU token request gagal: ${data.responseMessage ?? response.statusText}`);
    }

    const expiresIn = Number(data.expiresIn ?? 900);
    cachedToken = { value: data.accessToken, expiresAt: Date.now() + expiresIn * 1000 };
    return data.accessToken;
  })();

  try {
    return await tokenRequest;
  } finally {
    tokenRequest = null;
  }
}

async function dokuRequest(path: string, body: Record<string, unknown>, channelId?: string): Promise<DokuApiResponse> {
  const env = getEnv();
  const token = await getAccessToken();
  const time = timestamp();
  const requestId = externalId();
  const serializedBody = JSON.stringify(body);
  const response = await fetch(`${env.DOKU_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-PARTNER-ID': env.DOKU_CLIENT_ID,
      'X-TIMESTAMP': time,
      'X-EXTERNAL-ID': requestId,
      'X-SIGNATURE': signSymmetric('POST', path, token, serializedBody, time),
      ...(channelId ? { 'CHANNEL-ID': channelId } : {}),
    },
    body: serializedBody,
    signal: AbortSignal.timeout(20_000),
  });

  const data = (await response.json().catch(() => ({}))) as DokuApiResponse;
  if (!response.ok || (data.responseCode && !data.responseCode.startsWith('200'))) {
    throw new AppError('PAYMENT_ERROR', `DOKU payment request gagal: ${String(data.responseMessage ?? response.statusText)}`);
  }
  return data;
}

function makePartnerReference(orderNo: string): string {
  return `${orderNo}-${randomBytes(5).toString('hex').toUpperCase()}`.slice(0, 64);
}

function normalizeBankChannel(channel: string): string {
  const normalized = channel.trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,64}$/.test(normalized)) {
    throw new AppError('VALIDATION_ERROR', 'DOKU_VA_CHANNEL tidak valid.');
  }
  return normalized.startsWith('VIRTUAL_ACCOUNT_') ? normalized : `VIRTUAL_ACCOUNT_${normalized}`;
}

function normalizeWalletChannel(channel: string): string {
  const normalized = channel.trim().toUpperCase();
  const supported: Record<string, string> = {
    DANA: 'EMONEY_DANA_SNAP',
    SHOPEEPAY: 'EMONEY_SHOPEE_PAY_SNAP',
  };
  const result = supported[normalized] ?? normalized;
  if (!['EMONEY_DANA_SNAP', 'EMONEY_SHOPEE_PAY_SNAP'].includes(result)) {
    throw new AppError('VALIDATION_ERROR', 'DOKU hanya mengaktifkan channel e-wallet DANA dan ShopeePay pada adapter ini.');
  }
  return result;
}

export class DokuPaymentGateway implements PaymentGateway {
  readonly name = 'doku';

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    const env = getEnv();
    const partnerReferenceNo = makePartnerReference(input.orderNo);
    const validUpTo = input.expiresAt.toISOString();

    if (input.method === 'va') {
      const channel = normalizeBankChannel(env.DOKU_VA_CHANNEL);
      const partnerServiceId = env.DOKU_VA_PARTNER_SERVICE_ID.padStart(8, ' ');
      const customerNo = randomBytes(8).readBigUInt64BE().toString().slice(0, 18);
      const response = await dokuRequest(VA_PATH, {
        partnerServiceId,
        customerNo,
        virtualAccountNo: `${partnerServiceId}${customerNo}`,
        virtualAccountName: input.customerName.slice(0, 100) || 'Customer',
        trxId: partnerReferenceNo,
        totalAmount: { value: amount(input.amount), currency: 'IDR' },
        virtualAccountTrxType: 'C',
        expiredDate: validUpTo,
        additionalInfo: { channel, virtualAccountConfig: { reusableStatus: false } },
      }, 'H2H');
      const vaNumber = response.virtualAccountData?.virtualAccountNo;
      if (typeof vaNumber !== 'string' || !vaNumber.trim()) {
        throw new AppError('PAYMENT_ERROR', 'DOKU tidak mengembalikan nomor Virtual Account.');
      }
      return {
        gatewayRef: partnerReferenceNo,
        reference: vaNumber.trim(),
        instructions: `Transfer ke Virtual Account ${channel.replace('VIRTUAL_ACCOUNT_', '')} nomor ${vaNumber.trim()} sebesar Rp ${input.amount.toLocaleString('id-ID')} sebelum ${input.expiresAt.toLocaleString('id-ID')}.`,
        expiresAt: input.expiresAt,
        payload: { provider: 'doku', channel, partnerReferenceNo, response },
      };
    }

    if (input.method === 'qris') {
      const response = await dokuRequest(QRIS_PATH, {
        partnerReferenceNo,
        amount: { value: amount(input.amount), currency: 'IDR' },
        merchantId: env.DOKU_QRIS_MERCHANT_ID,
        terminalId: env.DOKU_QRIS_TERMINAL_ID,
        validityPeriod: validUpTo,
        additionalInfo: { postalCode: env.DOKU_QRIS_POSTAL_CODE, feeType: 1 },
      }, 'H2H');
      if (typeof response.qrContent !== 'string' || !response.qrContent) {
        throw new AppError('PAYMENT_ERROR', 'DOKU tidak mengembalikan konten QRIS.');
      }
      return {
        gatewayRef: partnerReferenceNo,
        reference: response.qrContent,
        instructions: 'Pindai QRIS menggunakan aplikasi pembayaran yang mendukung QRIS sebelum masa berlaku berakhir.',
        expiresAt: input.expiresAt,
        payload: { provider: 'doku', channel: 'QRIS', partnerReferenceNo, response },
      };
    }

    if (input.method === 'ewallet') {
      const channel = normalizeWalletChannel(env.DOKU_EWALLET_CHANNEL);
      const returnUrl = env.DOKU_RETURN_URL;
      const common = {
        partnerReferenceNo,
        validUpTo,
        pointOfInitiation: 'mweb',
        amount: { value: amount(input.amount), currency: 'IDR' },
        additionalInfo: { channel },
      };
      const body =
        channel === 'EMONEY_SHOPEE_PAY_SNAP'
          ? {
              ...common,
              urlParams: [{ url: returnUrl, type: 'PAY_RETURN', isDeepLink: 'N' }],
            }
          : {
              ...common,
              urlParam: { url: returnUrl, type: 'PAY_RETURN', isDeepLink: 'N' },
            };
      const response = await dokuRequest(EWALLET_PATH, body);
      if (typeof response.webRedirectUrl !== 'string' || !response.webRedirectUrl) {
        throw new AppError('PAYMENT_ERROR', 'DOKU tidak mengembalikan URL redirect e-wallet.');
      }
      return {
        gatewayRef: partnerReferenceNo,
        reference: response.webRedirectUrl,
        instructions: 'Lanjutkan pembayaran melalui aplikasi e-wallet. Setelah selesai, Anda akan diarahkan kembali ke halaman pesanan.',
        expiresAt: input.expiresAt,
        payload: { provider: 'doku', channel, partnerReferenceNo, redirectUrl: response.webRedirectUrl, response },
      };
    }

    throw new AppError('VALIDATION_ERROR', `Metode pembayaran ${input.method satisfies PaymentMethod} tidak didukung DOKU.`);
  }

  verifyWebhook(rawBody: string, signature: string | null): boolean {
    if (!signature) return false;
    let headers: DokuWebhookHeaders;
    try {
      headers = JSON.parse(signature) as DokuWebhookHeaders;
    } catch {
      return false;
    }
    if (!headers.signature || !headers.timestamp || !headers.authorization || !headers.path) return false;
    const token = headers.authorization.replace(/^Bearer\s+/i, '');
    const parsedBody = JSON.stringify(JSON.parse(rawBody));
    const expected = signSymmetric('POST', headers.path, token, parsedBody, headers.timestamp);
    return secureEqual(expected, headers.signature);
  }

  normalizeWebhook(rawBody: string, signature: string | null): WebhookPaymentInput {
    if (!signature) throw new AppError('UNAUTHORIZED', 'Header webhook DOKU tidak lengkap.');
    const headers = JSON.parse(signature) as DokuWebhookHeaders;
    const body = JSON.parse(rawBody) as {
      order?: { invoice_number?: string; amount?: number | string };
      transaction?: { status?: string; date?: string };
      originalPartnerReferenceNo?: string;
      partnerReferenceNo?: string;
      transAmount?: { value?: string };
      paidAmount?: { value?: string };
    };
    const gatewayRef = body.order?.invoice_number ?? body.originalPartnerReferenceNo ?? body.partnerReferenceNo;
    const rawAmount = body.order?.amount ?? body.paidAmount?.value ?? body.transAmount?.value;
    const amountValue = typeof rawAmount === 'number' ? rawAmount : Number.parseFloat(String(rawAmount ?? ''));
    const status = body.transaction?.status?.toUpperCase();
    const mappedStatus = status === 'SUCCESS' ? 'settled' : status === 'EXPIRED' ? 'expired' : 'failed';

    if (!headers.requestId || !gatewayRef || !Number.isFinite(amountValue) || !status) {
      throw new AppError('VALIDATION_ERROR', 'Payload notifikasi DOKU tidak lengkap.');
    }
    return {
      eventId: headers.requestId,
      gatewayRef,
      status: mappedStatus,
      amount: Math.round(amountValue),
      ...(body.transaction?.date ? { paidAt: body.transaction.date } : {}),
    };
  }
}
