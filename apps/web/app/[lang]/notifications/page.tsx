import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { inboxOf, sentChannels, UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';
import { markMessageRead } from '../requests/actions';

/**
 * The citizen's messages (P6-D5): every change to a request or an appointment, in the page's language, newest first,
 * with whether the e-mail and SMS for the same change were sent. Marked read one at a time.
 */
export default async function Inbox({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/notifications`;
  const session = await citizenSession(here);
  const r = await core(session, `/v1/me/notifications?lang=${lang}`, here);
  const inbox = r.status === 200 ? inboxOf(r.body) : null;
  return (
    <section data-testid="inbox">
      <h1>{t.t('inbox.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('inbox.intro')}</p>
      {inbox === null ? <p role="status" data-testid="inbox-unavailable">{t.t('inbox.unavailable')}</p> : (
        <>
          <p data-testid="inbox-unread" data-unread={inbox.unread}>{t.t('inbox.unread', { count: inbox.unread })}</p>
          {inbox.items.length === 0 ? <p data-testid="inbox-empty">{t.t('inbox.empty')}</p> : (
            <ul className="list">
              {inbox.items.map((m) => {
                const sent = sentChannels(m.delivery);
                return (
                  <li key={m.id} data-testid="inbox-item" data-event={m.event} data-template={m.template ?? ''} data-about={m.about?.id ?? ''} data-read={m.read ? 'yes' : 'no'} className={m.read ? undefined : 'unread'}>
                    {!m.read ? <><span className="visually-hidden">{t.t('inbox.new')}: </span></> : null}
                    {m.title ? <strong>{m.title}</strong> : null} <time dateTime={m.at}>{dateOf(m.at, lang, true)}</time>
                    <p>{m.text}</p>
                    {sent.length ? <p className="hint">{t.t('inbox.delivery', { channels: sent.map((c) => t.t(`inbox.channel.${c}`)).join(lang === 'ar' ? '، ' : ', ') })}</p> : null}
                    <div className="row">
                      {m.about.kind === 'case' && UUID.test(m.about.id) ? <a href={`/${lang}/requests/${m.about.id}`}>{t.t('inbox.openRequest')}</a> : null}
                      {m.about.kind === 'appointment' && UUID.test(m.about.id) ? <a href={`/${lang}/appointments/${m.about.id}`} data-testid="inbox-open-appointment">{t.t('inbox.openAppointment')}</a> : null}
                      {m.about.kind === 'payment' && UUID.test(m.about.id) ? <a href={`/${lang}/payments/${m.about.id}`} data-testid="inbox-open-payment">{t.t('inbox.openPayment')}</a> : null}
                      {m.about.kind === 'claim' && UUID.test(m.about.id) ? <a href={`/${lang}/benefits/${m.about.id}`} data-testid="inbox-open-claim">{t.t('inbox.openClaim')}</a> : null}
                      {!m.read ? (
                        <form action={markMessageRead}>
                          <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={m.id} />
                          <button type="submit" className="link" data-testid="inbox-mark-read">{t.t('inbox.markRead')}</button>
                        </form>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
