import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { healthPendingCookie } from '@/lib/cookies';
import { healthOidcConfig } from '@/lib/health';
import { exchangeCode, newDpopKey, verifyIdToken } from '@/lib/oidc';
import { config, store } from '@/server/context';
import { interstitial, serializeCookie } from '@/server/interstitial';

/**
 * Back from Keycloak for the health client (Phase 7). The pending sign-in (single use, health only) must match the
 * state; the code is exchanged on the server for tokens bound to a new DPoP key; the ID token must name the person of
 * this app's session (another account signed in at Keycloak is refused). The tokens are kept in the session, never
 * sent to the core. A silent attempt that comes back without a code becomes an ordinary sign-in.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const jar = await cookies();
  const pc = healthPendingCookie(cfg);
  const clearPending = serializeCookie(pc.name, '', { ...pc.options, maxAge: 0 });
  const pending = store().takePending(jar.get(pc.name)?.value);
  // The return from Keycloak is cross-site: the session cookie (SameSite=Strict) is not sent; the pending sign-in names it.
  const session = pending?.health ? store().get(pending.health.sessionId) : null;
  const q = req.nextUrl.searchParams;
  const lang = pending?.returnTo.split('/')[1] ?? 'ar';
  if (!pending?.health || q.get('state') !== pending.state || !session) return interstitial(`/${lang}?notice=signInFailed`, [clearPending]);
  const back = (notice: string) => `${pending.returnTo}${pending.returnTo.includes('?') ? '&' : '?'}notice=${notice}`;
  const code = q.get('code');
  // No code: a silent attempt (ours, recorded server-side) becomes one ordinary sign-in, whatever Keycloak's reason;
  // that one is never silent, so a second failure goes back to the page with a notice (no loop).
  if (!code) {
    return interstitial(pending.health.silent ? `/auth/health/login?${new URLSearchParams({ returnTo: pending.returnTo, interactive: '1' })}` : back('healthSignInFailed'), [clearPending]);
  }
  try {
    const hcfg = healthOidcConfig(cfg);
    const dpop = await newDpopKey(); // its own key: the bridge's tokens are not bound to the core's
    const tokens = await exchangeCode(hcfg, code, pending.verifier, dpop);
    const subject = await verifyIdToken(hcfg, tokens.idToken, pending.nonce);
    if (subject !== session.subject) return interstitial(back('healthOtherAccount'), [clearPending]);
    store().update(session.id, { health: { tokens, dpop } });
    return interstitial(pending.health.reauth ? back('stepUpDone') : pending.returnTo, [clearPending]);
  } catch {
    return interstitial(back('healthSignInFailed'), [clearPending]);
  }
}
