import { createHmac, timingSafeEqual } from 'node:crypto';

type SignedStoragePayload = {
  b: string;
  k: string;
  exp: number;
};

const VALID_BUCKET_RE = /^[a-z0-9-]+$/;
const SAFE_KEY_RE = /^[a-zA-Z0-9/_.-]+$/;

function getSigningSecret(): string {
  const raw = process.env.JWT_SECRET?.trim() ?? '';
  const secret =
    (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
      ? raw.slice(1, -1).trim()
      : raw;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

function signPayload(encodedPayload: string): string {
  return createHmac('sha256', getSigningSecret())
    .update(encodedPayload)
    .digest('base64url');
}

export function createSignedStorageToken(
  bucket: string,
  key: string,
  expiresInSeconds: number,
): string {
  if (!VALID_BUCKET_RE.test(bucket)) {
    throw new Error(`Invalid storage bucket: ${bucket}`);
  }
  if (!key || !SAFE_KEY_RE.test(key) || key.includes('..')) {
    throw new Error('Invalid storage object key.');
  }
  const ttl = Math.max(60, Math.min(24 * 60 * 60, Math.floor(expiresInSeconds || 900)));
  const payload: SignedStoragePayload = {
    b: bucket,
    k: key.replace(/^\/+/, ''),
    exp: Math.floor(Date.now() / 1000) + ttl,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signPayload(encoded);
  return `${encoded}.${sig}`;
}

export function createSignedStorageUrl(
  bucket: string,
  key: string,
  expiresInSeconds = 900,
): string {
  const token = createSignedStorageToken(bucket, key, expiresInSeconds);
  return `/api/storage/file?token=${encodeURIComponent(token)}`;
}

export function verifySignedStorageToken(token: string): { bucket: string; key: string } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  try {
    const expectedSig = signPayload(encoded);
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SignedStoragePayload>;
    if (
      typeof parsed.b !== 'string' ||
      typeof parsed.k !== 'string' ||
      typeof parsed.exp !== 'number' ||
      !VALID_BUCKET_RE.test(parsed.b) ||
      !SAFE_KEY_RE.test(parsed.k) ||
      parsed.k.includes('..') ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    return { bucket: parsed.b, key: parsed.k };
  } catch {
    return null;
  }
}

export function isValidSignedStorageUrl(
  url: string,
  expectedBucket: string,
  expectedKey: string,
): boolean {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = url.startsWith('/')
      ? new URL(url, 'http://localhost')
      : new URL(url);
    if (parsed.pathname !== '/api/storage/file') return false;
    const token = parsed.searchParams.get('token') ?? '';
    const verified = verifySignedStorageToken(token);
    if (!verified) return false;
    return verified.bucket === expectedBucket && verified.key === expectedKey.replace(/^\/+/, '');
  } catch {
    return false;
  }
}
