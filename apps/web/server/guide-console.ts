import { notFound, redirect } from 'next/navigation';
import { guideAdminCall, GuideConsoleUnavailable, guideLoginUrl, GuideSignInRequired, hasGuideConsole, meOf, type GuideAdminResult, type GuideMe } from '@/lib/guide-admin';
import type { Session } from '@/lib/session';
import { config, correlationId, requireSession, store } from './context';

/** The Guide console's pages and actions (Phase 10 work package 8b): only in the Workspace with a guide-ai, signed in. */
export async function guideConsoleSession(here: string): Promise<Session> {
  if (!hasGuideConsole(config())) notFound();
  return requireSession(here);
}

/**
 * Calls guide-ai's admin API for the signed-in officer. Without a Guide token (or when guide-ai refuses it) the browser
 * goes through the console client's sign-in and comes back to this page; a guide-ai that cannot be reached answers 503.
 */
export async function guideAdmin<T = unknown>(
  session: Session, path: string, here: string, init: { method?: string; body?: unknown } = {}, signIn = true,
): Promise<GuideAdminResult<T>> {
  try {
    return await guideAdminCall<T>(config(), store(), session, path, { ...init, correlationId: await correlationId() });
  } catch (e) {
    // After a Guide sign-in that failed, no new attempt: a Keycloak session of another account would answer it the same
    // way, page after page. The page offers an ordinary sign-in instead (401).
    if (e instanceof GuideSignInRequired) {
      if (!signIn) return { status: 401, body: undefined as T };
      redirect(guideLoginUrl(here));
    }
    if (e instanceof GuideConsoleUnavailable || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'TypeError'))) return { status: 503, body: undefined as T };
    throw e;
  }
}

/**
 * Who the officer is for guide-ai, and their Guide roles; null when guide-ai cannot be reached or gives no roles. A page
 * shown with the notice of a failed Guide sign-in does not start another one.
 */
export async function guideMe(session: Session, here: string, notice?: string | string[]): Promise<{ me: GuideMe | null; status: number }> {
  const r = await guideAdmin(session, '/v1/admin/me', here, {}, notice !== 'guideSignInFailed' && notice !== 'guideOtherAccount');
  return { me: r.status === 200 ? meOf(r.body) : null, status: r.status };
}
