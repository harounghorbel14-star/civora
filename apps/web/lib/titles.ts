/**
 * The document title of every page (WCAG 2.2 SC 2.4.2, Page Titled): the page's own heading, then the app's name.
 * Chosen from the path by its longest known prefix, so a case or a procedure page carries the title of its section.
 */
const TITLES: [prefix: string, key: string][] = [
  ['appointments/new', 'appt.new.title'],
  ['appointments', 'appt.title'],
  ['benefits', 'claims.title'],
  ['requests/new', 'req.new.title'],
  ['requests', 'req.title'],
  ['payments', 'pay.view.title'],
  ['receipts', 'rcpt.title'],
  ['notifications', 'inbox.title'],
  ['profile', 'profile.title'],
  ['security', 'security.title'],
  ['identity', 'identity.title'],
  ['mandates', 'mandates.title'],
  ['wallet/diplomas', 'dipl.wallet.title'],
  ['wallet', 'wallet.title'],
  // Phase 9 week 7: a diploma's verification link, and the employer's offline page (docs/phase-9/10).
  ['verify', 'verify.title'],
  ['employer', 'employer.title'],
  ['status', 'status.title'],
  ['services/search', 'services.search.title'],
  // Phase 10 work package 10b: a notice explained (docs/phase-10/14), before the Guide (docs/phase-10/08).
  ['guide/notice', 'gn.title'],
  ['guide/handoff', 'ho.title'],
  // Phase 10 work package 8: the Guide (docs/phase-10/08).
  ['guide', 'guide.title'],
  ['services/report', 'services.report.title'],
  ['recover/phone', 'recover.phone.title'],
  ['recover', 'recover.title'],
  ['verifier/requests', 'verifier.request.title'],
  ['verifier', 'verifier.title'],
  ['editor/new', 'editor.newService.title'],
  ['editor/sources', 'editor.sources.title'],
  ['editor/reports', 'editor.reports.title'],
  ['editor', 'editor.title'],
  ['workspace/dashboard', 'ws.dash.title'],
  ['workspace/alerts', 'ws.alerts.title'],
  ['workspace/recovery', 'ws.recovery.title'],
  ['workspace/counter-mandate', 'ws.counterMandate.title'],
  ['workspace/minor-mandate', 'ws.minorMandate.title'],
  ['workspace/counter-revocation', 'ws.counterRevocation.title'],
  ['workspace/appointments', 'ws.appt.title'],
  ['workspace/reconciliation', 'recon.title'],
  ['workspace/payment-alerts', 'payAlerts.title'],
  // Phase 9 week 6: an institution issuing diplomas (docs/phase-9/09).
  ['workspace/issuer/batches/new', 'dipl.new.title'],
  ['workspace/issuer/batches', 'dipl.batch.title'],
  ['workspace/issuer', 'dipl.title'],
  // Phase 10 work package 8b: the Guide console (docs/phase-10/09).
  ['workspace/guide/handoffs', 'gc.ho.title'],
  ['workspace/guide/runs', 'gc.runs.title'],
  ['workspace/guide/feedback', 'gc.fb.title'],
  ['workspace/guide', 'gc.title'],
  ['workspace', 'ws.queue.title'],
  ['health/access-log', 'health.log.title'],
  ['health/privacy', 'health.privacy.title'],
  ['health', 'health.title'],
  ['clinic/supervision', 'supervision.title'],
  ['clinic', 'clinic.title'],
];

/** The message key of the page's title for a path such as `/fr/requests/<id>`; `home.title` for the home page, null if unknown. */
export function titleKeyOf(path: string): string | null {
  const rest = path.split('?')[0].split('/').filter(Boolean).slice(1).join('/');
  if (rest === '') return 'home.title';
  let best: [string, string] | undefined;
  for (const entry of TITLES) {
    if ((rest === entry[0] || rest.startsWith(`${entry[0]}/`)) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return best ? best[1] : null;
}

/** "Page — App". An address that no page answers has the title of the "not found" page (app/[lang]/[...address]). */
export function pageTitle(t: { t: (key: string) => string }, path: string): string {
  return `${t.t(titleKeyOf(path) ?? 'error.notFound')} — ${t.t('app.name')}`;
}
