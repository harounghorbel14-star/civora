#!/usr/bin/env node
/**
 * The register of security findings (Phase 11, P11-A2; docs/phase-11/02). security/findings.json holds every finding of
 * every phase with its dates. The records (docs/phase-N) keep the explanation; this check keeps the two together:
 *   - every finding of a findings table in docs/ is in the register, with the same severity, and the register never says
 *     closed where the record says open;
 *   - every entry is well formed, and its record names it;
 *   - a risk is "accepted" only by a named person, on a date, until a date. Past that date it counts as open again.
 *   node scripts/check-findings.mjs            check; prints what is open and when it is due. Exit 1 on a bad register.
 *   node scripts/check-findings.mjs --gate     as above, and exit 1 while a critical or high finding is open (P11-SEC1)
 *   --on YYYY-MM-DD                            as of that day (default: today, UTC)
 * An overdue finding is a warning here, not a failure: the times are PROPOSED until the founder confirms them (Q11-3).
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const DAY = 86_400_000;
/** S7-14 since Phase 7; SR-3 in Phase 3 and SR6-1 in Phase 6. */
const ID = /^(S\d+|SR\d*)-\d+$/;
const plain = (c) => (c ?? '').replace(/\*/g, '').trim().toLowerCase();

function isDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The findings of every Markdown table that has a Severity and a Status column and ids like S7-14, SR-3 or SR6-1. */
export function findingsInMarkdown(text) {
  const rows = [];
  let columns = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) { columns = null; continue; }
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    if (columns === null) { columns = cells; continue; }
    const severity = columns.indexOf('Severity');
    const status = columns.indexOf('Status');
    if (severity < 0 || status < 0 || !ID.test(plain(cells[0]).toUpperCase())) continue;
    rows.push({ id: plain(cells[0]).toUpperCase(), severity: plain(cells[severity]).match(/^[a-z]+/)?.[0] ?? '', status: plain(cells[status]) });
  }
  return rows;
}

/** open, accepted or closed on the day asked. An acceptance ends with its last day. */
export function stateOn(finding, today) {
  if (finding.status === 'accepted' && finding.acceptance?.until < today) return 'open';
  return finding.status;
}

/** The last day to close it, or null where no time is set for its severity. */
export function dueDate(finding, remediationDays) {
  const days = remediationDays[finding.severity];
  return days === undefined ? null : addDays(finding.opened, days);
}

/** Every reason the register cannot be trusted. `readRecord` gives a record's text, or null. */
export function problems(register, documented, readRecord, today) {
  const out = [];
  const seen = new Map();
  for (const s of ['critical', 'high']) {
    const d = register.remediationDays?.[s];
    if (!Number.isInteger(d) || d < 1) out.push(`remediationDays.${s} must be a whole number of days`);
  }
  for (const f of register.findings ?? []) {
    const bad = (m) => out.push(`${f.id ?? '(no id)'}: ${m}`);
    if (!ID.test(f.id ?? '')) bad('the id must look like S11-1, SR-3 or SR6-1');
    if (seen.has(f.id)) bad('the id is used twice');
    seen.set(f.id, f);
    if (!f.title) bad('a title is needed');
    if (!SEVERITIES.includes(f.severity)) bad(`unknown severity "${f.severity}"`);
    if (!isDay(f.opened) || f.opened > today) bad('"opened" must be a real day, not in the future');
    if (!['open', 'accepted', 'closed'].includes(f.status)) bad(`unknown status "${f.status}"`);
    if (f.status === 'closed') {
      if (!isDay(f.closed) || f.closed > today || f.closed < f.opened) bad('"closed" must be a real day, from "opened" to today');
    } else {
      if (f.closed !== undefined) bad('only a closed finding has a closing day');
      if (!f.owner) bad('an owner is needed until it is closed');
    }
    if (f.status === 'accepted') {
      const a = f.acceptance ?? {};
      if (!a.by || !a.reason || !isDay(a.on) || !isDay(a.until) || a.on > today || a.until < a.on) {
        bad('an accepted risk needs the person (by), the reason, the day (on) and an end day (until)');
      }
    } else if (f.acceptance !== undefined) bad('only an accepted finding has an acceptance');
    for (const v of f.vulnerabilities ?? []) if (!/^(CVE-\d{4}-\d{4,}|GHSA(-[a-z0-9]{4}){3})$/.test(v)) bad(`"${v}" is not a vulnerability id`);
    const record = f.record ? readRecord(f.record) : null;
    if (record === null) bad(`its record ${f.record ?? ''} does not exist`);
    else if (!new RegExp(`\\b${f.id}\\b`).test(record)) bad(`its record ${f.record} does not name it`);
  }
  for (const d of documented) {
    const f = seen.get(d.id);
    if (!f) { out.push(`${d.id}: in ${d.file}, not in the register`); continue; }
    if (f.severity !== d.severity) out.push(`${d.id}: ${f.severity} in the register, ${d.severity || 'nothing'} in ${d.file}`);
    if (f.status === 'closed' && /^(open|draft)/.test(d.status)) out.push(`${d.id}: closed in the register, open in ${d.file}`);
    if (f.status !== 'closed' && /^(fixed|built|done|closed)/.test(d.status)) out.push(`${d.id}: ${f.status} in the register, finished in ${d.file}`);
  }
  return out;
}

/** What is not closed, the most urgent first. */
export function outstanding(register, today) {
  return register.findings
    .map((f) => ({ ...f, state: stateOn(f, today), due: dueDate(f, register.remediationDays) }))
    .filter((f) => f.state !== 'closed')
    .map((f) => ({ ...f, overdue: f.state === 'open' && f.due !== null && f.due < today }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.opened.localeCompare(b.opened) || a.id.localeCompare(b.id));
}

function markdownFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? markdownFiles(p) : e.name.endsWith('.md') ? [p] : [];
  });
}

function main(args) {
  const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
  const on = args.indexOf('--on');
  const today = on < 0 ? new Date().toISOString().slice(0, 10) : args[on + 1];
  if (!isDay(today)) { console.error('--on needs a day, for example 2027-01-09'); return 2; }
  const register = JSON.parse(readFileSync(join(root, 'security/findings.json'), 'utf8'));
  const documented = markdownFiles(join(root, 'docs')).flatMap((p) =>
    findingsInMarkdown(readFileSync(p, 'utf8')).map((f) => ({ ...f, file: relative(root, p) })));
  const wrong = problems(register, documented, (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null), today);
  if (wrong.length > 0) {
    console.error(`The register of findings is wrong:\n${wrong.map((w) => `  - ${w}`).join('\n')}`);
    return 1;
  }
  const left = outstanding(register, today);
  const serious = left.filter((f) => f.state === 'open' && (f.severity === 'critical' || f.severity === 'high'));
  const overdue = left.filter((f) => f.overdue);
  const table = [
    `### Security findings on ${today}`, '',
    `${register.findings.length} recorded, ${left.length} not closed, ${serious.length} critical or high, ${overdue.length} overdue (times PROPOSED, Q11-3).`, '',
    '| Finding | Severity | Since | Due | Owner | |', '|---|---|---|---|---|---|',
    ...left.map((f) => `| ${f.id} ${f.title} | ${f.severity} | ${f.opened} | ${f.due ?? '—'} | ${f.owner} | ${f.overdue ? '**overdue**' : f.state === 'accepted' ? `accepted until ${f.acceptance.until}` : ''} |`), '',
  ].join('\n');
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
  if (process.env.GITHUB_ACTIONS) for (const f of overdue) console.log(`::warning title=Overdue security finding::${f.id} ${f.title} (due ${f.due})`);
  if (args.includes('--gate') && serious.length > 0) {
    console.error(`Gate NOT passed: ${serious.map((f) => f.id).join(', ')} still open (P11-SEC1).`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
