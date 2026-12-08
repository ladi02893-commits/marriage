import { createRemoteJWKSet, jwtVerify } from 'jose';

// 1. Neon Functions helpers
export function getNeonFunctionUrl(slug: string): string {
  const branchId = process.env.NEON_BRANCH_ID?.trim();
  const suffix = process.env.NEON_FUNCTION_HOST_SUFFIX?.trim();
  if (!branchId || !suffix) {
    throw new Error('NEON_BRANCH_ID and NEON_FUNCTION_HOST_SUFFIX are required to call Neon Functions.');
  }
  const cleanSlug = slug.trim().toLowerCase();
  if (!/^[a-z0-9]{1,20}$/.test(cleanSlug)) {
    throw new Error(`Invalid Neon Function slug: "${slug}"`);
  }
  return `https://${branchId}-${cleanSlug}${suffix}`;
}

export async function invokeNeonFunction(
  slug: string,
  path = '/',
  init?: RequestInit,
): Promise<{ status: number; text: string; url: string }> {
  const baseUrl = getNeonFunctionUrl(slug);
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, text, url };
}

// 2. Neon AI Gateway helpers (OpenAI-compatible /v1 dialect)
export function getNeonAiGatewayConfig(): { baseUrl: string; token: string } {
  const baseUrl = process.env.NEON_AI_GATEWAY_BASE_URL?.trim().replace(/\/+$/, '');
  const token = process.env.NEON_AI_GATEWAY_TOKEN?.trim();
  if (!baseUrl || !token) {
    throw new Error('NEON_AI_GATEWAY_BASE_URL and NEON_AI_GATEWAY_TOKEN are required.');
  }
  return { baseUrl, token };
}

export async function listAiGatewayModels(): Promise<{
  status: number;
  total: number;
  enabledCount: number;
  sampleModels: Array<{ id: string; enabled: boolean; unavailableReason?: string }>;
}> {
  const { baseUrl, token } = getNeonAiGatewayConfig();
  const res = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  const json = await res.json().catch(() => ({ data: [] }));
  const models: Array<Record<string, any>> = Array.isArray(json?.data) ? json.data : [];
  const enabledCount = models.filter((m) => m.enabled === true).length;
  return {
    status: res.status,
    total: models.length,
    enabledCount,
    sampleModels: models.slice(0, 5).map((m) => ({
      id: String(m.id ?? ''),
      enabled: Boolean(m.enabled),
      unavailableReason: typeof m.unavailable_reason === 'string' ? m.unavailable_reason : undefined,
    })),
  };
}

export async function chatWithAiGateway(
  model: string,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
): Promise<{ ok: boolean; status: number; content?: string; error?: string }> {
  const { baseUrl, token } = getNeonAiGatewayConfig();
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: json?.error?.message || json?.message || `AI Gateway returned HTTP ${res.status}`,
    };
  }
  return {
    ok: true,
    status: res.status,
    content: json?.choices?.[0]?.message?.content ?? '',
  };
}

// 3. Neon Auth JWKS helpers (existing bcrypt/JWT app auth stays primary for migrated users)
export function getNeonAuthConfig(): { baseUrl: string; jwksUrl: string } {
  const baseUrl = process.env.NEON_AUTH_BASE_URL?.trim();
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL?.trim();
  if (!baseUrl || !jwksUrl) {
    throw new Error('NEON_AUTH_BASE_URL and NEON_AUTH_JWKS_URL are required.');
  }
  return { baseUrl, jwksUrl };
}

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let cachedJwksUrl: string | null = null;

export async function verifyNeonAuthToken(token: string) {
  const { baseUrl, jwksUrl } = getNeonAuthConfig();
  if (!cachedJwks || cachedJwksUrl !== jwksUrl) {
    cachedJwks = createRemoteJWKSet(new URL(jwksUrl));
    cachedJwksUrl = jwksUrl;
  }
  const { payload } = await jwtVerify(token, cachedJwks, {
    issuer: new URL(baseUrl).origin,
  });
  return payload;
}

export async function checkNeonAuthJwks(): Promise<{ status: number; keyCount: number; baseUrl: string }> {
  const { baseUrl, jwksUrl } = getNeonAuthConfig();
  const res = await fetch(jwksUrl, { cache: 'no-store' });
  const json = await res.json().catch(() => ({ keys: [] }));
  const keys = Array.isArray(json?.keys) ? json.keys : [];
  return { status: res.status, keyCount: keys.length, baseUrl };
}
