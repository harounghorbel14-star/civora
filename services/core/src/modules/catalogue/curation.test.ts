import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { apiDraft, readCuration } from '../../tools/load-curation';
import { blocking, contentQa } from './content-qa';

/** The repository root (the curation files live in content/tn/curation). */
function repoRoot(): string {
  let d = __dirname;
  while (!existsSync(join(d, 'pnpm-workspace.yaml'))) d = dirname(d);
  return d;
}
const files = readCuration(join(repoRoot(), 'content', 'tn', 'curation'));
const sources = files.flatMap((f) => f.sources);
const procedures = files.flatMap((f) => f.procedures);

/**
 * The curated procedures (P5-D5; doc phase-5/09), checked on every change, before anyone loads them: the automated
 * content QA of the catalogue (P5-T1) on each draft, 100 % citation coverage, both languages, and the evidence rules
 * of the curation (sources read, missing information stated, blocked items with their reason).
 */
describe('curated procedures (P5-D5)', () => {
  it('the sources: unique keys and addresses, official pages on .tn addresses, read on a stated date, a JORT reference for legal texts', () => {
    assert.ok(sources.length > 0);
    assert.equal(new Set(sources.map((s) => s.key)).size, sources.length);
    assert.equal(new Set(sources.map((s) => s.url)).size, sources.length);
    for (const s of sources) {
      assert.match(s.url, /^https:\/\/[a-z0-9.-]+\.tn\//, s.key);
      assert.match(s.accessed_on, /^\d{4}-\d{2}-\d{2}$/, s.key);
      assert.ok(['ar', 'fr', 'en'].includes(s.language), s.key);
      assert.ok(s.kind === 'official-page' || (s.kind === 'legal-text' && !!s.jort_reference), `${s.key}: a legal text needs its JORT reference`);
    }
  });

  it('every procedure passes the content QA with nothing blocking, every part citing a source that was read', () => {
    const known = new Map(sources.map((s) => [s.key, s]));
    const qaSources = sources.map((s) => ({ id: s.key, kind: s.kind, url: s.url, jortReference: s.jort_reference, accessedOn: s.accessed_on }));
    assert.ok(procedures.length > 0);
    for (const p of procedures) {
      for (const r of p.draft.requirements) {
        assert.ok(r.sources.length > 0 && r.sources.every((k) => known.has(k)), `${p.code} ${r.kind} ${r.position}: cites a registered source`);
        for (const k of r.sources) assert.ok(known.get(k)!.accessed_on <= p.draft.last_verified_on, `${p.code}: a source read after the last-verified date`);
      }
      const canonical = { ...p.draft, requirements: p.draft.requirements.map((r) => ({ ...r, amount_tnd: r.amount_tnd ?? null, sources: r.sources })) };
      const findings = contentQa(canonical, qaSources, p.draft.last_verified_on);
      assert.deepEqual(blocking(findings), [], `${p.code}: ${JSON.stringify(blocking(findings))}`);
      assert.deepEqual(findings.filter((f) => f.rule === 'Q10' || f.rule === 'Q11' || f.rule === 'Q12'), [], `${p.code}: ${JSON.stringify(findings)}`);
      // The shape the API takes: the source keys become the registered identifiers.
      const ids = new Map(sources.map((s, i) => [s.key, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`]));
      const d = apiDraft(p, ids) as { requirements: { source_ids: string[] }[] };
      assert.ok(d.requirements.every((r) => r.source_ids.length > 0));
    }
  });

  it('codes, page addresses and categories fit the catalogue; nothing is published from here; what is missing is stated', () => {
    assert.equal(new Set(procedures.map((p) => p.code)).size, procedures.length);
    assert.equal(new Set(procedures.map((p) => p.slug)).size, procedures.length);
    for (const p of procedures) {
      assert.match(p.code, /^TN-[A-Z]{3}-[0-9]{3}$/);
      assert.match(p.slug, /^[a-z0-9][a-z0-9-]{2,80}$/);
      assert.match(p.category, /^[a-z][a-z-]{2,40}$/);
      assert.equal(p.status, 'draft', `${p.code}: curation produces drafts; approval and publication are the content team's`);
      assert.ok(Array.isArray(p.missing), `${p.code}: what the sources do not state is listed (possibly nothing)`);
      for (const r of p.draft.requirements) if (r.kind === 'fee') assert.ok(typeof r.amount_tnd === 'number' && r.amount_tnd >= 0, `${p.code}: a fee states its amount`);
    }
  });

  it('blocked items are not drafts: each names its reason and the sources that show it', () => {
    const codes = new Set(procedures.map((p) => p.code));
    const known = new Set(sources.map((s) => s.key));
    for (const b of files.flatMap((f) => f.blocked)) {
      assert.equal(b.status, 'blocked');
      assert.ok(!codes.has(b.code), `${b.code} is blocked and must not be loaded`);
      assert.ok(b.reason.length > 20 && b.sources.every((k) => known.has(k)), b.code);
    }
  });

  it('offices (P5-F2): unique codes, both languages, a governorate the page states, from a registered source read on or before the date', () => {
    const offices = files.flatMap((f) => f.offices ?? []);
    const known = new Map(sources.map((s) => [s.key, s]));
    assert.equal(new Set(offices.map((o) => o.code)).size, offices.length);
    for (const o of offices) {
      assert.match(o.code, /^[a-z0-9][a-z0-9-]{2,62}$/, o.code);
      for (const f of [o.name, o.institution, o.address]) assert.ok(f.ar?.trim() && f.fr?.trim(), `${o.code}: Arabic and French`);
      assert.ok(o.governorate.length >= 2 && o.governorate.length <= 60, o.code);
      assert.ok((o.latitude === null) === (o.longitude === null), `${o.code}: both coordinates or neither`);
      const src = known.get(o.source);
      assert.ok(src, `${o.code}: cites a registered source`);
      assert.ok(src!.accessed_on <= o.last_verified_on, `${o.code}: verified on or after the source was read`);
    }
  });

  it('a procedure drafted from a document more than three years old says so: its currency is listed as missing, to be confirmed before approval', () => {
    const old = new Set(sources.filter((s) => s.document_date !== undefined).filter((s) => {
      assert.match(s.document_date!, /^\d{4}-\d{2}-\d{2}$/, s.key);
      return Date.parse(s.accessed_on) - Date.parse(s.document_date!) > 3 * 365.25 * 86_400_000;
    }).map((s) => s.key));
    for (const p of procedures) {
      if (!p.draft.requirements.some((r) => r.sources.some((k) => old.has(k)))) continue;
      assert.ok(p.missing.some((m) => m.startsWith('Actualité')), `${p.code}: drafted from a dated document without saying so`);
    }
  });
});
