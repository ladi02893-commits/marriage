import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/api-auth';
import { dbAdmin } from '@/lib/db/server';
import { sealUserNotificationsQuery } from '@/lib/neon/realtime';
import {
  checkNeonAuthJwks,
  invokeNeonFunction,
  listAiGatewayModels,
} from '@/lib/neon/services';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.response) return auth.response;

  const [postgres, fnHello, aiGateway, neonAuth, realtime] = await Promise.allSettled([
    dbAdmin.database.from('users').select('id', { count: 'exact', head: true }),
    invokeNeonFunction('hello', '/'),
    listAiGatewayModels(),
    checkNeonAuthJwks(),
    sealUserNotificationsQuery(auth.user.id),
  ]);

  return NextResponse.json({
    success: true,
    branch: process.env.NEON_BRANCH ?? null,
    branchId: process.env.NEON_BRANCH_ID ?? null,
    services: {
      postgres:
        postgres.status === 'fulfilled' && !postgres.value.error
          ? { ok: true, userCount: postgres.value.count ?? 0 }
          : { ok: false, error: postgres.status === 'rejected' ? String(postgres.reason) : postgres.value.error?.message },
      functions:
        fnHello.status === 'fulfilled'
          ? { ok: fnHello.value.status === 200, status: fnHello.value.status, body: fnHello.value.text, url: fnHello.value.url }
          : { ok: false, error: String(fnHello.reason) },
      aiGateway:
        aiGateway.status === 'fulfilled'
          ? { ok: aiGateway.value.status === 200, ...aiGateway.value }
          : { ok: false, error: String(aiGateway.reason) },
      auth:
        neonAuth.status === 'fulfilled'
          ? { ok: neonAuth.value.status === 200, ...neonAuth.value }
          : { ok: false, error: String(neonAuth.reason) },
      realtime:
        realtime.status === 'fulfilled'
          ? { ok: true, sealed: Boolean(realtime.value), url: process.env.NEON_REALTIME_URL ?? null }
          : { ok: false, error: String(realtime.reason) },
      objectStorage: {
        ok: Boolean(process.env.AWS_ENDPOINT_URL_S3 && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY),
        endpoint: process.env.AWS_ENDPOINT_URL_S3 ?? null,
        region: process.env.AWS_REGION ?? null,
      },
    },
  });
}
