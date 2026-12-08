import { NextRequest, NextResponse } from 'next/server';
import { getNeonObject } from '@/lib/db/server';

const BRANDING_KEY_RE = /^[a-zA-Z0-9_-]+\/website-branding\/[a-zA-Z0-9._-]+$/;

export async function GET(request: NextRequest) {
  const key = (request.nextUrl.searchParams.get('key') ?? '').trim();
  if (!key || !BRANDING_KEY_RE.test(key) || key.includes('..')) {
    return NextResponse.json({ success: false, error: 'Invalid branding asset key.' }, { status: 400 });
  }

  try {
    const obj = await getNeonObject('profile-photos', key);
    if (!obj) {
      return NextResponse.json({ success: false, error: 'Branding asset not found.' }, { status: 404 });
    }

    return new NextResponse(Buffer.from(obj.bytes), {
      status: 200,
      headers: {
        'Content-Type': obj.contentType,
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Neon branding object retrieval failed:', error);
    return NextResponse.json({ success: false, error: 'Branding asset could not be loaded.' }, { status: 500 });
  }
}
