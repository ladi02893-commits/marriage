import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossSiteMutation, requireUser } from '@/lib/api-auth';
import { sealUserNotificationsQuery } from '@/lib/neon/realtime';

export async function POST(request: NextRequest) {
  const crossSite = rejectCrossSiteMutation(request);
  if (crossSite) return crossSite;
  const auth = await requireUser();
  if (auth.response) return auth.response;

  try {
    const sealed = await sealUserNotificationsQuery(auth.user.id);
    return NextResponse.json({
      success: true,
      sealedQuery: sealed,
      realtimeUrl: process.env.NEON_REALTIME_URL ?? null,
    });
  } catch (error) {
    console.error('Failed to seal Neon Realtime notifications query:', error);
    return NextResponse.json(
      { success: false, error: 'Realtime notifications are currently unavailable.' },
      { status: 503 },
    );
  }
}
