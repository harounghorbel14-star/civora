import { NextResponse, type NextRequest } from 'next/server';
import { documentHeaders, fileNameOf, MEDIA_TYPES, UUID } from '@/lib/cases';
import { coreFetch, SignedOut, StepUpRequired } from '@/lib/core';
import { isLang } from '@/lib/locales';
import { browserContext, config, correlationId, currentSession, loginUrl, store } from '@/server/context';

/**
 * A case document (P6-F2), for the applicant or for staff who may see the case: the core decides (Cedar W1 and row-level
 * security), decrypts it and checks its recorded SHA-256. It is passed on as an attachment of one of the three accepted
 * types, never cached, and sandboxed; a refusal is a 404 that says nothing about the case; a fault of ours is a 503, never
 * "not found": the person's document is not lost (S11-21).
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ caseId: string; documentId: string }> }): Promise<Response> {
  const { caseId, documentId } = await params;
  if (!UUID.test(caseId) || !UUID.test(documentId)) return new NextResponse(null, { status: 404 });
  const raw = req.nextUrl.searchParams.get('lang') ?? '';
  const lang = isLang(raw) ? raw : 'ar';
  const back = config().appMode === 'workspace' ? `/${lang}/workspace/cases/${caseId}` : `/${lang}/requests/${caseId}`;
  const session = await currentSession();
  if (!session) return NextResponse.redirect(new URL(loginUrl(back), config().appOrigin), 303);
  let res: Response;
  try {
    res = await coreFetch(config(), store(), session, `/v1/cases/${caseId}/documents/${documentId}`,
      { accept: MEDIA_TYPES.join(', '), correlationId: await correlationId(), browser: await browserContext() });
  } catch (e) {
    if (e instanceof SignedOut) return NextResponse.redirect(new URL(loginUrl(back), config().appOrigin), 303);
    if (e instanceof StepUpRequired) return new NextResponse(null, { status: 403 });
    throw e;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    return new NextResponse(null, { status: res.status >= 500 ? 503 : 404, headers: { 'cache-control': 'no-store' } });
  }
  const headers = documentHeaders((res.headers.get('content-type') ?? '').split(';')[0]!.trim(), fileNameOf(res.headers.get('content-disposition')), res.headers.get('content-length'));
  if (!headers) {
    await res.body?.cancel().catch(() => undefined);
    return new NextResponse(null, { status: 502 });
  }
  return new NextResponse(res.body, { status: 200, headers });
}
