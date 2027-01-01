import type { LabelledDocument, RequestReadLog } from '@/lib/cases';
import { localised, readLine } from '@/lib/cases';
import type { Lang } from '@/lib/locales';
import type { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';

/**
 * Who was given this request, when, what and why (Phase 11, S11-3), newest first, from the core's hash-chained record.
 * The citizen sees "Staff member 1, 2…"; a supervisor of the office sees the colleague. `log` is null when the record
 * could not be read: said so, never shown as "nobody".
 */
export function RequestReads({ t, lang, log, documents, me = null }: { t: ReturnType<typeof translator>; lang: Lang; log: RequestReadLog | null; documents: LabelledDocument[]; me?: string | null }) {
  return (
    <div data-testid="request-reads" data-state={!log ? 'unavailable' : log.intact ? 'intact' : 'broken'}>
      <h2>{t.t('reads.title')}</h2>
      {!log ? <p role="status">{t.t('reads.unavailable')}</p> : (
        <>
          {!log.intact ? <p className="notice notice-danger" role="alert">{t.t('reads.broken')}</p> : null}
          {log.entries.length === 0 ? <p data-testid="request-reads-none">{t.t('reads.none')}</p> : (
            <table className="worklist">
              <caption className="visually-hidden">{t.t('reads.title')}</caption>
              <thead><tr><th scope="col">{t.t('reads.col.when')}</th><th scope="col">{t.t('reads.col.who')}</th><th scope="col">{t.t('reads.col.what')}</th><th scope="col">{t.t('reads.col.why')}</th></tr></thead>
              <tbody>
                {log.entries.map((e, i) => {
                  const l = readLine(e, me, (code) => localised(documents.find((d) => d.code === code)?.label, lang) || code);
                  return (
                    <tr key={i} data-purpose={e.purpose} data-what={e.what} data-times={e.times}>
                      <td><time dateTime={e.at}>{dateOf(e.at, lang, true)}</time>{e.times > 1 ? <><br /><span className="hint">{t.t('reads.times', { count: e.times, first: dateOf(e.firstAt, lang, true) })}</span></> : null}</td>
                      <td>{t.t(l.who[0], l.who[1])}</td>
                      <td>{t.t(l.what[0], l.what[1])}</td>
                      <td>{t.t(l.why)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {log.more ? <p className="hint">{t.t('reads.more')}</p> : null}
        </>
      )}
    </div>
  );
}
