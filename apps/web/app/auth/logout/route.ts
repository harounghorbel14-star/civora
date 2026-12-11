import { NextResponse, type NextRequest } from 'next/server';
import { sessionCookie } from '@/lib/cookies';
import { isLang, type Lang } from '@/lib/locales';
import { endKeycloakSession } from '@/lib/oidc';
import { config, store } from '@/server/context';

/**
 * Sign-out, a form post from the page header. Ends the server-side session (and the health tokens it holds) and
 * Keycloak's session, deletes the session cookie, and asks the browser to clear this site's cache and storage
 * (ASVS 5.0 V14.3.1: `Clear-Site-Data`). A route handler rather than a server action, because only a response of its
 * own can carry that header. Cookies are not in the list: the device cookie stays (adaptive controls, doc phase-3/15)
 * and the session cookie is deleted here. A POST from this site only: the proxy refuses cross-site posts and the
 * Origin is checked here too.
 */
const CLEAR_SITE_DATA = '"cache", "storage"';

export async function POST(req: NextRequest): Promise<Response> {
  const cfg = config();
  if (req.headers.get('origin') !== new URL(cfg.appOrigin).origin) return new NextResponse(null, { status: 403 });
  const form = await req.formData().catch(() => null);
  const raw = form?.get('lang');
  const lang: Lang = typeof raw === 'string' && isLang(raw) ? raw : 'ar';
  const c = sessionCookie(cfg);
  const s = store().destroy(req.cookies.get(c.name)?.value);
  if (s) await endKeycloakSession(cfg, s.tokens);
  const res = NextResponse.redirect(new URL(`/${lang}?notice=signedOut`, cfg.appOrigin), 303);
  res.cookies.set(c.name, '', { ...c.options, maxAge: 0 });
  res.headers.set('clear-site-data', CLEAR_SITE_DATA);
  res.headers.set('cache-control', 'no-store');
  return res;
}
