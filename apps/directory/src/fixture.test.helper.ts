import { b64u, softwareKey } from '@civora/credentials';
import { ContentError, type Fetcher } from './content';

/**
 * The fake core of the directory's tests (not a test itself; named *.test.helper.ts so it is left out of the package):
 * content signed with a software key, as the core signs with the HSM. Fixture content, not a curated procedure.
 */
export const TYP = 'civora-catalogue-content+jws';
export const ORIGIN = 'https://www.civora-cell.invalid';
export const key = softwareKey({ kid: 'catalogue-content-1' });
export const other = softwareKey({ kid: 'catalogue-content-1' });

export async function sign(canonical: string, signer = key): Promise<string> {
  const h = b64u(JSON.stringify({ alg: 'ES256', kid: 'catalogue-content-1', typ: TYP }));
  return `${h}..${b64u(await signer.sign(Buffer.from(`${h}.${b64u(canonical)}`, 'ascii')))}`;
}

export const srcPage = { id: '11111111-1111-4111-8111-111111111111', kind: 'official-page', title: 'Page officielle (test)', publisher: 'Ministère (test)', url: 'https://example.invalid/page', jort_reference: null, language: 'fr', accessed_on: '2026-11-20' };
export const srcLaw = { id: '22222222-2222-4222-8222-222222222222', kind: 'legal-text', title: 'Décret (test)', publisher: 'JORT', url: 'https://example.invalid/decret', jort_reference: 'JORT n° 0 (test)', language: 'fr', accessed_on: '2026-11-21' };
export const office = {
  code: 'tunis-test-office', name: { ar: 'مكتب تجريبي', fr: 'Bureau de test' }, institution: { ar: 'بلدية', fr: 'Municipalité' }, governorate: 'Tunis',
  address: { ar: 'عنوان تجريبي', fr: 'Adresse de test' }, latitude: '36.800000', longitude: '10.180000', hours: { ar: '8:00–17:00', fr: '8 h – 17 h' },
  last_verified_on: '2026-11-22', source: srcPage,
};

export function content(o: { code: string; slug: string; category: string; version: number; title: Record<string, string>; en?: boolean; fee?: number; note?: string }) {
  const tx = (a: string, f: string, e: string) => (o.en ? { ar: a, fr: f, en: e } : { ar: a, fr: f });
  return {
    code: o.code, slug: o.slug, category: o.category, version: o.version, title: o.title,
    summary: tx('ملخص تجريبي', 'Résumé de test', 'Test summary'), institution: tx('بلدية', 'Municipalité', 'Municipality'),
    online_url: 'https://services.example.invalid/apply', processing_time: tx('يوم واحد', 'Un jour', 'One day'),
    last_verified_on: '2026-11-25', change_note: o.note ?? 'first version',
    requirements: [
      { kind: 'step', position: 2, text: tx('سحب الوثيقة', 'Retirer le document', 'Collect the document'), amount_tnd: null, sources: [srcPage.id] },
      { kind: 'step', position: 1, text: tx('تقديم المطلب', 'Déposer la demande', 'Submit the request'), amount_tnd: null, sources: [srcLaw.id, srcPage.id] },
      { kind: 'document', position: 1, text: tx('بطاقة التعريف', "Carte d'identité", 'Identity card'), amount_tnd: null, sources: [srcLaw.id] },
      { kind: 'fee', position: 1, text: tx('معلوم', 'Frais', 'Fee'), amount_tnd: o.fee ?? 2, sources: [srcLaw.id] },
    ],
    offices: ['tunis-test-office'],
  };
}

export interface Fake { routes: Map<string, unknown>; get: Fetcher }

export async function fakeCore(mutate?: (r: Map<string, unknown>) => void | Promise<void>): Promise<Fake> {
  const routes = new Map<string, unknown>();
  const svc1v1 = JSON.stringify(content({ code: 'TN-CIV-001', slug: 'birth-extract', category: 'civil-status', version: 1, title: { ar: 'مضمون ولادة', fr: 'Extrait de naissance' } }));
  const svc1v2 = JSON.stringify(content({ code: 'TN-CIV-001', slug: 'birth-extract', category: 'civil-status', version: 2, title: { ar: 'مضمون ولادة', fr: 'Extrait de naissance' }, fee: 2.5, note: 'fee updated' }));
  // Markup in the content must stay text, in the page and in the schema.org block.
  const svc2v1 = JSON.stringify(content({ code: 'TN-IDN-001', slug: 'identity-card', category: 'identity', version: 1, en: true,
    title: { ar: 'بطاقة التعريف', fr: 'Carte </script><b>x</b> & "test"', en: 'Identity card </script><script>alert(1)</script>' } }));
  routes.set('/v1/services', [{ code: 'TN-IDN-001' }, { code: 'TN-CIV-001' }]);
  routes.set('/v1/catalogue/keys', { keys: [{ ...key.publicJwk, kid: 'catalogue-content-1', alg: 'ES256', use: 'sig' }] });
  routes.set('/v1/offices', [office]);
  routes.set('/v1/services/TN-CIV-001/versions', [{ version: 2, state: 'published' }, { version: 1, state: 'superseded' }]);
  routes.set('/v1/services/TN-IDN-001/versions', [{ version: 1, state: 'published' }]);
  for (const [code, v, c, at] of [['TN-CIV-001', 1, svc1v1, '2026-11-01T10:00:00Z'], ['TN-CIV-001', 2, svc1v2, '2026-11-26T10:00:00Z'], ['TN-IDN-001', 1, svc2v1, '2026-11-26T11:00:00Z']] as const) {
    routes.set(`/v1/services/${code}/versions/${v}/content`, { content: c, signature: await sign(c) });
    routes.set(`/v1/services/${code}/versions/${v}`, { sources: [srcPage, srcLaw], published_at: at, translation_review: 'pending' });
  }
  await mutate?.(routes);
  return {
    routes,
    get: async (path) => {
      if (!routes.has(path)) throw new ContentError(`GET ${path}: 404`);
      return structuredClone(routes.get(path));
    },
  };
}

