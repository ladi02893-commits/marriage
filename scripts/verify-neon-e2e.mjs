import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SignJWT } from 'jose';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createRealtimeClient } from '@neon/realtime/client';

function loadEnvLocal() {
  const env = { ...process.env };
  for (const name of ['.env', '.env.local']) {
    const envPath = path.resolve(process.cwd(), name);
    if (!fs.existsSync(envPath)) continue;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (val && !env[key]) env[key] = val;
    }
  }
  return env;
}

const PORT = 3010;
const BASE = `http://127.0.0.1:${PORT}`;

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/customization`);
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Next.js server did not start on ${BASE} within ${timeoutMs}ms`);
}

async function main() {
  const env = loadEnvLocal();
  const nextBin = path.resolve(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
  const server = spawn(process.execPath, [nextBin, 'start', '-H', '127.0.0.1', '-p', String(PORT)], {
    env: { ...env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  server.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    await waitForServer();
    console.log(`[OK] Next.js production server listening on ${BASE}`);

    // 1. Public Postgres API routes
    const profilesRes = await fetch(`${BASE}/api/profiles`);
    const profilesJson = await profilesRes.json();
    console.log(`[1] Postgres /api/profiles -> HTTP ${profilesRes.status}, profiles=${profilesJson.data?.length ?? 0}`);

    const bureausRes = await fetch(`${BASE}/api/bureaus`);
    const bureausJson = await bureausRes.json();
    console.log(`[1] Postgres /api/bureaus -> HTTP ${bureausRes.status}, bureaus=${bureausJson.data?.length ?? 0}`);

    const loginCheck = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ladi02893@gmail.com', password: 'wrong-password-check' }),
    });
    const loginJson = await loginCheck.json();
    console.log(`[1] Auth /api/auth/login (Postgres + bcrypt check) -> HTTP ${loginCheck.status}, error="${loginJson.error}"`);

    // Mint valid Super Admin session cookie matching src/lib/auth.ts (user-ladi, sessionVersion: 3)
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const token = await new SignJWT({
      userId: 'user-ladi',
      email: 'ladi02893@gmail.com',
      role: 'SUPER_ADMIN',
      sessionVersion: 3,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(secret);
    const cookieHeader = `truepair_session=${token}`;

    const meRes = await fetch(`${BASE}/api/auth/me`, { headers: { Cookie: cookieHeader } });
    const meJson = await meRes.json();
    console.log(`[2] Auth /api/auth/me -> HTTP ${meRes.status}, email=${meJson.user?.email}, role=${meJson.user?.role}`);

    // 2. Live health of all 6 Neon services via /api/neon/health
    const healthRes = await fetch(`${BASE}/api/neon/health`, { headers: { Cookie: cookieHeader } });
    const healthJson = await healthRes.json();
    console.log('[3] /api/neon/health ->', JSON.stringify(healthJson, null, 2));

    // 3. Object Storage end-to-end: upload -> signed URL GET -> verify bytes -> delete
    const formData = new FormData();
    formData.append('purpose', 'profile-photos');
    formData.append('file', new File([TINY_PNG], 'e2e-test.png', { type: 'image/png' }));
    const uploadRes = await fetch(`${BASE}/api/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: formData,
    });
    const uploadJson = await uploadRes.json();
    console.log(`[4] Object Storage POST /api/upload -> HTTP ${uploadRes.status}, success=${uploadJson.success}, key=${uploadJson.key}`);
    if (!uploadRes.ok || !uploadJson.url || !uploadJson.key) {
      throw new Error(`Upload failed: ${JSON.stringify(uploadJson)}`);
    }

    const downloadRes = await fetch(`${BASE}${uploadJson.url}`);
    const downloadedBuf = Buffer.from(await downloadRes.arrayBuffer());
    const bytesMatch = downloadedBuf.equals(TINY_PNG);
    console.log(`[4] Object Storage GET /api/storage/file (signed) -> HTTP ${downloadRes.status}, contentType=${downloadRes.headers.get('content-type')}, bytes=${downloadedBuf.length}, exactMatch=${bytesMatch}`);
    if (!downloadRes.ok || !bytesMatch) {
      throw new Error('Downloaded object bytes did not match uploaded PNG');
    }

    // Clean up test object from Neon Object Storage
    const s3 = new S3Client({
      region: env.AWS_REGION || 'us-east-2',
      endpoint: env.AWS_ENDPOINT_URL_S3,
      forcePathStyle: true,
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      },
    });
    await s3.send(new DeleteObjectCommand({ Bucket: 'profile-photos', Key: uploadJson.key }));
    console.log(`[4] Object Storage cleanup deleted key=${uploadJson.key}`);

    // 4. Neon Realtime end-to-end: seal query via /api/realtime/notifications -> live WebSocket subscribe
    const rtRes = await fetch(`${BASE}/api/realtime/notifications`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    const rtJson = await rtRes.json();
    console.log(`[5] Realtime POST /api/realtime/notifications -> HTTP ${rtRes.status}, success=${rtJson.success}, hasSealed=${Boolean(rtJson.sealedQuery)}`);

    if (rtJson.success && rtJson.sealedQuery && rtJson.realtimeUrl) {
      const rtClient = createRealtimeClient({ url: rtJson.realtimeUrl });
      const sub = rtClient.subscribe(rtJson.sealedQuery);
      try {
        await sub.awaitRows(() => true, 15000);
        const snap = sub.getSnapshot();
        const rows = snap?.data ?? snap?.rows ?? [];
        console.log(`[5] Realtime WebSocket live snapshot received -> status=${snap?.status}, rows=${Array.isArray(rows) ? rows.length : 'unknown'}`);
      } finally {
        try { sub.unsubscribe?.(); } catch {}
        try { rtClient.close?.(); } catch {}
      }
    }
  } finally {
    server.kill('SIGTERM');
    if (stderr.trim()) {
      console.log('--- server stderr ---\n' + stderr.trim().slice(0, 800));
    }
  }
}

main().catch((err) => {
  console.error('E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
