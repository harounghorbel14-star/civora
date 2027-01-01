import type { Translator } from '@civora/i18n';
import { guideLoginUrl, type GuideMe } from '@/lib/guide-admin';

/** The console's sections and the officer's Guide roles (Phase 10 work package 8b; hand-offs, 11a). */
export function ConsoleNav({ t, lang, here, me }: { t: Translator; lang: string; here: 'corpus' | 'runs' | 'feedback' | 'handoffs'; me: GuideMe | null }) {
  const base = `/${lang}/workspace/guide`;
  // The sections the officer's Guide roles open (all of them while guide-ai has not named the roles): an agent has the
  // hand-offs only; an editor or an evaluator has the rest.
  const review = !me || me.roles.some((r) => r !== 'guide-agent');
  const agent = !me || me.roles.includes('guide-agent');
  const links = ([['corpus', base, 'gc.nav.corpus', review], ['runs', `${base}/runs`, 'gc.nav.runs', review], ['feedback', `${base}/feedback`, 'gc.nav.feedback', review],
    ['handoffs', `${base}/handoffs`, 'gc.nav.handoffs', agent]] as [typeof here, string, string, boolean][]).filter((l) => l[3]);
  return (
    <>
      <nav aria-label={t.t('gc.sections')}>
        <ul className="inline-list" data-testid="gc-sections">
          {links.map(([k, href, key]) => <li key={k}><a href={href} aria-current={k === here ? 'page' : undefined}>{t.t(key)}</a></li>)}
        </ul>
      </nav>
      <p className="notice notice-info" data-testid="gc-drafts">{t.t('gc.drafts')}</p>
      {me && <p data-testid="gc-roles" data-roles={me.roles.join(' ')} data-bound={me.bound ? 'true' : 'false'}>{t.t('gc.roles', { roles: me.roles.map((r) => t.t(`gc.role.${r}`)).join(', ') })}</p>}
    </>
  );
}

/**
 * What the page shows without the console: no Guide role or not the operator's tenant (403), a Guide sign-in that failed
 * (401: a link to an ordinary sign-in, never an automatic one), or guide-ai out of reach.
 */
export function NoConsole({ t, status, here }: { t: Translator; status: number; here: string }) {
  if (status === 401) return <p data-testid="gc-sign-in"><a href={guideLoginUrl(here, { interactive: '1' })}>{t.t('gc.signIn')}</a></p>;
  return <p role="status" data-testid={status === 403 ? 'gc-no-role' : 'gc-unavailable'}>{t.t(status === 403 ? 'gc.noRole' : 'gc.unavailable')}</p>;
}
