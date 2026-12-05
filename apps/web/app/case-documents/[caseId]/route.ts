import { NextResponse, type NextRequest } from 'next/server';
import { CODE, MAX_DOCUMENT_BYTES, uploadNotice, UUID } from '@/lib/cases';
import { coreFetch, SignedOut, StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { browserContext, config, correlationId, currentSession, loginUrl, store } from '@/server/context';

/**
 * The applicant adds a document to their request (P6-D2, P6-F2). A route handler, not a server action: server actions
 * take forms of up to 64 KB, a document up to 10 MB. The same protections as a server action: a POST from this site only
 * (the proxy refuses cross-site posts; the Origin is checked here too), the session's tokens, and post/redirect/get. The
 * core scans the file for malware, recognises its type by content and stores it encrypted; this only passes it on.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ caseId: string }> }): Promise<Response> {
  const cfg = config();
  const { caseId } = await params;
  if (cfg.appMode !== 'citizen' || !UUID.test(caseId)) return new NextResponse(null, { status: 404 });
  if (req.headers.get('origin') !== new URL(cfg.appOrigin).origin) return new NextResponse(null, { status: 403 });
  const to = (lang: Lang, notice: string) => NextResponse.redirect(new URL(`/${lang}/requests/${caseId}?notice=${notice}`, cfg.appOrigin), 303);
  // The page's language travels in the form's address, so that even a refusal before the body is read answers in it.
  const rawLang = req.nextUrl.searchParams.get('lang') ?? '';
  const lang: Lang = isLang(rawLang) ? rawLang : 'ar';
  const session = await currentSession();
  if (!session) return NextResponse.redirect(new URL(loginUrl(`/${lang}/requests/${caseId}`), cfg.appOrigin), 303);
  // Refuse a body that is plainly too large before reading it (a 10 MB file and its multipart envelope).
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_DOCUMENT_BYTES + 64 * 1024) return to(lang, 'documentTooLarge');
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return to(lang, 'documentInvalid');
  }
  const documentCode = form.get('documentCode');
  const file = form.get('file');
  if (typeof documentCode !== 'string' || !CODE.test(documentCode) || !(file instanceof File) || file.size === 0) return to(lang, 'documentInvalid');
  if (file.size > MAX_DOCUMENT_BYTES) return to(lang, 'documentTooLarge');
  const out = new FormData();
  out.set('documentCode', documentCode);
  out.set('file', file, (file.name || 'document').slice(0, 200));
  try {
    const res = await coreFetch(cfg, store(), session, `/v1/cases/${caseId}/documents`,
      { method: 'POST', form: out, correlationId: await correlationId(), browser: await browserContext() });
    await res.body?.cancel().catch(() => undefined);
    return to(lang, uploadNotice(res.status));
  } catch (e) {
    if (e instanceof SignedOut) return NextResponse.redirect(new URL(loginUrl(`/${lang}/requests/${caseId}`), cfg.appOrigin), 303);
    if (e instanceof StepUpRequired) return to(lang, 'stepUp');
    throw e;
  }
}
