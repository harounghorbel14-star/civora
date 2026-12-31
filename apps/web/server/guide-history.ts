import { headers } from 'next/headers';
import { GuideConsoleUnavailable, guideHistoryCall, GuideSignInRequired, type GuideAdminResult } from '@/lib/guide-admin';
import { clientAddress } from '@/lib/guide';
import type { Session } from '@/lib/session';
import { config, correlationId, store } from './context';

/**
 * A signed-in person's history with the Guide (10b, P10-D8; doc phase-10/13): guide-ai's /v1/guide/me routes, called
 * with the person's Guide token (citizens realm, bound to its own DPoP key). Never redirects by itself: without a Guide
 * token, or when guide-ai refuses it, the answer is 401 and the page offers to connect the Guide; 503 when guide-ai
 * cannot be reached.
 */
export async function guideHistory<T = unknown>(session: Session, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<GuideAdminResult<T>> {
  try {
    return await guideHistoryCall<T>(config(), store(), session, path, {
      ...init, correlationId: await correlationId(), client: clientAddress((await headers()).get('x-forwarded-for')),
    });
  } catch (e) {
    if (e instanceof GuideSignInRequired) return { status: 401, body: undefined as T };
    if (e instanceof GuideConsoleUnavailable || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'TypeError'))) return { status: 503, body: undefined as T };
    throw e;
  }
}
