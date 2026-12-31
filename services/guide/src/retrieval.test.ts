import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { stem, terms } from './text/normalise';
import { arabicSkeletons, latinSkeletons, SkeletonIndex } from './retrieval/arabizi';
import { detectLanguage } from './retrieval/language';
import { analyseQuestion } from './retrieval/query';

describe('term analyser v2: light stemming, the same for corpus and question', () => {
  it('meets singular and plural, and words with a joined preposition or pronoun', () => {
    assert.equal(terms('الشهادات')[0], terms('شهادة')[0]);
    assert.equal(terms('لشهادة')[0], terms('شهادة')[0]);
    assert.equal(terms('وشهادة')[0], terms('شهادة')[0]);
    assert.equal(terms('المواطنين')[0], 'مواطن');
    assert.deepEqual(terms("Certificats d'impôts"), ['certificat', 'impot']);
    assert.equal(stem('adresse'), 'adresse', 'not a plural');
    assert.equal(stem('classes'), 'classe');
    assert.equal(stem('bass'), 'bass', 'too short, and -ss');
    assert.equal(stem('بطاقه'), 'بطاق', 'five letters: no prefix taken');
  });
});

describe('language and dialect (P10-D4)', () => {
  const cases: [string, string][] = [
    ['Comment obtenir un identifiant fiscal ?', 'fr'],
    ['Quels documents pour un certificat de non-faillite ?', 'fr'],
    ['How do I get a tax identification number?', 'en'],
    ['What documents do I need for legal aid?', 'en'],
    ['كيف أحصل على معرف جبائي', 'msa'],
    ['ما هي الوثائق المطلوبة', 'msa'],
    ['كيفاش نطلع معرف جبائي', 'derja'],
    ['قداش يكلف الاشتراك في الماء', 'derja'],
    ['kifech na5ou ma3rouf jbe2i', 'arabizi'],
    ['chnowa el wra9 mta3 7ojjet el wafet', 'arabizi'],
    ['9adech yeswa certificat de non faillite', 'arabizi'],
  ];
  for (const [q, lang] of cases) it(`${lang}: ${q}`, () => assert.equal(detectLanguage(q).language, lang));
  it('answers in Arabic for Arabic, Derja and Arabizi; in French for French and English', () => {
    assert.equal(detectLanguage('kifech').corpusLanguage, 'ar');
    assert.equal(detectLanguage('how much').corpusLanguage, 'fr');
  });
});

describe('Arabizi through consonant skeletons', () => {
  const ix = new SkeletonIndex(['تعريف', 'معرف', 'جبائي', 'شهاد', 'حجه', 'وفا', 'افلاس', 'اشتراك', 'عقاري', 'نقل']);
  it('reduces both scripts to the same consonants', () => {
    assert.equal(latinSkeletons('ta3rif')[0], arabicSkeletons('تعريف')[0]);
    assert.equal(latinSkeletons('chhada')[0], arabicSkeletons('شهاد')[0]);
    assert.equal(latinSkeletons('jbe2i')[0], arabicSkeletons('جبائي')[0]);
    assert.equal(latinSkeletons('wafet')[1].slice(0, -1), arabicSkeletons('وفا')[1]);
  });
  it('finds only words that are in the corpus', () => {
    assert.deepEqual(ix.candidates('ma3rouf'), ['معرف']);
    assert.deepEqual(ix.candidates('7ojjet'), ['حجه']);
    assert.deepEqual(ix.candidates('wafet'), ['وفا']);
    assert.deepEqual(ix.candidates('ichtirak'), ['اشتراك']);
    assert.deepEqual(ix.candidates('xyz'), []);
    assert.deepEqual(ix.candidates('a'), [], 'no consonant');
  });
});

describe('question analysis', () => {
  const ix = new SkeletonIndex(['معرف', 'جبائي']);
  it('English words get the French terms of the corpus', () => {
    const q = analyseQuestion('How do I get a tax identification number?', ix);
    const via = new Map(q.terms.map((t) => [t.term, t.via]));
    assert.equal(via.get('impot'), 'glossary');
    assert.equal(via.get('fiscal'), 'glossary');
  });
  it('Arabizi words get corpus Arabic terms, weighted below the question\'s own words', () => {
    const q = analyseQuestion('kifech na5ou ma3rouf jbe2i', ix);
    const t = q.terms.find((x) => x.term === 'معرف');
    assert.ok(t && t.via === 'arabizi' && t.weight < 1);
    assert.deepEqual(q.intents, ['step']);
    assert.ok(!q.contentWords.includes('kifech') && !q.contentWords.includes('na5ou'), 'question and request words are not content');
  });
  it('intents: documents, fees, time; "how much" is not a walkthrough', () => {
    assert.deepEqual(analyseQuestion('Quels documents pour un certificat ?', null).intents, ['document']);
    assert.deepEqual(analyseQuestion('How much does it cost?', null).intents, ['fee']);
    assert.deepEqual(analyseQuestion('Quel est le délai ?', null).intents, ['processing-time']);
    assert.deepEqual(analyseQuestion('Comment faire ?', null).intents, ['step']);
  });
  it('a question of only stop words has no terms', () => {
    assert.equal(analyseQuestion('comment faire ?', null).terms.length, 0);
  });
});
