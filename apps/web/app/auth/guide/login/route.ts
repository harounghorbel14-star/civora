import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { guidePendingCookie } from '@/lib/cookies';
import { guideOidcConfig, hasGuideSignIn } from '@/lib/guide-admin';
import { pkce, pushAuthorization, randomToken } from '@/lib/oidc';
import { langOfPath, safeReturnTo } from '@/lib/redirects';
import { config, currentSession, loginUrl, store } from '@/server/context';

/**
 * Phase 10 work package 8b, the Workspace: signs the officer in to the Guide console's client (civora-guide-web), whose
 * tokens are for guide-ai only. 10b (P10-D8), the citizen app: the same for a person's history, with the citizens
 * realm's client of that name. Silent first (prompt=none, the Keycloak session of this sign-in); an ordinary sign-in
 * when Keycloak cannot do it silently. Only for a person already signed in: the callback checks it is the same sign-in.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const q = req.nextUrl.searchParams;
  const returnTo = safeReturnTo(q.get('returnTo'));
  if (!hasGuideSignIn(cfg)) return NextResponse.redirect(new URL(`/${langOfPath(returnTo)}`, cfg.appOrigin), 303);
  // The session cookie is SameSite=Strict: a link from another site arrives without it and goes to the ordinary sign-in.
  const session = await currentSession();
  if (!session) return NextResponse.redirect(new URL(loginUrl(returnTo), cfg.appOrigin), 303);
  const silent = q.get('interactive') !== '1';
  const { verifier, challenge } = pkce();
  const state = randomToken();
  const nonce = randomToken();
  const pendingId = store().putPending({ state, nonce, verifier, returnTo, guide: { silent, sessionId: session.id } });
  const c = guidePendingCookie(cfg);
  (await cookies()).set(c.name, pendingId, c.options);
  return NextResponse.redirect(await pushAuthorization(guideOidcConfig(cfg), { state, nonce, challenge, uiLocale: langOfPath(returnTo), reauth: false, silent }), 303);
}
