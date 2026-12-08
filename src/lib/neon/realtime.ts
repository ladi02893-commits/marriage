import { createRealtime, rawSql } from '@neon/realtime/server';

function getDatabaseNameFromUrl(): string {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) return 'neondb';
  try {
    const pathname = new URL(raw).pathname.replace(/^\/+/, '');
    return pathname || 'neondb';
  } catch {
    return 'neondb';
  }
}

let cachedRealtime: ReturnType<typeof createRealtime> | null = null;

export function getNeonRealtime() {
  const secret = process.env.NEON_REALTIME_SECRET?.trim();
  const url = process.env.NEON_REALTIME_URL?.trim();
  if (!secret || !url) {
    throw new Error('NEON_REALTIME_URL and NEON_REALTIME_SECRET are required.');
  }
  if (!cachedRealtime) {
    cachedRealtime = createRealtime({
      secret,
      url,
      db: getDatabaseNameFromUrl(),
    });
  }
  return cachedRealtime;
}

export type LiveNotificationRow = {
  id: string;
  user_id: string;
  title: string;
  description: string;
  type: string;
  is_read: boolean;
  link_url: string | null;
  created_at: string;
};

export async function sealUserNotificationsQuery(userId: string) {
  const realtime = getNeonRealtime();
  const query = rawSql<LiveNotificationRow>(
    'SELECT id, user_id, title, description, type, is_read, link_url, created_at FROM public.notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30',
    [userId],
  );
  return realtime.seal({ query });
}
