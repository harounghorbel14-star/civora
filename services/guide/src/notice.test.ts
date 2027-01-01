import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NOTICES, noticePoints } from './answer/notice';
import { redactNotice } from './guard/notice-redact';
import { withoutPlaceholders } from './guard/redact';
import { NOTICE_AR, NOTICE_EN, NOTICE_FR } from './notice.fixtures';

/**
 * The notice redactor and the sentences quoted from a notice (P10-D9, work package 10b; doc phase-10/14 §3–4), on
 * synthetic notices: every name, number and address is made up (identity numbers start with 99).
 */
describe('the notice redactor, in the cell (P10-D9)', () => {
  it('a French notice: the name after its civility, the street, the postal code line, the file and identity numbers', () => {
    const r = redactNotice(NOTICE_FR);
    for (const gone of ['Synthetique', 'Exemple', 'Essai', 'Ariana', '99000418', 'AJ/2026/0417']) assert.ok(!r.text.includes(gone), gone);
    assert.match(r.text, /Madame \[name\]/);
    assert.match(r.text, /^\[address\]$/m);
    assert.match(r.text, /Réf\. : \[reference\]/);
    assert.match(r.text, /CIN : \[national-id\]/);
    // What an explanation needs stays: the institution, the date, the deadline, the article and the law.
    for (const kept of ['Ministère de la Justice', 'Tunis, le 2 décembre 2026', 'dans un délai de 15 jours', "l'article 3", 'loi n° 2002-52', 'Le Président de la commission', 'Madame,']) {
      assert.ok(r.text.includes(kept), kept);
    }
    assert.deepEqual(r.found, { reference: 1, 'national-id': 1, name: 1, address: 2 });
  });

  it('an Arabic notice: the name between السيد and المحترم, the address after القاطن, the file number and the phone', () => {
    const r = redactNotice(NOTICE_AR);
    for (const gone of ['صالح بن', 'بن عمر', 'التجريبي', 'نهج التجربة', '88812', '98765432']) assert.ok(!r.text.includes(gone), gone);
    assert.match(r.text, /السيد \[name\] المحترم/);
    assert.match(r.text, /القاطن ب \[address\]/);
    for (const kept of ['الشركة الوطنية لاستغلال وتوزيع المياه', 'في أجل أقصاه 30 يوما', 'بطاقة التعريف الوطنية', 'الماء الصالح للشرب']) assert.ok(r.text.includes(kept), kept);
    assert.equal(r.found.name, 1);
    assert.equal(r.found.phone, 1);
  });

  it('an English notice: the name, a date of birth with its month, the e-mail and the phone; the amount, the date due and the decree stay', () => {
    const r = redactNotice(NOTICE_EN);
    for (const gone of ['Synthetic', 'Sample', '1985', 'example.invalid', '765', 'TX-2026-55120']) assert.ok(!r.text.includes(gone), gone);
    for (const kept of ['120 dinars', '31/01/2027', 'article 12', 'decree no. 2004-1438']) assert.ok(r.text.includes(kept), kept);
    assert.equal(r.found['date-of-birth'], 1);
  });

  it('fields on one line, a birth date and town, labels in both scripts; a title after a civility is not a name', () => {
    const r = redactNotice('Nom : SYNTHETIQUE Prénom : Amel\nNée le 03/04/1985 à Sousse\nالاسم واللقب: سامي التجريبي\nMatricule : 123456789\nMonsieur le Directeur régional vous informe que le montant de 85,500 dinars est dû.');
    assert.match(r.text, /^Nom : \[name\] Prénom : \[name\]$/m);
    assert.match(r.text, /Née le \[date-of-birth\] à \[place-of-birth\]/);
    assert.match(r.text, /الاسم واللقب: \[name\]/);
    assert.match(r.text, /Matricule : \[reference\]/);
    assert.match(r.text, /Monsieur le Directeur régional/);
    assert.ok(r.text.includes('85,500 dinars'));
    assert.ok(!/SYNTHETIQUE|Amel|Sousse|سامي|123456789|1985/.test(r.text));
  });

  it('a text made to be slow is not: long runs of spaces after a number, a label or a street word', () => {
    // Before the fix, the first of these held the whole service for about 30 seconds (the time grew with the length cubed).
    for (const start of ['1', '12', '1 bis', '1,', 'rue', 'نهج', 'nom: x', 'الاسم: ا']) {
      for (const gap of [' ', '\t', '\u00a0', ' \t']) {
        const text = `${start}${gap.repeat(Math.floor(5990 / gap.length))}y`;
        const from = performance.now();
        redactNotice(text);
        const ms = performance.now() - from;
        assert.ok(ms < 2000, `${JSON.stringify(start)} then ${JSON.stringify(gap)}: ${Math.round(ms)} ms`);
      }
    }
    // What the run stood between is still read as before.
    assert.equal(redactNotice('12      bis  ,      rue de Marseille').text, '[address]');
    assert.match(redactNotice('Nom :        SYNTHETIQUE').text, /^Nom : +\[name\]$/);
  });

  it('legal references and dates are kept even where the number rules would take them for a phone or an account', () => {
    const r = redactNotice('Vu le décret gouvernemental n° 2017-157 et la loi organique n° 2016-22, et le الأمر الحكومي عدد 157 لسنة 2017 (الفصل 5), la séance du 31.01.2027 est maintenue.');
    for (const kept of ['décret gouvernemental n° 2017-157', 'loi organique n° 2016-22', 'الأمر الحكومي عدد 157 لسنة 2017', 'الفصل 5', '31.01.2027']) assert.ok(r.text.includes(kept), kept);
    assert.deepEqual(r.found, {});
  });

  it('what the question redactor removes is removed here too, and the redactor writes its own markers only', () => {
    const r = redactNotice('Je m\'appelle Synthetic Person, CIN 99123456, tél. 22 123 456, compte TN59 1000 6035 1835 9847 8831 \uE000\uE101\uE000');
    assert.ok(!/Synthetic|99123456|22 123 456|TN59/.test(r.text));
    assert.ok(!/[\uE000-\uEFFF]/.test(r.text), 'no private-use character survives');
  });

  it('Arabic-Indic digits are read as digits, so a number in them is found too', () => {
    const r = redactNotice('بطاقة التعريف الوطنية: ٩٩٠٠٠٤١٨');
    assert.ok(!r.text.includes('99000418') && !r.text.includes('٩٩'));
    assert.equal(r.found['national-id'], 1);
  });
});

describe('the sentences quoted from a notice', () => {
  it('what the notice asks, by when, under which text: quoted as redacted, never a placeholder-only line', () => {
    const points = noticePoints(redactNotice(NOTICE_FR).text);
    assert.ok(points.length >= 2 && points.length <= NOTICES.maxPoints);
    const ask = points.find((p) => p.text.includes('veuillez fournir'));
    assert.ok(ask, 'the request is quoted');
    assert.deepEqual(ask.kinds.sort(), ['deadline', 'request']);
    assert.ok(points.some((p) => p.kinds.includes('reference') && p.text.includes('loi n° 2002-52')));
    for (const p of points) assert.ok(withoutPlaceholders(p.text).length > 10 && !p.text.includes('99000418'));
  });
  it('in Arabic, and amounts and decisions', () => {
    const ar = noticePoints(redactNotice(NOTICE_AR).text);
    assert.ok(ar.some((p) => p.kinds.includes('request') && p.kinds.includes('deadline') && p.text.includes('30 يوما')));
    const fr = noticePoints('Votre demande a été rejetée. Le montant de 120 dinars reste dû avant le 31/01/2027.');
    assert.deepEqual(fr.map((p) => p.kinds.sort()), [['decision'], ['amount', 'deadline']]);
  });
});
