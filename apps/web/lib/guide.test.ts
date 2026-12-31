import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from './config';
import { guideCookie } from './cookies';
import {
  answerParagraphs, clientAddress, conversationOf, conversationValue, feedbackInput, guideAnswer, guidePost, guideQuestion, newConversation, NoGuide, safeUrl,
} from './guide';
import { CATALOGUES } from './messages';
import { titleKeyOf } from './titles';

/** Phase 10 work package 8: the Guide in the citizen web app (doc phase-10/08). */
const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const readKey = (): string => pem;
const env = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3100', OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens', CORE_URL: 'http://127.0.0.1:3000',
  OIDC_CLIENT_KEY_FILE: '/run/secrets/k.pem', GUIDE_URL: 'http://guide-ai:3300' };
const cfg = loadConfig(env, readKey);
const ID = '0b0f5a3e-8d6c-4f43-9a51-6c1e2b7d9f10';
const MSG = '6f1c2a9b-3e4d-4a5b-8c7d-9e0f1a2b3c4d';
const TOKEN = 'A'.repeat(21) + '_' + 'b'.repeat(21);

/** An answer as guide-ai's answerView returns it (services/guide/src/http.ts), from a quoted answer on a draft. */
const answered = (over: Record<string, unknown> = {}) => ({
  message_id: MSG, outcome: 'answered', refusal: null, mode: 'extractive', language: 'fr', ui_language: 'fr',
  text: 'Le certificat est délivré par le tribunal. [p1]\nUne copie de la pièce d’identité. [p6]\nUn extrait de naissance. [p7]',
  citations: [
    { id: 'p1', chunk_id: 'c1', procedure_code: 'TN-JUS-002', section: 'overview', position: 0, language: 'fr', text: 'Le certificat est délivré par le tribunal.', source_urls: ['https://www.justice.gov.tn/x'] },
    { id: 'p6', chunk_id: 'c6', procedure_code: 'TN-JUS-002', section: 'document', position: 1, language: 'fr', text: 'Une copie de la pièce d’identité.', source_urls: ['javascript:alert(1)', 'https://www.justice.gov.tn/y'] },
    { id: 'p7', chunk_id: 'c7', procedure_code: 'TN-JUS-002', section: 'document', position: 2, language: 'fr', text: 'Un extrait de naissance.', source_urls: [] },
  ],
  procedure: { code: 'TN-JUS-002', title: 'Certificat de nationalité', institution: 'Ministère de la Justice', online_url: null, directory_url: null,
    official_sources: [{ url: 'https://www.justice.gov.tn/x', title: 'Page officielle', publisher: 'Ministère de la Justice', language: 'fr' }, { url: 'data:text/html,x', title: 'bad', publisher: '' }],
    review_status: 'unreviewed-draft' },
  suggestions: [], walkthrough: [], confidence: 0.71, draft: true,
  notices: ['Brouillon non relu : pour le développement et les tests seulement.'],
  disclaimer: 'CIVORA Guide est un logiciel qui explique les démarches à partir de sources officielles.',
  ...over,
});

describe('configuration (Phase 10 work package 8)', () => {
  it('GUIDE_URL is optional, an origin, https outside dev and test, and never in the clinic app (P7-C8)', () => {
    assert.equal(cfg.guideUrl, 'http://guide-ai:3300');
    assert.equal(loadConfig({ ...env, GUIDE_URL: undefined }, readKey).guideUrl, null);
    assert.equal(loadConfig({ ...env, GUIDE_URL: 'http://guide-ai:3300/' }, readKey).guideUrl, 'http://guide-ai:3300');
    assert.throws(() => loadConfig({ ...env, GUIDE_URL: 'http://guide-ai:3300/v1' }, readKey), /GUIDE_URL must be an origin/);
    assert.throws(() => loadConfig({ ...env, CIVORA_ENV: 'prod', APP_ORIGIN: 'https://app.example.invalid', OIDC_ISSUER: 'https://id.example.invalid/realms/c' }, readKey), /GUIDE_URL must use https/);
    assert.equal(loadConfig({ ...env, CIVORA_ENV: 'prod', APP_ORIGIN: 'https://app.example.invalid', OIDC_ISSUER: 'https://id.example.invalid/realms/c', GUIDE_URL: 'https://guide-ai.cell.internal' }, readKey).guideUrl, 'https://guide-ai.cell.internal');
    assert.throws(() => loadConfig({ ...env, CORE_URL: undefined, APP_MODE: 'clinic', HEALTH_URL: 'http://health-bridge:3100' }, readKey), /GUIDE_URL must not be set when APP_MODE=clinic/);
  });

  it('the page has its title, and its text is in the three catalogues', () => {
    assert.equal(titleKeyOf('/fr/guide'), 'guide.title');
    for (const l of ['ar', 'fr', 'en'] as const) assert.ok(typeof CATALOGUES[l]['guide.title'] === 'string' && typeof CATALOGUES[l]['nav.guide'] === 'string');
  });

  it('the disclaimer shown before the first question is guide-ai’s own, word for word, in each language', () => {
    // Read as text, not imported: the web app shares no code with guide-ai.
    const texts = readFileSync(resolve(__dirname, '..', '..', '..', '..', 'services', 'guide', 'src', 'guard', 'texts.ts'), 'utf8');
    const block = /export const DISCLAIMER[^{]*\{([\s\S]*?)\n\};/.exec(texts)?.[1] ?? '';
    for (const l of ['ar', 'fr', 'en'] as const) {
      const theirs = new RegExp(`\\n\\s*${l}: '([^']*)'`).exec(block)?.[1];
      assert.ok(theirs, `guide-ai's ${l} disclaimer`);
      assert.equal(CATALOGUES[l]['guide.disclaimer'], theirs);
    }
  });
});

describe('what the browser sends', () => {
  it('a question is 2 to 1,000 characters once trimmed', () => {
    assert.equal(guideQuestion('  Quels documents ?  '), 'Quels documents ?');
    assert.equal(guideQuestion('a'), null);
    assert.equal(guideQuestion('x'.repeat(1001)), null);
    assert.equal(guideQuestion('x'.repeat(1000))?.length, 1000);
    assert.equal(guideQuestion(['two', 'values']), null);
    assert.equal(guideQuestion(null), null);
  });

  it('feedback: an answer id, up or down, a reason from the list or none', () => {
    assert.deepEqual(feedbackInput(MSG, 'down', 'incomplete'), { messageId: MSG, rating: 'down', reason: 'incomplete' });
    assert.deepEqual(feedbackInput(MSG, 'up', ''), { messageId: MSG, rating: 'up' });
    assert.deepEqual(feedbackInput(MSG, 'up', null), { messageId: MSG, rating: 'up' });
    assert.equal(feedbackInput(MSG, 'down', 'rude'), null);
    assert.equal(feedbackInput(MSG, 'meh', ''), null);
    assert.equal(feedbackInput('not-an-id', 'up', ''), null);
  });
});

describe('the conversation in this browser', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  it('the cookie holds the id, the token and the end; a malformed, foreign or ended one starts a new conversation', () => {
    const c = { id: ID, token: TOKEN, expiresAt: now + 3600_000 };
    const v = conversationValue(c);
    assert.deepEqual(conversationOf(v, now), c);
    assert.equal(conversationOf(v, now + 3600_000), null, 'ended');
    assert.equal(conversationOf(v, now + 3600_000 - 10_000), null, 'about to end: a new one rather than a refusal mid-question');
    assert.equal(conversationOf(`${ID}.${TOKEN.slice(1)}.${Math.floor((now + 3600_000) / 1000)}`, now), null);
    assert.equal(conversationOf(`${ID.toUpperCase()}.${TOKEN}.${Math.floor((now + 3600_000) / 1000)}`, now), null);
    assert.equal(conversationOf(undefined, now), null);
    assert.equal(conversationOf('', now), null);
  });

  it('guide-ai’s new conversation is taken only when it is well formed and not over', () => {
    const exp = new Date(now + 86_400_000).toISOString();
    assert.deepEqual(newConversation({ conversation_id: ID, token: TOKEN, expires_at: exp, disclaimer: {} }, now), { id: ID, token: TOKEN, expiresAt: now + 86_400_000 });
    assert.equal(newConversation({ conversation_id: ID, token: 'short', expires_at: exp }, now), null);
    assert.equal(newConversation({ conversation_id: 'x', token: TOKEN, expires_at: exp }, now), null);
    assert.equal(newConversation({ conversation_id: ID, token: TOKEN, expires_at: new Date(now - 1).toISOString() }, now), null);
    assert.equal(newConversation(undefined, now), null);
  });

  it('the cookie: HttpOnly, SameSite=Strict, Secure, path /, __Host- on https, as long as the conversation', () => {
    const c = guideCookie(cfg, 3599.7);
    assert.equal(c.name, 'civora_guide');
    assert.deepEqual(c.options, { httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: 3599 });
    const https = guideCookie(loadConfig({ ...env, APP_ORIGIN: 'https://app.example.invalid' }, readKey), 60);
    assert.equal(https.name, '__Host-civora_guide');
    assert.equal(guideCookie(cfg, -5).options.maxAge, 0);
  });
});

describe('calling guide-ai', () => {
  it('the person’s address for guide-ai’s limits: the last X-Forwarded-For entry, an IP address or nothing', () => {
    assert.equal(clientAddress('198.51.100.7'), '198.51.100.7');
    assert.equal(clientAddress('203.0.113.9, 198.51.100.7'), '198.51.100.7', 'the entry the proxy in front of this app appended');
    assert.equal(clientAddress('2001:db8::1'), '2001:db8::1');
    assert.equal(clientAddress('[2001:db8::1]'), '2001:db8::1');
    assert.equal(clientAddress('198.51.100.7, evil'), null);
    assert.equal(clientAddress('unknown'), null);
    assert.equal(clientAddress(''), null);
    assert.equal(clientAddress(null), null);
  });

  it('a POST carries the conversation’s token, the address and the request id only when given; no redirect is followed', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return new Response(JSON.stringify({ ok: true }), { status: 201 }); }) as unknown as typeof fetch;
    const r = await guidePost(cfg, '/v1/guide/conversations/x/messages', { text: 'q' }, { token: TOKEN, client: '198.51.100.7', correlationId: 'req-1' }, fetchFn);
    assert.deepEqual(r, { status: 201, body: { ok: true } });
    assert.equal(seen[0].url, 'http://guide-ai:3300/v1/guide/conversations/x/messages');
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(seen[0].init.redirect, 'error');
    assert.equal(seen[0].init.body, '{"text":"q"}');
    const h = seen[0].init.headers as Record<string, string>;
    assert.equal(h.authorization, `Bearer ${TOKEN}`);
    assert.equal(h['x-forwarded-for'], '198.51.100.7');
    assert.equal(h['x-request-id'], 'req-1');
    await guidePost(cfg, '/v1/guide/conversations', {}, {}, fetchFn);
    const bare = seen[1].init.headers as Record<string, string>;
    assert.ok(!('authorization' in bare) && !('x-forwarded-for' in bare) && !('x-request-id' in bare));
    const odd = await guidePost(cfg, '/p', {}, {}, (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch);
    assert.deepEqual(odd, { status: 502, body: undefined });
    await assert.rejects(guidePost(loadConfig({ ...env, GUIDE_URL: undefined }, readKey), '/p', {}), NoGuide);
  });
});

describe('what guide-ai answers, as the page shows it', () => {
  it('an answer: its paragraphs with numbered citations, its passages, only http(s) links, the draft label', () => {
    const v = guideAnswer(answered())!;
    assert.equal(v.messageId, MSG);
    assert.equal(v.outcome, 'answered');
    assert.equal(v.mode, 'extractive');
    assert.equal(v.textLanguage, 'fr');
    assert.equal(v.cardLanguage, 'fr');
    assert.deepEqual(v.citations.map((c) => [c.id, c.section, c.sources.map((s) => [s.url, s.source?.title ?? null])]), [
      ['p1', 'overview', [['https://www.justice.gov.tn/x', 'Page officielle']]], ['p6', 'document', [['https://www.justice.gov.tn/y', null]]], ['p7', 'document', []]],
      'a passage’s address named by the procedure’s official source; a javascript: link left out');
    assert.equal(v.citations[0].sources[0].source?.language, 'fr');
    assert.deepEqual(v.paragraphs, [
      [{ kind: 'text', text: 'Le certificat est délivré par le tribunal.' }, { kind: 'cite', id: 'p1', n: 1 }],
      [{ kind: 'text', text: 'Une copie de la pièce d’identité.' }, { kind: 'cite', id: 'p6', n: 2 }],
      [{ kind: 'text', text: 'Un extrait de naissance.' }, { kind: 'cite', id: 'p7', n: 3 }],
    ]);
    assert.deepEqual(v.procedure?.officialSources.map((s) => s.url), ['https://www.justice.gov.tn/x'], 'a data: link is left out');
    assert.equal(v.procedure?.draft, true);
    assert.equal(v.draft, true);
    assert.equal(v.notices.length, 1);
  });

  it('an English question: the answer quotes the French text, and says so in English', () => {
    const v = guideAnswer(answered({ language: 'en', ui_language: 'en', notices: ['The official information is available in Arabic and French; this answer quotes the French text.'] }))!;
    assert.equal(v.uiLanguage, 'en');
    assert.equal(v.textLanguage, 'fr', 'the text is in the passages’ language');
    assert.equal(v.cardLanguage, 'fr');
  });

  it('a refusal: in the question’s language, with what came closest', () => {
    const v = guideAnswer(answered({ outcome: 'refused', refusal: 'eligibility', mode: null, ui_language: 'ar', language: 'derja', text: 'لا يمكنني أن أقرر.', citations: [],
      procedure: null, suggestions: [answered().procedure, { code: 'bad' }] }))!;
    assert.equal(v.refusal, 'eligibility');
    assert.equal(v.textLanguage, 'ar');
    assert.equal(v.cardLanguage, 'ar');
    assert.deepEqual(v.suggestions.map((s) => s.code), ['TN-JUS-002']);
    assert.deepEqual(v.paragraphs, [[{ kind: 'text', text: 'لا يمكنني أن أقرر.' }]]);
  });

  it('what is not an answer is not shown', () => {
    assert.equal(guideAnswer(answered({ message_id: 'x' })), null);
    assert.equal(guideAnswer(answered({ outcome: 'maybe' })), null);
    assert.equal(guideAnswer(answered({ outcome: 'refused', refusal: 'bored' })), null);
    assert.equal(guideAnswer(answered({ ui_language: 'de' })), null);
    assert.equal(guideAnswer(answered({ text: '  ' })), null);
    assert.equal(guideAnswer(answered({ disclaimer: '' })), null);
    assert.equal(guideAnswer(undefined), null);
    const v = guideAnswer(answered({ citations: [{ id: 'q1', procedure_code: 'TN-JUS-002', section: 'overview', language: 'fr', text: 't', source_urls: [] },
      { id: 'p2', procedure_code: 'TN-JUS-002', section: 'gossip', language: 'fr', text: 't', source_urls: [] }] }))!;
    assert.deepEqual(v.citations, [], 'malformed citations are left out');
    assert.deepEqual(v.paragraphs[0], [{ kind: 'text', text: 'Le certificat est délivré par le tribunal. [p1]' }], 'a marker without its passage stays text');
  });

  it('links: http and https only', () => {
    assert.equal(safeUrl('https://www.e-justice.tn/a?b=c'), 'https://www.e-justice.tn/a?b=c');
    assert.equal(safeUrl('http://www.e-justice.tn/'), 'http://www.e-justice.tn/');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '/relative', 'not a url', 42, null]) assert.equal(safeUrl(bad), null, String(bad));
  });

  it('paragraphs: one per line; several citations in a sentence; numbered in the order the answer cites them', () => {
    const p = answerParagraphs('A [p2] [p1].\n\n  B [p9]\nC', [{ id: 'p1' }, { id: 'p2' }]);
    assert.deepEqual(p, [
      [{ kind: 'text', text: 'A' }, { kind: 'cite', id: 'p2', n: 2 }, { kind: 'cite', id: 'p1', n: 1 }, { kind: 'text', text: '.' }],
      [{ kind: 'text', text: 'B [p9]' }],
      [{ kind: 'text', text: 'C' }],
    ]);
  });
});
