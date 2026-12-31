import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { guidePendingCookie } from '@/lib/cookies';
import { guideOidcConfig, hasGuideSignIn, sameSignIn } from '@/lib/guide-admin';
import { exchangeCode, newDpopKey, verifyIdTokenClaims } from '@/lib/oidc';
import { config, store } from '@/server/context';
import { interstitial, serializeCookie } from '@/server/interstitial';

/**
 * Back from Keycloak for the Guide's client (Phase 10 work package 8b: the Workspace's console; 10b, P10-D8: a person's
 * history in the citizen app). The pending sign-in (single use, Guide only) must match the state; the code is exchanged
 * on the server for tokens bound to a new DPoP key; the ID token must be the same sign-in as this session (another
 * account signed in at Keycloak is refused): the same subject in the Workspace; in the citizen app, where the Guide's
 * subject is pairwise, the same Keycloak session (sid). The tokens are kept in the session and sent to guide-ai only. A
 * silent attempt that comes back without a code becomes an ordinary sign-in.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const jar = await cookies();
  const pc = guidePendingCookie(cfg);
  const clearPending = serializeCookie(pc.name, '', { ...pc.options, maxAge: 0 });
  const pending = store().takePending(jar.get(pc.name)?.value);
  // The return from Keycloak is cross-site: the session cookie (SameSite=Strict) is not sent; the pending sign-in names it.
  const session = pending?.guide ? store().get(pending.guide.sessionId) : null;
  const q = req.nextUrl.searchParams;
  const lang = pending?.returnTo.split('/')[1] ?? 'ar';
  if (!hasGuideSignIn(cfg) || !pending?.guide || q.get('state') !== pending.state || !session) return interstitial(`/${lang}?notice=signInFailed`, [clearPending]);
  const back = (notice: string) => `${pending.returnTo}${pending.returnTo.includes('?') ? '&' : '?'}notice=${cfg.appMode === 'citizen' ? notice.replace(/^guide/, 'guideHistory') : notice}`;
  const code = q.get('code');
  // No code: a silent attempt becomes one ordinary sign-in; that one is never silent, so a second failure goes back to
  // the page with a notice (no loop).
  if (!code) {
    return interstitial(pending.guide.silent ? `/auth/guide/login?${new URLSearchParams({ returnTo: pending.returnTo, interactive: '1' })}` : back('guideSignInFailed'), [clearPending]);
  }
  try {
    const gcfg = guideOidcConfig(cfg);
    const dpop = await newDpopKey(); // its own key: guide-ai's tokens are not bound to the core's
    const tokens = await exchangeCode(gcfg, code, pending.verifier, dpop);
    const claims = await verifyIdTokenClaims(gcfg, tokens.idToken, pending.nonce);
    if (!sameSignIn(cfg, session, claims)) return interstitial(back('guideOtherAccount'), [clearPending]);
    store().update(session.id, { guide: { tokens, dpop } });
    return interstitial(pending.returnTo, [clearPending]);
  } catch {
    return interstitial(back('guideSignInFailed'), [clearPending]);
  }
}
