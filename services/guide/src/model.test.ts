import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadCountryPack } from '@civora/country-packs';
import { answerSchema, fromCitedLines, missingFromAnswer } from './answer/guide';
import { DocumentReader } from './documents/reader';
import { Gateway } from './gateway/gateway';
import { Lender, loadLlama, ModelFileError, verifyModelFile } from './gateway/llama.mjs';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';
import type { EmbedKind, GatewayRoute, GenerateInput, ModelAdapter } from './gateway/types';
import { checkAnswer } from './guard/citations';
import { cacheKey, fileUrl, pinnedRoutes } from './tools/fetch-models';

// Work package 7: the pinned open models on the CPU (P10-DEC1, P10-PV1, P10-PV2). Everything here but the last
// describe runs without the models; that one runs when GUIDE_MODELS_DIR holds them (they are not in the repository).

const TENANT = randomUUID();
const NONE = { applied: true, found: {} };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const route = (over: Partial<GatewayRoute> = {}): GatewayRoute => ({
  id: 'cell-generate', task: 'generate', location: 'cell', runtime: 'llama-cpp',
  model: { name: 'Synthetic model', file: 'synthetic.gguf', sha256: sha('synthetic weights'), licence: 'Apache-2.0', status: 'proposed' },
  settings: { maxTokens: 64, temperature: 0, seed: 1 }, ...over,
});

describe('the model files (P10-PV1: no model runs unless it is the pinned one)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guide-models-'));
  writeFileSync(join(dir, 'synthetic.gguf'), 'synthetic weights');
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('the file the pack names, with the SHA-256 it pins', async () => {
    assert.equal(await verifyModelFile(dir, route()), join(dir, 'synthetic.gguf'));
  });
  it('a missing file or another file stops the start, before node-llama-cpp is even loaded', async () => {
    await assert.rejects(verifyModelFile(dir, route({ model: { ...route().model, file: 'absent.gguf' } })), (e: unknown) => e instanceof ModelFileError && /not in the models directory/.test(e.message));
    const other = route({ model: { ...route().model, sha256: sha('other weights') } });
    await assert.rejects(verifyModelFile(dir, other), (e: unknown) => e instanceof ModelFileError && /has SHA-256 [0-9a-f]{64}, the pack pins/.test(e.message));
    await assert.rejects(loadLlama([other], dir, 1), ModelFileError);
  });
  it('routes of another runtime are not this runtime\'s business', async () => {
    const r = await loadLlama([route({ runtime: 'scripted' })], dir, 1);
    assert.equal(r.adapters.size, 0);
    await r.close();
  });
  it('the pack pins both models, PROPOSED, on the cell, with their licence and their card at a fixed revision', () => {
    const routes = loadCountryPack('tn').pack.ai?.routes ?? [];
    assert.deepEqual(routes.map((r) => [r.id, r.task, r.location, r.runtime, r.model.status]), [
      ['cell-generate', 'generate', 'cell', 'llama-cpp', 'proposed'],
      ['cell-embed', 'embed', 'cell', 'llama-cpp', 'proposed'],
    ]);
    for (const r of routes) {
      assert.match(r.model.sha256, /^[0-9a-f]{64}$/);
      assert.equal(r.model.licence, 'Apache-2.0');
      assert.match(String(r.model.card), /^https:\/\/huggingface\.co\/Qwen\/.+\/blob\/[0-9a-f]{40}\/README\.md$/);
    }
  });
});

describe('the sequences of a context, lent one call at a time', () => {
  const tick = () => new Promise((r) => setImmediate(r));
  const never = new AbortController().signal;
  it('a call waits for a sequence another call still holds, instead of failing', async () => {
    const lender = new Lender(['s1', 's2']);
    const a = await lender.take(never);
    const b = await lender.take(never);
    assert.notEqual(a.item, b.item);
    let third: string | null = null;
    const c = lender.take(never).then((x) => { third = x.item; return x; });
    await tick();
    assert.equal(third, null, 'both sequences are lent: the third call waits');
    a.giveBack();
    a.giveBack(); // giving back twice gives nothing twice
    const cc = await c;
    assert.equal(third, a.item, 'the waiting call gets the sequence given back');
    let fourth = false;
    const d = lender.take(never).then((x) => { fourth = true; return x; });
    await tick();
    assert.equal(fourth, false, 'still two sequences, not three');
    b.giveBack();
    (await d).giveBack();
    cc.giveBack();
    const both = [await lender.take(never), await lender.take(never)].map((x) => x.item).sort();
    assert.deepEqual(both, ['s1', 's2']);
  });
  it('a call that waits stops when its own signal does, and takes nothing', async () => {
    const lender = new Lender(['s1']);
    const held = await lender.take(never);
    const ac = new AbortController();
    const waiting = lender.take(ac.signal);
    ac.abort(new Error('deadline'));
    await assert.rejects(waiting, /deadline/);
    held.giveBack();
    const next = await lender.take(never);
    assert.equal(next.item, 's1', 'the call that gave up took nothing');
    next.giveBack();
    await assert.rejects(lender.take(AbortSignal.abort(new Error('already'))), /already/);
  });
});

describe('fetching the pinned files (CI and an operator preparing a cell)', () => {
  it('from the revision the card pins, never a moving branch; a route without one is not fetched', () => {
    const [gen, embed] = pinnedRoutes();
    assert.equal(fileUrl(gen!), 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf');
    assert.equal(fileUrl(embed!), 'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/370f27d7550e0def9b39c1f16d3fbaa13aa67728/Qwen3-Embedding-0.6B-Q8_0.gguf');
    assert.equal(fileUrl({ ...gen!, model: { ...gen!.model, card: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/main/README.md' } }), null);
  });
  it('the cache key changes with the pinned checksums, and only with them', () => {
    const routes = pinnedRoutes();
    assert.equal(cacheKey(routes), cacheKey([...routes].reverse()));
    assert.notEqual(cacheKey(routes), cacheKey([{ ...routes[0]!, model: { ...routes[0]!.model, sha256: 'f'.repeat(64) } }, routes[1]!]));
  });
});

describe('the answer as cited lines (template version 2)', () => {
  it('a schema that allows only the passages given, and at most the lines the Guide shows', () => {
    const s = answerSchema(['p1', 'p2']) as { properties: { lines: { maxItems: number; items: { properties: { passage: { enum: string[] } }; required: string[] } } } };
    assert.deepEqual(s.properties.lines.items.properties.passage.enum, ['p1', 'p2']);
    assert.deepEqual(s.properties.lines.items.required, ['passage', 'fact']);
    assert.equal(s.properties.lines.maxItems, 5);
  });
  it('lines become sentences that end with their citation; a citation the model wrote into the fact is replaced', () => {
    const out = JSON.stringify({ lines: [{ fact: 'Le délai est de 15 jours.', passage: 'p2' }, { fact: 'La demande est déposée au guichet [p1] ;', passage: 'p1' }] });
    assert.equal(fromCitedLines(out), 'Le délai est de 15 jours [p2].\nLa demande est déposée au guichet [p1].');
    assert.equal(fromCitedLines(JSON.stringify({ lines: [{ fact: 'المطلب يودع بالقباضة المالية.', passage: 'p3' }] })), 'المطلب يودع بالقباضة المالية [p3].');
    assert.equal(fromCitedLines(JSON.stringify({ lines: [{ fact: 'La commission se réunit chaque mois. La décision est remise sous 3 jours.', passage: 'p2' }] })),
      'La commission se réunit chaque mois [p2].\nLa décision est remise sous 3 jours [p2].', 'a fact of two sentences: each names the passage');
  });
  it('anything else is passed on as it is, for the check to judge', () => {
    for (const t of ['Il faut une photo [p1].', '{"lines": "x"}', '{"other": 1}', '{not json']) {
      const expected = t === '{"lines": "x"}' || t === '{"other": 1}' ? t : t.trim();
      assert.equal(fromCitedLines(t), expected);
    }
    assert.equal(fromCitedLines(JSON.stringify({ lines: [{ fact: 1, passage: 'p1' }] })), '', 'no valid line: empty, and the check fails it');
    assert.equal(checkAnswer('', [{ id: 'p1', text: 'x', sourceUrls: [] }]).ok, false);
  });
});

describe('an answer answers what was asked, and gives all of a list (work package 7)', () => {
  const given = [
    { id: 'p1', section: 'overview' }, { id: 'p2', section: 'step' }, { id: 'p3', section: 'step' },
    { id: 'p4', section: 'document' }, { id: 'p5', section: 'fee' },
  ];
  it('a question about steps is not answered by the overview alone', () => {
    assert.equal(missingFromAnswer(['p1'], given, ['step']), 'off-question');
  });
  it('a list asked about is given whole: one of two steps is incomplete', () => {
    assert.equal(missingFromAnswer(['p1', 'p2'], given, ['step']), 'incomplete');
    assert.equal(missingFromAnswer(['p2', 'p3'], given, ['step']), null);
    assert.equal(missingFromAnswer(['p4'], given, ['step', 'document']), 'incomplete', 'both lists asked about');
    assert.equal(missingFromAnswer(['p2', 'p3', 'p4'], given, ['step', 'document']), null);
  });
  it('a section that is not a list needs one of its passages; no intents, or none the procedure has, needs nothing more', () => {
    assert.equal(missingFromAnswer(['p5'], [...given, { id: 'p6', section: 'fee' }], ['fee']), null);
    assert.equal(missingFromAnswer(['p1'], given, []), null);
    assert.equal(missingFromAnswer(['p1'], given, ['online']), null);
  });
});

describe('the check reads list markers and late citations as layout (work package 7)', () => {
  const P = [{ id: 'p1', text: 'Le délai est de 15 jours.', sourceUrls: [] }, { id: 'p2', text: 'La demande est déposée au guichet du tribunal.', sourceUrls: [] }];
  it('"1." and "-" at the start of a line are not numbers of the answer', () => {
    assert.deepEqual(checkAnswer('1. Le délai est de 15 jours [p1].\n2) La demande est déposée au guichet du tribunal [p2].', P).failures, {});
    assert.deepEqual(checkAnswer('- Le délai est de 15 jours [p1].', P).failures, {});
  });
  it('a citation just after the full stop belongs to its sentence, and the next sentence still needs its own', () => {
    const r = checkAnswer('Le délai est de 15 jours. [p1] La demande est déposée au guichet du tribunal. [p2]', P);
    assert.equal(r.ok, true);
    assert.deepEqual(r.sentences.map((s) => s.citations), [['p1'], ['p2']]);
    assert.deepEqual(checkAnswer('Le délai est de 15 jours. [p1] La demande est déposée au guichet du tribunal.', P).failures, { uncited: 1 });
  });
  it('given the passages\' language, a sentence in another language fails, whatever words it shares with them', () => {
    // The overview passage of the Phase 5 draft TN-JUS-005, as indexed.
    const fr = [{ id: 'p1', sourceUrls: [], text: 'Acte de décès et d\'hérédité (hujjat al-wafat)\nActe établi par le juge cantonal au décès d\'une personne, pour déterminer ses héritiers et ses immeubles immatriculés. Il indique l\'identité complète du défunt, la date et le lieu du décès, les noms des héritiers, la date de naissance des mineurs et les numéros des titres fonciers, le cas échéant.' }];
    // A model answer that passed on shared words alone (docs/phase-10/07 §5): the passage asks for no birth certificate.
    const english = 'You need an acte de décès et d\'hérédité (hujjat al-wafat) and an acte de naissance of each heir [p1].';
    assert.deepEqual(checkAnswer(english, fr).failures, {}, 'without the language, the words carry it');
    assert.deepEqual(checkAnswer(english, fr, { language: 'fr' }).failures, { language: 1 });
    assert.deepEqual(checkAnswer('L\'acte est établi par le juge cantonal [p1].', fr, { language: 'fr' }).failures, {});
    const ar = [{ id: 'p1', text: 'إذا كان الطلب مقدما من شخص طبيعي: بطاقة التعريف لا غير.', sourceUrls: [] }];
    assert.deepEqual(checkAnswer('إذا كان الطلب مقدما من شخص طبيعي: بطاقة التعريف لا غير [p1].', ar, { language: 'ar' }).failures, {});
    assert.deepEqual(checkAnswer('If the request is made by a natural person: only the identity card [p1].', ar, { language: 'ar' }).failures.language, 1);
  });
  it('a sentence copied from one passage and cited to another is miscited, even when the cited one shares most words', () => {
    // Work package 7's sampled run: a step, word for word, cited to the overview, which names the same office.
    const passages = [
      { id: 'p1', text: 'مذكرة تخص وسائل النقل. الهيكل المعني: وزارة المالية، إدارة المؤسسات الكبرى أو مكتب مراقبة الأداءات الراجع إليه المالك بالنظر', sourceUrls: [] },
      { id: 'p3', text: 'إيداع الملف بمكتب الضبط بإدارة المؤسسات الكبرى أو بمكتب مراقبة الأداءات الراجع إليه المالك بالنظر.', sourceUrls: [] },
    ];
    const step = 'إيداع الملف بمكتب الضبط بإدارة المؤسسات الكبرى أو بمكتب مراقبة الأداءات الراجع إليه المالك بالنظر';
    const wrong = checkAnswer(`${step} [p1].`, passages, { language: 'ar' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.failures.miscited, 1);
    assert.equal(checkAnswer(`${step} [p3].`, passages, { language: 'ar' }).ok, true);
    assert.equal(checkAnswer(`${step} [p1] [p3].`, passages, { language: 'ar' }).ok, true, 'citing the passage that says it as well is right');
  });
  it('a number in the text is still checked, and so is a sentence without a citation', () => {
    assert.deepEqual(checkAnswer('Le délai est de 3 jours [p1].', P).failures, { number: 1 });
    assert.deepEqual(checkAnswer('3. Le délai est de 3 jours [p1].', P).failures, { number: 1 });
  });
});

describe('the gateway tells the model what it is given (work package 7)', () => {
  const GEN = route({ runtime: 'scripted', model: { ...route().model, sha256: sha('gen') } });
  const EMB = route({ id: 'cell-embed', task: 'embed', runtime: 'scripted', model: { ...route().model, name: 'Synthetic embed', sha256: sha('emb') }, settings: { dimensions: 3 } });
  const seen: { schema?: unknown; kinds: (EmbedKind | undefined)[] } = { kinds: [] };
  const adapter: ModelAdapter = {
    generate: async (i: GenerateInput) => { seen.schema = i.schema; return { text: '{"lines": []}', tokensIn: 1, tokensOut: 1 }; },
    embed: async (t, _s, kind) => { seen.kinds.push(kind); return { vectors: t.map(() => [1, 2, 3]), tokensIn: 1 }; },
  };
  const gateway = (adapters: Map<string, ModelAdapter>) => new Gateway({
    routes: [GEN, EMB], adapters, templates: new TemplateStore(), log: new RequestLog(() => undefined),
    flags: { enabled: async () => true, foreignRoutes: async () => false },
  });

  it('the schema of the answer, as the Guide gave it', async () => {
    const g = gateway(new Map([['cell-generate', adapter]]));
    const schema = answerSchema(['p1']);
    await g.generate({ tenantId: TENANT, agent: 'guide', dataClass: 'query', redaction: NONE, template: { id: 'guide.answer', version: 2 },
      variables: { answer_language: 'French', max_sentences: '5', question: 'q', passages: '[p1] x' }, schema });
    assert.deepEqual(seen.schema, schema);
  });
  it('whether a text is a question or a passage: an embedding model is asked differently for each', async () => {
    const g = gateway(new Map([['cell-embed', adapter]]));
    await g.embed({ tenantId: TENANT, agent: 'guide', dataClass: 'query', redaction: NONE, texts: ['une question'] });
    await g.embed({ tenantId: TENANT, agent: 'guide', dataClass: 'corpus', redaction: NONE, texts: ['un passage'] });
    assert.deepEqual(seen.kinds, ['query', 'document']);
  });
  it('the corpus knows which model it would use, without calling it, so a new model re-indexes', () => {
    const e = gateway(new Map([['cell-embed', adapter]])).embedder({ tenantId: TENANT, agent: 'guide', dataClass: 'corpus', redaction: NONE });
    assert.deepEqual(e.current?.(), { model: 'Synthetic embed', checksum: sha('emb') });
    assert.equal(gateway(new Map()).embedder({ tenantId: TENANT, agent: 'guide', dataClass: 'corpus', redaction: NONE }).current?.(), null);
  });
});

const modelsDir = process.env.GUIDE_MODELS_DIR;
describe('the pinned models on this CPU (P10-PV1, P10-PV2)', { skip: !modelsDir && 'GUIDE_MODELS_DIR is not set: the models are not in the repository' }, () => {
  it('loads both, answers in the schema, and embeds a question apart from a passage', { timeout: 600_000 }, async () => {
    const routes = loadCountryPack('tn').pack.ai?.routes ?? [];
    const rt = await loadLlama(routes, modelsDir as string, 1);
    try {
      assert.deepEqual(rt.loaded.map((l) => l.route), ['cell-generate', 'cell-embed']);
      const ac = new AbortController();
      const g = await rt.adapters.get('cell-generate')!.generate!({
        system: 'Answer only from the passages, in JSON lines of one fact each, each naming its passage.',
        user: '[[QUESTION]]\nQuels documents pour l’aide judiciaire ?\n[[END QUESTION]]\n\n[[PASSAGES]]\n[p1] (document) Un certificat d’indigence délivré par l’omda.\n[p2] (document) Une copie de la carte d’identité nationale.\n[[END PASSAGES]]',
        maxTokens: 160, temperature: 0, seed: 7, signal: ac.signal, schema: answerSchema(['p1', 'p2']),
      });
      const lines = (JSON.parse(g.text) as { lines: { fact: string; passage: string }[] }).lines;
      assert.ok(lines.length >= 1 && lines.every((l) => ['p1', 'p2'].includes(l.passage) && l.fact.length > 0), g.text);
      assert.ok(g.tokensIn > 0 && g.tokensOut > 0);
      const embed = rt.adapters.get('cell-embed')!.embed!;
      const text = 'Une copie de la carte d’identité nationale.';
      const [asDoc, asQuery] = [(await embed([text], ac.signal, 'document')).vectors[0]!, (await embed([text], ac.signal, 'query')).vectors[0]!];
      assert.equal(asDoc.length, 1024);
      assert.notDeepEqual(asDoc, asQuery, 'a question carries the instruction; a passage does not');
      const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0) / Math.hypot(...a) / Math.hypot(...b);
      const q = (await embed(['Quels papiers pour l’aide judiciaire ?'], ac.signal, 'query')).vectors[0]!;
      const near = (await embed(['Un certificat d’indigence pour la demande d’aide judiciaire.'], ac.signal, 'document')).vectors[0]!;
      const far = (await embed(['Le branchement au réseau d’eau potable de la SONEDE.'], ac.signal, 'document')).vectors[0]!;
      assert.ok(cos(q, near) > cos(q, far), `${cos(q, near)} vs ${cos(q, far)}`);
    } finally {
      await rt.close();
    }
  });

  it('more calls than sequences wait their turn, and nothing of one call stays for the next', { timeout: 600_000 }, async () => {
    const routes = (loadCountryPack('tn').pack.ai?.routes ?? []).filter((r) => r.task === 'generate');
    const rt = await loadLlama(routes, modelsDir as string, 2);
    try {
      const generate = rt.adapters.get('cell-generate')!.generate!;
      const ask = (question: string) => generate({
        system: 'Answer only from the passages, in JSON lines of one fact each, each naming its passage.',
        user: `[[QUESTION]]\n${question}\n[[END QUESTION]]\n\n[[PASSAGES]]\n[p1] (fee) Le droit est de 10 dinars.\n[p2] (processing-time) Le délai est de 7 jours.\n[[END PASSAGES]]`,
        maxTokens: 80, temperature: 0, seed: 7, signal: new AbortController().signal, schema: answerSchema(['p1', 'p2']),
      });
      const first = await ask('Combien coûte la demande ?');
      // Three at once on two sequences: before work package 7's fix, the third failed with "No sequences left".
      const three = await Promise.all([ask('Quel est le délai ?'), ask('Combien coûte la demande ?'), ask('Quel est le délai ?')]);
      assert.equal(three.length, 3);
      for (const g of three) assert.ok(g.tokensIn > 0 && g.tokensIn < 2_000, `one call's tokens, not the sequence's total: ${g.tokensIn}`);
      assert.equal(three[1]!.text, first.text, 'the same question gives the same answer after other questions');
    } finally {
      await rt.close();
    }
  });

  it('reads a synthetic document for the Workspace assistant: what it proposes is in the document (P10-WAI)', { timeout: 600_000 }, async () => {
    const routes = (loadCountryPack('tn').pack.ai?.routes ?? []).filter((r) => r.task === 'generate');
    const rt = await loadLlama(routes, modelsDir as string, 1);
    try {
      const gateway = new Gateway({
        routes, adapters: rt.adapters, templates: new TemplateStore(), log: new RequestLog(() => undefined),
        flags: { enabled: async () => true, foreignRoutes: async () => false },
      });
      const d = await new DocumentReader(gateway, 'test').read(TENANT,
        "CARTE D'IDENTITÉ NATIONALE\nSPÉCIMEN - DOCUMENT FICTIF\nN° de la carte : 99123456\nNom : Ben Salah\nPrénom : Leïla\nNée le : 03/03/1985");
      assert.deepEqual([d.outcome, d.type, d.typeLevel, d.modelRefusal], ['read', 'identity-card', 'agreed', null]);
      assert.deepEqual(d.fields.map((f) => [f.name, f.value, f.level]), [
        ['document_number', '99123456', 'agreed'], ['family_name', 'Ben Salah', 'agreed'], ['given_name', 'Leïla', 'agreed'], ['birth_date', '1985-03-03', 'agreed']]);
    } finally {
      await rt.close();
    }
  });
});
