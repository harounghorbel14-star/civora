import { notFound, redirect } from 'next/navigation';
import { AccessEnded, fhirCall, healthCall, HealthSignInRequired, healthLoginUrl, HealthUnavailable, type HealthResult } from '@/lib/health';
import type { ClinicAccess, Session } from '@/lib/session';
import { config, correlationId, requireSession, store } from './context';

/** Shared by the patient's health pages (citizen app) and the clinic demo app (Phase 7, synthetic data only). */

/** A patient page: the citizen app with a health bridge configured, signed in. */
export async function patientSession(here: string): Promise<Session> {
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.healthUrl) notFound();
  return requireSession(here);
}

/** A clinic page: only in the clinic deployment (APP_MODE=clinic), signed in with civora-clinic. */
export async function clinicSession(here: string): Promise<Session> {
  if (config().appMode !== 'clinic') notFound();
  return requireSession(here);
}

/**
 * Calls the bridge for the signed-in person. Without a health token (or when the bridge refuses it) the browser goes
 * through the health client's sign-in and comes back to this page; a bridge that cannot be reached answers 503.
 */
export async function health<T = unknown>(session: Session, path: string, here: string, init: { method?: string; body?: unknown } = {}): Promise<HealthResult<T>> {
  try {
    return await healthCall<T>(config(), store(), session, path, { ...init, correlationId: await correlationId() });
  } catch (e) {
    if (e instanceof HealthSignInRequired) redirect(healthLoginUrl(config(), here));
    if (e instanceof HealthUnavailable || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'TypeError'))) return { status: 503, body: undefined as T };
    throw e;
  }
}

/** The clinic's current access, if it has not ended. */
export function currentAccess(session: Session, now = Date.now()): ClinicAccess | null {
  const a = session.clinicAccess;
  if (!a) return null;
  if (a.expiresAt <= now) {
    store().update(session.id, { clinicAccess: undefined });
    return null;
  }
  return a;
}

/** A FHIR read with the access's scoped token; an ended access is dropped (the page then says so). */
export async function fhir<T = unknown>(session: Session, access: ClinicAccess, path: string): Promise<HealthResult<T> | null> {
  try {
    return await fhirCall<T>(config(), session, access, path, await correlationId());
  } catch (e) {
    if (e instanceof AccessEnded) {
      store().update(session.id, { clinicAccess: undefined });
      return null;
    }
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'TypeError')) return { status: 503, body: undefined as T };
    throw e;
  }
}
