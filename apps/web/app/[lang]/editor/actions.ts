'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { StepUpRequired } from '@/lib/core';
import { CATEGORY, CODE, type EditorVersion, editorVersionOf, parseDraft, SLUG, UUID } from '@/lib/editor';
import { isLang, type Lang } from '@/lib/locales';
import { config, core, currentSession, loginUrl, store } from '@/server/context';

/**
 * The editors' actions (P5-D2; doc phase-5/07): POST from this site only (server actions), post/redirect/get. Every
 * decision is the core's (roles, four-eyes, the content QA, the signature); the answer becomes a notice.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function editorSession(lang: Lang, page: string) {
  if (config().appMode !== 'editor') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(`/${lang}/${page}`));
  return s;
}

/** Why a typed draft was refused before it reached the core, as a notice. */
const DRAFT_NOTICE: Record<string, string> = { 'editor.draft.tooLarge': 'editorDraftTooLarge', 'editor.draft.notJson': 'editorDraftNotJson', 'editor.draft.shape': 'editorDraftShape' };

/** The core's answer as a notice: what happened, or why not. */
function noticeFor(status: number, done: string): string {
  if (status >= 200 && status < 300) return done;
  if (status === 403) return 'editorRefused';
  if (status === 409) return 'editorConflict';
  if (status === 404) return 'editorNotFound';
  if (status === 503) return 'editorUnavailable';
  return 'editorInvalid';
}

/** A new service with its first draft. A refused draft is kept in the session to fill the form again. */
export async function createService(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await editorSession(lang, 'editor/new');
  const code = str(form, 'code').trim(), slug = str(form, 'slug').trim(), category = str(form, 'category').trim(), text = str(form, 'draft');
  const parsed = parseDraft(text);
  if (!CODE.test(code) || !SLUG.test(slug) || !CATEGORY.test(category) || 'error' in parsed) {
    store().update(s.id, { editorDraft: { target: 'new', text: text.slice(0, 64_000) } });
    redirect(`/${lang}/editor/new?notice=${'error' in parsed ? DRAFT_NOTICE[parsed.error] : 'editorInvalid'}`);
  }
  const r = await core<{ id?: string }>(s, '/v1/admin/services', `/${lang}/editor/new`, { method: 'POST', body: { code, slug, category, draft: parsed.draft } });
  if (r.status === 201 && typeof r.body?.id === 'string' && UUID.test(r.body.id)) redirect(`/${lang}/editor/services/${r.body.id}/v/1?notice=editorSaved`);
  store().update(s.id, { editorDraft: { target: 'new', text } });
  redirect(`/${lang}/editor/new?notice=${noticeFor(r.status, 'editorSaved')}`);
}

const ACTIONS = ['save', 'submit', 'approve', 'request-changes', 'publish', 'new-version'] as const;

/** The approve form's three checks (each ticked) and the note of what was verified (10 to 2000 characters), or null. */
function attestationOf(form: FormData): { sources_checked: true; legal_basis_in_force: true; review_findings_confirmed: true; note: string } | null {
  const note = str(form, 'attest-note').trim();
  const ticked = ['attest-sources', 'attest-legal', 'attest-findings'].every((k) => str(form, k) === 'yes');
  return ticked && note.length >= 10 && note.length <= 2000 ? { sources_checked: true, legal_basis_in_force: true, review_findings_confirmed: true, note } : null;
}
const DONE: Record<(typeof ACTIONS)[number], string> = {
  save: 'editorSaved', submit: 'editorSubmitted', approve: 'editorApproved', 'request-changes': 'editorChangesRequested', publish: 'editorPublished', 'new-version': 'editorSaved',
};

/** One step of the workflow on one version: save the draft, submit, approve, request changes, publish, start a new version. */
export async function versionAction(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id'), v = Number(str(form, 'v')), action = str(form, 'action') as (typeof ACTIONS)[number];
  if (!UUID.test(id) || !Number.isInteger(v) || v < 1 || v > 9999 || !(ACTIONS as readonly string[]).includes(action)) redirect(`/${lang}/editor?notice=editorInvalid`);
  const here = `editor/services/${id}/v/${v}`;
  const s = await editorSession(lang, here);
  const back: (notice: string) => never = (notice) => redirect(`/${lang}/editor/services/${id}/v/${v}?notice=${notice}`);
  try {
    if (action === 'save') {
      const text = str(form, 'draft');
      const parsed = parseDraft(text);
      if ('error' in parsed) {
        store().update(s.id, { editorDraft: { target: `${id}/${v}`, text: text.slice(0, 64_000) } });
        back(DRAFT_NOTICE[parsed.error]!);
      }
      const r = await core(s, `/v1/admin/services/${id}/versions/${v}`, `/${lang}/${here}`, { method: 'PUT', body: parsed.draft });
      if (r.status !== 200) store().update(s.id, { editorDraft: { target: `${id}/${v}`, text } });
      back(noticeFor(r.status, DONE.save));
    }
    if (action === 'new-version') {
      // The next version starts as a copy of this one, for the editor to change; its change note must be rewritten.
      const cur = await core(s, `/v1/admin/services/${id}/versions/${v}`, `/${lang}/${here}`);
      const ver: EditorVersion | null = cur.status === 200 ? editorVersionOf(cur.body) : null;
      if (!ver) back(noticeFor(cur.status === 200 ? 400 : cur.status, ''));
      const next = ver.latestVersion + 1;
      const r = await core(s, `/v1/admin/services/${id}/versions/${next}`, `/${lang}/${here}`, { method: 'PUT', body: ver.draft });
      if (r.status === 200) redirect(`/${lang}/editor/services/${id}/v/${next}?notice=editorNewVersion`);
      back(noticeFor(r.status, ''));
    }
    const comment = str(form, 'comment').trim();
    if (action === 'request-changes' && (comment.length < 3 || comment.length > 2000)) back('editorCommentNeeded');
    // Approval carries the approver's attestation of the human review and legal verification (doc phase-5/12).
    const attestation = action === 'approve' ? attestationOf(form) : null;
    if (action === 'approve' && !attestation) back('editorAttestationNeeded');
    const r = await core(s, `/v1/admin/services/${id}/versions/${v}:${action}`, `/${lang}/${here}`,
      { method: 'POST', body: action === 'request-changes' ? { comment } : attestation ? { attestation } : {} });
    back(noticeFor(r.status, DONE[action]));
  } catch (e) {
    if (e instanceof StepUpRequired) back('stepUp');
    throw e;
  }
}

/** A reader's error report: accepted (a new version will correct the page) or rejected, with the editor's note. */
export async function decideReport(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await editorSession(lang, 'editor/reports');
  const id = str(form, 'id'), decision = str(form, 'decision'), note = str(form, 'note').trim();
  if (!UUID.test(id) || (decision !== 'accept' && decision !== 'reject') || (note && (note.length < 3 || note.length > 1000))) redirect(`/${lang}/editor/reports?notice=editorInvalid`);
  const r = await core(s, `/v1/admin/content-errors/${id}:${decision}`, `/${lang}/editor/reports`, { method: 'POST', body: note ? { note } : {} });
  redirect(`/${lang}/editor/reports?notice=${noticeFor(r.status, 'editorReportDecided')}`);
}

/** A source the drafts can cite (P5-DB4): an official page, or a legal text with its official journal reference. */
export async function addSource(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await editorSession(lang, 'editor/sources');
  const kind = str(form, 'kind'), title = str(form, 'title').trim(), publisher = str(form, 'publisher').trim(), url = str(form, 'url').trim();
  const jort = str(form, 'jort_reference').trim(), language = str(form, 'language'), accessedOn = str(form, 'accessed_on');
  const ok = (kind === 'official-page' || kind === 'legal-text') && title.length >= 3 && title.length <= 400 && publisher.length >= 2 && publisher.length <= 200
    && /^https:\/\/\S+$/.test(url) && url.length <= 500 && ['ar', 'fr', 'en'].includes(language) && /^\d{4}-\d{2}-\d{2}$/.test(accessedOn)
    && (kind === 'legal-text') === (jort.length >= 3) && jort.length <= 200;
  if (!ok) redirect(`/${lang}/editor/sources?notice=editorInvalid`);
  const r = await core(s, '/v1/admin/sources', `/${lang}/editor/sources`,
    { method: 'POST', body: { kind, title, publisher, url, language, accessed_on: accessedOn, ...(jort ? { jort_reference: jort } : {}) } });
  redirect(`/${lang}/editor/sources?notice=${noticeFor(r.status, 'editorSaved')}`);
}
