import { NextResponse, type NextRequest } from 'next/server';
import { healthNotice } from '@/lib/health';
import { isLang } from '@/lib/locales';
import { config, currentSession, store } from '@/server/context';
import { health } from '@/server/health';

/**
 * Finding PR-1: completes a health link through the national eID with the attempt kept in this session
 * (POST /v1/health/link/eid/{id}:complete). The bridge checks that the attempt is this account's, single use and recent,
 * redeems the code at the eID and verifies the ID token; this app sees only the outcome, never the national number.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const session = cfg.appMode === 'citizen' && cfg.healthUrl ? await currentSession() : null;
  const attempt = session?.healthEidAttempt;
  const lang = attempt && isLang(attempt.lang) ? attempt.lang : 'ar';
  const page = `/${lang}/health`;
  const to = (notice: string) => NextResponse.redirect(new URL(`${page}?notice=${notice}`, cfg.appOrigin), 303);
  if (!session || !attempt) return to('healthEidRejected');
  store().update(session.id, { healthEidAttempt: undefined }); // single use, whatever the outcome
  const q = req.nextUrl.searchParams;
  if (q.get('error')) return to('healthEidRejected');
  const r = await health(session, `/v1/health/link/eid/${encodeURIComponent(attempt.id)}:complete`, page,
    { method: 'POST', body: { code: q.get('code'), state: q.get('state') } });
  const reconfirmed = r.status === 200 && (r.body as { reconfirmed?: unknown } | null)?.reconfirmed === true;
  return to(healthNotice(r.status, r.body, reconfirmed ? 'healthEidReconfirmed' : 'healthEidLinked'));
}
