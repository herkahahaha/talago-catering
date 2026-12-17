import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  parsePitiSignatureHeader,
  verifyPitiWebhookSignature,
} from '../../src/modules/payments/gateways/piti/signature';

const secret = 'whsec_test_secret_123';
const timestampSeconds = 1_798_000_000;
const nowMs = timestampSeconds * 1000;
const rawBody = '{"id":"evt_piti_001","type":"payment.paid"}';
// Fixed vector computed once with the documented formula HMAC-SHA256(secret, `${t}.${rawBody}`).
const fixedVector = '097ba35b89775567adc45abc8bc99e30ece06aa63b9a4a219bf6da42b0654141';

function header(t: number, v1: string): string {
  return `t=${t},v1=${v1}`;
}

describe('verifyPitiWebhookSignature', () => {
  it('menerima signature yang cocok dengan vektor tetap', () => {
    expect(
      verifyPitiWebhookSignature({ rawBody, header: header(timestampSeconds, fixedVector), secret, nowMs }),
    ).toBe(true);
  });

  it('menolak body yang sedikit berubah (spasi ditambahkan)', () => {
    expect(
      verifyPitiWebhookSignature({
        rawBody: rawBody.replace(':', ': '),
        header: header(timestampSeconds, fixedVector),
        secret,
        nowMs,
      }),
    ).toBe(false);
  });

  it('menolak body yang di-serialize ulang dengan urutan key berbeda', () => {
    const reordered = '{"type":"payment.paid","id":"evt_piti_001"}';
    expect(
      verifyPitiWebhookSignature({
        rawBody: reordered,
        header: header(timestampSeconds, fixedVector),
        secret,
        nowMs,
      }),
    ).toBe(false);
  });

  it('menolak secret yang salah', () => {
    expect(
      verifyPitiWebhookSignature({
        rawBody,
        header: header(timestampSeconds, fixedVector),
        secret: 'whsec_other',
        nowMs,
      }),
    ).toBe(false);
  });

  it('menolak timestamp yang bergeser lebih dari 300 detik ke masa lalu maupun masa depan', () => {
    const past = timestampSeconds - 301;
    const future = timestampSeconds + 301;
    const pastSig = createHmac('sha256', secret).update(`${past}.${rawBody}`).digest('hex');
    const futureSig = createHmac('sha256', secret).update(`${future}.${rawBody}`).digest('hex');

    expect(verifyPitiWebhookSignature({ rawBody, header: header(past, pastSig), secret, nowMs })).toBe(false);
    expect(verifyPitiWebhookSignature({ rawBody, header: header(future, futureSig), secret, nowMs })).toBe(
      false,
    );
  });

  it('menerima timestamp tepat di batas 300 detik', () => {
    const edge = timestampSeconds - 300;
    const sig = createHmac('sha256', secret).update(`${edge}.${rawBody}`).digest('hex');
    expect(verifyPitiWebhookSignature({ rawBody, header: header(edge, sig), secret, nowMs })).toBe(true);
  });

  it('menerima salah satu v1 saat Piti mengirim beberapa signature saat rotasi secret', () => {
    const headerWithTwo = `t=${timestampSeconds},v1=${'0'.repeat(64)},v1=${fixedVector}`;
    expect(verifyPitiWebhookSignature({ rawBody, header: headerWithTwo, secret, nowMs })).toBe(true);
  });

  it('menolak header kosong, null, dan format yang rusak', () => {
    expect(verifyPitiWebhookSignature({ rawBody, header: null, secret, nowMs })).toBe(false);
    expect(verifyPitiWebhookSignature({ rawBody, header: '', secret, nowMs })).toBe(false);
    expect(verifyPitiWebhookSignature({ rawBody, header: fixedVector, secret, nowMs })).toBe(false);
    expect(verifyPitiWebhookSignature({ rawBody, header: `t=abc,v1=${fixedVector}`, secret, nowMs })).toBe(
      false,
    );
    expect(verifyPitiWebhookSignature({ rawBody, header: `t=${timestampSeconds}`, secret, nowMs })).toBe(
      false,
    );
  });

  it('menolak signature dengan huruf kapital atau panjang berbeda tanpa melempar error', () => {
    expect(
      verifyPitiWebhookSignature({
        rawBody,
        header: header(timestampSeconds, fixedVector.toUpperCase()),
        secret,
        nowMs,
      }),
    ).toBe(false);
    expect(
      verifyPitiWebhookSignature({
        rawBody,
        header: header(timestampSeconds, fixedVector.slice(0, 10)),
        secret,
        nowMs,
      }),
    ).toBe(false);
  });
});

describe('parsePitiSignatureHeader', () => {
  it('mengurai timestamp dan daftar v1', () => {
    expect(parsePitiSignatureHeader(`t=${timestampSeconds},v1=abc,v1=def`)).toEqual({
      timestampSeconds,
      signatures: ['abc', 'def'],
    });
  });

  it('menolak t ganda', () => {
    expect(parsePitiSignatureHeader('t=1,t=2,v1=abc')).toBeNull();
  });
});
