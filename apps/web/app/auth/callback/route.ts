import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';
import { deviceCookie, pendingCookie, sessionCookie, validDeviceId } from '@/lib/cookies';
import { exchangeCode, newDpopKey, verifyIdToken } from '@/lib/oidc';
import { config, store } from '@/server/context';
import { interstitial, serializeCookie } from '@/server/interstitial';

/**
 * Back from Keycloak: the pending sign-in (single use) must match the state; the code is exchanged on the server and
 * the ID token's nonce checked. A new session id is issued every time (the previous session, if any, ends).
 */
export async function GET(req: NextRequest): Promise<Response> {
  const cfg = config();
  const jar = await cookies();
  const pc = pendingCookie(cfg);
  const sc = sessionCookie(cfg);
  const clearPending = serializeCookie(pc.name, '', { ...pc.options, maxAge: 0 });
  const pending = store().takePending(jar.get(pc.name)?.value);
  const q = req.nextUrl.searchParams;
  const lang = pending?.returnTo.split('/')[1] ?? 'ar';
  // A pending sign-in of the health client (Phase 7) is completed by its own callback only.
  if (!pending || pending.health || q.get('state') !== pending.state) return interstitial(`/${lang}?notice=signInFailed`, [clearPending]);
  const back = (notice: string) => `${pending.returnTo}${pending.returnTo.includes('?') ? '&' : '?'}notice=${notice}`;
  const code = q.get('code');
  if (!code) return interstitial(back(q.get('kc_action_status') === 'cancelled' ? 'cancelled' : 'signInFailed'), [clearPending]);
  try {
    const dpop = await newDpopKey(); // a new key per session: its tokens are bound to it (DPoP)
    const tokens = await exchangeCode(cfg, code, pending.verifier, dpop);
    const subject = await verifyIdToken(cfg, tokens.idToken, pending.nonce);
    store().destroy(jar.get(sc.name)?.value);
    const session = store().create(subject, tokens, dpop);
    const notice = q.get('kc_action_status') === 'success' ? 'actionDone' : pending.returnTo.includes('confirmed=1') ? 'stepUpDone' : null;
    // A browser without a device id gets one now (adaptive controls, doc phase-3/15); an existing one is kept.
    const dc = deviceCookie(cfg);
    const device = validDeviceId(jar.get(dc.name)?.value) ? [] : [serializeCookie(dc.name, randomBytes(32).toString('base64url'), dc.options)];
    return interstitial(notice ? back(notice) : pending.returnTo, [clearPending, serializeCookie(sc.name, session.id, sc.options), ...device]);
  } catch {
    return interstitial(back('signInFailed'), [clearPending]);
  }
}
