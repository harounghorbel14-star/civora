import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { caseTypesOf, type CaseTypeDef, type Sla } from '@/lib/cases';
import { LOCALES, type Lang } from '@/lib/locales';
import type { Session } from '@/lib/session';
import { config, core, requireSession } from './context';

/** Shared by the Workspace pages (P6-D1) and the citizen's request pages (P6-D2). */

/** A Workspace page: only in the Workspace deployment (APP_MODE=workspace), signed in. */
export async function workspaceSession(lang: Lang, here: string): Promise<Session> {
  if (config().appMode !== 'workspace') notFound();
  return requireSession(here);
}

/** A citizen page about requests: only in the citizen deployment, signed in. */
export async function citizenSession(here: string): Promise<Session> {
  if (config().appMode !== 'citizen') notFound();
  return requireSession(here);
}

/** The case types of the cell's country pack (public configuration), by code. */
export async function caseTypes(session: Session, here: string): Promise<Map<string, CaseTypeDef>> {
  const r = await core(session, '/v1/case-types', here);
  return new Map(r.status === 200 ? caseTypesOf(r.body).map((c) => [c.code, c]) : []);
}

/** Office names by unit id (public: names and jurisdictions only). */
export async function officeNames(session: Session, here: string): Promise<Map<string, unknown>> {
  const r = await core<{ unitId: string; name: unknown }[]>(session, '/v1/case-offices', here);
  return new Map(r.status === 200 && Array.isArray(r.body) ? r.body.map((o) => [o.unitId, o.name]) : []);
}

export const dateOf = (iso: string | null | undefined, lang: Lang, withTime = false): string =>
  iso ? formatDate(new Date(iso), LOCALES[lang], withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }) : '';

/** The deadline of a case as a message key and its date, for a column or a line of the summary. */
export function deadlineOf(sla: Sla, lang: Lang): { key: string; date: string; tone: 'ok' | 'late' | 'paused' | 'none' } {
  if (sla.pausedSince) return { key: 'ws.deadline.paused', date: dateOf(sla.pausedSince, lang), tone: 'paused' };
  if (!sla.dueAt) return { key: 'ws.deadline.none', date: '', tone: 'none' };
  if (sla.overdue) return { key: 'ws.deadline.overdue', date: dateOf(sla.dueAt, lang, true), tone: 'late' };
  return { key: 'ws.deadline.due', date: dateOf(sla.dueAt, lang, true), tone: 'ok' };
}
