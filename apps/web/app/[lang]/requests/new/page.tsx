import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { caseTypesOf, destinations, formFields, localised } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession } from '@/server/cases';
import { openRequest } from '../actions';

/** The notices a refused form comes back with (requests/actions.ts): the saved answers are shown only with one of them. */
const DRAFT_NOTICES = new Set(['requestInvalid', 'requestNotOffered', 'requestConflict', 'requestRefused', 'requestNotFound', 'requestUnavailable']);

/**
 * A new request (P6-D2): first what it is about (the case types some institution offers), then where it goes and the
 * form. The form is built from the case type's intake schema and labelled from its `form` section in the country pack
 * (P6-AC1: the three languages come from the pack, not from this app). The core validates the intake again.
 */
export default async function NewRequest({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/requests/new`;
  const session = await citizenSession(typeof sp.caseType === 'string' ? `${here}?caseType=${encodeURIComponent(sp.caseType)}` : here);
  const [types, offerings, offices] = await Promise.all([core(session, '/v1/case-types', here), core(session, '/v1/case-offerings', here), core(session, '/v1/case-offices', here)]);
  const offered = new Set(Array.isArray(offerings.body) ? (offerings.body as { caseType?: string }[]).map((o) => o.caseType) : []);
  const available = caseTypesOf(types.body).filter((c) => offered.has(c.code));
  const ct = available.find((c) => c.code === sp.caseType);
  if (!ct) {
    return (
      <section data-testid="request-choose">
        <h1>{t.t('req.new.title')}</h1>
        <Notice t={t} notice={sp.notice} />
        <h2>{t.t('req.new.choose')}</h2>
        {available.length === 0 ? <p data-testid="request-none">{t.t('req.new.noneOffered')}</p> : (
          <ul className="cards">
            {available.map((c) => (
              <li key={c.code}><a href={`${here}?caseType=${c.code}`} data-testid={`request-type-${c.code}`}>{localised(c.title, lang)}</a>
                {c.status === 'synthetic-development-only' ? <p className="hint">{t.t('ws.synthetic')}</p> : null}</li>
            ))}
          </ul>
        )}
      </section>
    );
  }
  // A form the core or this app refused comes back with the answers given and the fields to fix, while the address
  // carries the refusal's notice. It is not removed here: a page can be rendered more than once for one visit (the
  // server action's redirect, then the router), and the second rendering would lose it.
  const d = session.requestDraft;
  const draft = d && d.caseType === ct.code && typeof sp.notice === 'string' && DRAFT_NOTICES.has(sp.notice) && Date.now() - d.at < 30 * 60_000 ? d : undefined;
  const bad = new Set(draft?.invalid ?? []);
  const where = destinations(ct.code, offerings.body, offices.body, lang);
  const fields = formFields(ct, lang);
  const err = (name: string) => (bad.has(name) ? { 'aria-invalid': true as const, 'aria-describedby': `err-${name}` } : {});
  return (
    <section data-testid="request-form" data-case-type={ct.code}>
      <p><a href={`/${lang}/requests`}>{t.t('req.view.back')}</a></p>
      <h1>{localised(ct.title, lang)}</h1>
      <Notice t={t} notice={sp.notice} />
      {ct.status === 'synthetic-development-only' ? <p className="notice notice-info">{t.t('ws.synthetic')}</p> : null}
      {bad.size ? <p className="notice notice-danger" role="alert" data-testid="request-invalid">{t.t('req.new.invalid')}</p> : null}
      <form action={openRequest} className="stack">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="caseType" value={ct.code} />
        <label>{t.t('req.new.where')} {t.t('req.new.required')}
          <select name="where" required defaultValue={draft?.values.where ?? ''} data-testid="request-where" {...err('where')}>
            <option value="" disabled>{t.t('req.new.choose.option')}</option>
            {where.map((d) => <option key={d.value} value={d.value}>{t.t('req.new.whereOption', { institution: d.institution, office: d.office, area: d.jurisdiction })}</option>)}
          </select>
        </label>
        {bad.has('where') ? <p id="err-where" className="notice notice-danger">{t.t('req.new.fieldInvalid')}</p> : null}
        <fieldset>
          <legend>{t.t('req.new.fields')}</legend>
          <div className="stack">
            {fields.map((f) => {
              const name = `intake.${f.name}`;
              const value = draft?.values[name];
              const hintId = f.hint ? `hint-${f.name}` : undefined;
              const described = [hintId, bad.has(f.name) ? `err-${f.name}` : undefined].filter(Boolean).join(' ') || undefined;
              const common = { name, id: `f-${f.name}`, 'aria-describedby': described, ...(bad.has(f.name) ? { 'aria-invalid': true as const } : {}), 'data-testid': `field-${f.name}` };
              return (
                <div key={f.name}>
                  {f.control === 'checkbox' ? (
                    <label className="choice"><input type="checkbox" {...common} defaultChecked={value === 'on'} /> {f.label}</label>
                  ) : (
                    <label htmlFor={`f-${f.name}`}>{f.label}{f.required ? <> {t.t('req.new.required')}</> : null}</label>
                  )}
                  {f.hint ? <p id={hintId} className="hint">{f.hint}</p> : null}
                  {f.control === 'select' ? (
                    <select {...common} required={f.required} defaultValue={value ?? ''}>
                      <option value="">{t.t('req.new.choose.option')}</option>
                      {f.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  ) : f.control === 'textarea' ? (
                    <textarea {...common} required={f.required} minLength={f.minLength} maxLength={f.maxLength} rows={3} defaultValue={value ?? ''} />
                  ) : f.control === 'number' ? (
                    <input type="number" inputMode="numeric" {...common} required={f.required} min={f.min} max={f.max} step={1} defaultValue={value ?? ''} />
                  ) : f.control === 'date' ? (
                    <input type="date" {...common} required={f.required} defaultValue={value ?? ''} />
                  ) : f.control === 'text' ? (
                    <input type="text" {...common} required={f.required} minLength={f.minLength} maxLength={f.maxLength} pattern={f.pattern} defaultValue={value ?? ''} />
                  ) : null}
                  {bad.has(f.name) ? <p id={`err-${f.name}`} className="notice notice-danger">{t.t('req.new.fieldInvalid')}</p> : null}
                </div>
              );
            })}
          </div>
        </fieldset>
        {ct.documents.length ? (
          <>
            <h2>{t.t('req.new.documents')}</h2>
            <ul className="list">{ct.documents.map((d) => <li key={d.code}>{d.required ? t.t('req.new.documentRequired', { document: localised(d.label, lang) }) : localised(d.label, lang)}</li>)}</ul>
          </>
        ) : null}
        <p><button type="submit" data-testid="request-submit">{t.t('req.new.submit')}</button></p>
      </form>
    </section>
  );
}
