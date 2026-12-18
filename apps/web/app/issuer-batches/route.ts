import { NextResponse, type NextRequest } from 'next/server';
import { coreCall, SignedOut, StepUpRequired } from '@/lib/core';
import { diplomaRowsFromCsv, MAX_FILE_BYTES, rowProblemsOf, sendNotice, UUID } from '@/lib/diplomas';
import { isLang, type Lang } from '@/lib/locales';
import { browserContext, config, correlationId, currentSession, loginUrl, store } from '@/server/context';

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * Phase 9 week 6 (P9-API2; docs/phase-9/09): a diploma officer sends the university's CSV file of diplomas. A route
 * handler, not a server action: a file of 2,000 rows is larger than server actions accept (64 kB, next.config.ts); this
 * one takes at most 1 MiB, the core's and the gateway's limit. Same-site posts only (proxy.ts refuses a cross-site one;
 * the session cookie is SameSite=Strict). The file is read here, its rows sent to the core with the page's
 * Idempotency-Key, so sending twice is one batch. Nothing in a URL but a notice; refused rows are kept in the session.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const go = (path: string) => NextResponse.redirect(new URL(path, config().appOrigin), 303);
  if (config().appMode !== 'workspace') return new NextResponse(null, { status: 404 });
  const declared = Number(req.headers.get('content-length') ?? NaN);
  if (!Number.isFinite(declared) || declared > MAX_FILE_BYTES + 65_536) return go('/ar/workspace/issuer/batches/new?notice=diplomaFileTooLarge');
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return go('/ar/workspace/issuer/batches/new?notice=diplomaFileUnreadable');
  }
  const raw = form.get('lang');
  const lang: Lang = typeof raw === 'string' && isLang(raw) ? raw : 'ar';
  const page = `/${lang}/workspace/issuer/batches/new`;
  const session = await currentSession();
  if (!session) return go(loginUrl(page));
  const back = (notice: string, kept?: Omit<NonNullable<typeof session.diplomaUpload>, 'at' | 'notice'>) => {
    store().update(session.id, { diplomaUpload: kept ? { at: Date.now(), notice, ...kept } : undefined });
    return go(`${page}?notice=${notice}`);
  };
  const key = form.get('key'), issuer = form.get('issuer'), file = form.get('file');
  if (typeof key !== 'string' || !UUID.test(key) || typeof issuer !== 'string' || !SLUG.test(issuer)) return back('diplomaInvalid');
  if (!(file instanceof File) || file.size === 0) return back('diplomaFileMissing');
  if (file.size > MAX_FILE_BYTES) return back('diplomaFileTooLarge');
  const read = diplomaRowsFromCsv(await file.text());
  if (!read.ok) {
    const notice = read.error === 'columns' ? 'diplomaFileColumns' : read.error === 'too-many-rows' ? 'diplomaBatchTooMany' : read.error === 'empty' ? 'diplomaFileMissing' : 'diplomaFileUnreadable';
    return back(notice, read.error === 'columns' ? { unknown: read.unknown, missing: read.missing } : {});
  }
  let r: Awaited<ReturnType<typeof coreCall>>;
  try {
    r = await coreCall(config(), store(), session, `/v1/issuers/${issuer}/credentials:batch`,
      { method: 'POST', body: { rows: read.rows }, idempotencyKey: key, correlationId: await correlationId(), browser: await browserContext() });
  } catch (e) {
    if (e instanceof SignedOut) return go(loginUrl(page));
    if (e instanceof StepUpRequired) return back('stepUp');
    throw e;
  }
  const body = r.body as Record<string, unknown> | null;
  const code = body && typeof body.code === 'string' ? body.code : null;
  const notice = sendNotice(r.status, code);
  if ((r.status === 201 || r.status === 200) && body && typeof body.id === 'string' && UUID.test(body.id)) {
    store().update(session.id, { diplomaUpload: undefined });
    return go(`/${lang}/workspace/issuer/batches/${body.id}?notice=${notice}`);
  }
  if (notice === 'diplomaBatchProblems') {
    const p = rowProblemsOf(body);
    return back(notice, p ? { rows: p.rows, total: p.total } : {});
  }
  if (notice === 'diplomaBatchDuplicates') {
    const d = body && Array.isArray(body.duplicates) ? body.duplicates.filter((x): x is string => typeof x === 'string' && /^[A-Z0-9][A-Z0-9/-]{3,39}$/.test(x)).slice(0, 200) : [];
    return back(notice, { duplicates: d });
  }
  return back(notice);
}
