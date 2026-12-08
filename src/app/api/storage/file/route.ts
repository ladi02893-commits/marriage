import { NextRequest, NextResponse } from 'next/server';
import { getNeonObject } from '@/lib/db/server';
import { verifySignedStorageToken } from '@/lib/storage/signed-url';

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') ?? '';
  const verified = verifySignedStorageToken(token);
  if (!verified) {
    return NextResponse.json({ success: false, error: 'Invalid or expired file link.' }, { status: 403 });
  }

  try {
    const obj = await getNeonObject(verified.bucket, verified.key);
    if (!obj) {
      return NextResponse.json({ success: false, error: 'File not found.' }, { status: 404 });
    }

    return new NextResponse(Buffer.from(obj.bytes), {
      status: 200,
      headers: {
        'Content-Type': obj.contentType,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Neon Object Storage retrieval failed:', error);
    return NextResponse.json({ success: false, error: 'File could not be retrieved.' }, { status: 500 });
  }
}
