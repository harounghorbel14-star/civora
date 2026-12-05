import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { healthPendingCookie } from '@/lib/cookies';
import { healthOidcConfig } from '@/lib/health';
import { pkce, pushAuthorization, randomToken } from '@/lib/oidc';
import { langOfPath, safeReturnTo } from '@/lib/redirects';
import { config, currentSession, loginUrl, store } from '@/server/context';

/**
 * Phase 7, citizen app: signs the person in to the health client (civora-health-web), whose tokens are for the health
 * bridge only (P7-C8). Silent first (prompt=none, the Keycloak session of this sign-in); a re-authentication with
 * `reauth=1` (consent given or withdrawn, step-up); an ordinary sign-in when Keycloak cannot do it silently. Only for a
 * person already signed in to this app: the callback checks it is the same person.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const q = req.nextUrl.searchParams;
  const returnTo = safeReturnTo(q.get('returnTo'));
  if (cfg.appMode !== 'citizen' || !cfg.healthUrl) return NextResponse.redirect(new URL(`/${langOfPath(returnTo)}`, cfg.appOrigin), 303);
  // The session cookie is SameSite=Strict: a link from another site arrives without it and goes to the ordinary sign-in.
  const session = await currentSession();
  if (!session) return NextResponse.redirect(new URL(loginUrl(returnTo), cfg.appOrigin), 303);
  const reauth = q.get('reauth') === '1';
  const silent = !reauth && q.get('interactive') !== '1';
  const { verifier, challenge } = pkce();
  const state = randomToken();
  const nonce = randomToken();
  const pendingId = store().putPending({ state, nonce, verifier, returnTo, health: { silent, reauth, sessionId: session.id } });
  const c = healthPendingCookie(cfg);
  (await cookies()).set(c.name, pendingId, c.options);
  return NextResponse.redirect(await pushAuthorization(healthOidcConfig(cfg), { state, nonce, challenge, uiLocale: langOfPath(returnTo), reauth, silent }), 303);
}
