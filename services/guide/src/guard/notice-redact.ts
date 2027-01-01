import { asciiDigits, BIRTH_CONTEXT, redact, type Redaction } from './redact';

/**
 * Redaction of a notice a person pastes (P10-D9; doc phase-10/14 §3), in the cell, before any model sees it and before
 * anything is stored. A notice carries more personal data than a question, and in other places: a name after "M." or
 * "السيد", fields such as "Nom :" or "العنوان:", a street address, the file or member number the institution gave the
 * person. These rules run first; the question redactor (redact.ts) then runs on what is left, for identity card,
 * passport, phone, e-mail, bank and card numbers, tax ids, dates of birth and long numbers.
 *
 * What stays: amounts, deadlines and the notice's dates, article, law and decree numbers, the institution and its
 * office, the procedure's name. An explanation needs them, and they do not say who the person is. They are set aside
 * before the number rules run, so "décret n° 2004-1438" is not taken for a phone number, and put back at the end.
 *
 * Rules, not a model: they miss what they do not describe (a name with no civility and no field), and they remove some
 * things that were not personal (an institution's own street address). The lists are PROPOSED (P10-PV18): native
 * speakers have not reviewed them (Q10-3).
 */

/** Fields "label: value", the value replaced up to the end of its line or the next field. Longest labels win. */
const FIELDS: Record<string, string[]> = {
  name: [
    'nom et prénoms', 'nom et prénom', 'nom et prenom', 'nom & prénom', 'nom de jeune fille', 'prénoms', 'prénom', 'prenom', 'nom',
    'full name', 'first name', 'last name', 'surname', 'name', 'titulaire', 'bénéficiaire', 'beneficiaire', 'assurée', 'assuré', 'assure',
    'contribuable', 'destinataire', 'demandeur', 'demandeuse', 'requérant', 'requérante',
    'الاسم واللقب', 'الاسم و اللقب', 'الإسم واللقب', 'الإسم و اللقب', 'الاسم', 'الإسم', 'اللقب', 'اسم الأب', 'اسم الاب', 'اسم الأم', 'اسم الام',
    'المستفيد', 'المستفيدة', 'المضمون', 'المضمونة', 'المنخرط', 'المنخرطة', 'المعني بالأمر', 'المعنية بالأمر', 'المطالب بالأداء', 'الطالب', 'الطالبة',
  ],
  address: ['adresse', 'domicile', 'address', 'العنوان', 'عنوان', 'مقر السكنى'],
  reference: [
    'numéro de dossier', 'numero de dossier', 'n° de dossier', 'n° dossier', 'no dossier', 'dossier n°', 'votre référence', 'notre référence',
    'référence', 'reference', 'réf', 'ref', 'v/réf', 'n/réf', 'matricule', "numéro d'affiliation", "n° d'affiliation", 'n° affilié',
    "numéro d'immatriculation", "n° d'immatriculation", 'identifiant unique', 'identifiant', 'code client', 'n° client', 'numéro client',
    'n° contrat', 'numéro de contrat', 'n° assuré', 'numéro assuré', 'n° de la demande', 'numéro de la demande',
    'file number', 'case number', 'account number', 'customer number', 'member number', 'reference number',
    'عدد الملف', 'رقم الملف', 'مرجع الملف', 'المرجع', 'مرجعنا', 'مرجعكم', 'المعرف الوحيد', 'المعرف', 'رقم الانخراط', 'رقم المنخرط', 'رقم المضمون',
    'رقم التسجيل', 'رقم الحريف', 'رقم العقد', 'عدد المطلب', 'رقم المطلب',
  ],
  'national-id': [
    'cin', 'c.i.n', 'n° cin', 'numéro cin', "carte d'identité nationale", "carte d'identité", "n° carte d'identité", 'national id', 'id card',
    'بطاقة التعريف الوطنية', 'بطاقة التعريف', 'رقم بطاقة التعريف', 'ب.ت.و', 'ب ت و',
  ],
  passport: ['n° passeport', 'passeport', 'passport number', 'passport', 'رقم جواز السفر', 'جواز السفر'],
  'date-of-birth': ['date de naissance', 'date of birth', 'تاريخ الولادة', 'تاريخ الميلاد'],
  'place-of-birth': ['lieu de naissance', 'place of birth', 'مكان الولادة', 'مكان الميلاد'],
  phone: ['téléphone', 'telephone', 'tél', 'tel', 'gsm', 'mobile', 'portable', 'phone', 'رقم الهاتف', 'الهاتف', 'الجوال'],
  email: ['adresse électronique', 'e-mail', 'email', 'courriel', 'البريد الإلكتروني', 'البريد الالكتروني'],
  'bank-account': ['compte bancaire', 'n° de compte', 'numéro de compte', 'compte postal', 'rib', 'iban', 'الحساب البنكي', 'رقم الحساب', 'الحساب الجاري'],
  'tax-id': ['matricule fiscal', 'identifiant fiscal', 'المعرف الجبائي'],
};

/** What is kept, set aside before the number rules: a legal reference, an amount, a date that is not a date of birth. */
const KEEP: RegExp[] = [
  // Laws, decrees, orders, circulars and their articles: "décret gouvernemental n° 2017-157", "loi organique n° 2016-22",
  // "article 12", "الأمر الحكومي عدد 157 لسنة 2017", "الفصل 5", "القانون عدد 27 لسنة 1993".
  /(?<![\p{L}])(?:loi|décret|decret|arrêté|arrete|circulaire|ordonnance|décision|decision|code|law|decree|order|circular|regulation)(?:[ \t]+(?:organique|gouvernemental|présidentiel|presidentiel|ministériel|ministeriel|conjoint|organic|governmental|presidential))?[ \t]+(?:n°|no\.?|n\.|numéro|numero)[ \t]*\d{1,4}(?:[-/]\d{1,4}){0,2}/giu,
  /(?<![\p{L}])(?:articles?|art\.)[ \t]+\d{1,4}(?:[ \t]*(?:bis|ter|quater))?(?:[ \t]*(?:,|et|à)[ \t]*\d{1,4}){0,3}/giu,
  /(?:القانون|قانون|الأمر|الامر|أمر|المرسوم|مرسوم|القرار|قرار|المنشور|منشور)(?:[ \t]+(?:الأساسي|الاساسي|الحكومي|الرئاسي|الوزاري|المشترك))?[ \t]+عدد[ \t]+\d{1,4}(?:[ \t]+لسنة[ \t]+\d{4})?/gu,
  /(?:الفصل|الفصول|فصل)[ \t]+\d{1,4}(?:[ \t]+مكرر)?/gu,
  // Amounts with their currency: "85,500 dinars", "1 250 DT", "120 د.ت", "مبلغ 120 دينارا".
  /(?<![\d])\d{1,3}(?:[ \u00a0.]\d{3})*(?:[.,]\d{1,3})?[ \t]*(?:dinars?|dt\b|tnd\b|d\.t\.?|millimes?|euros?|€|د\.ت|دينار(?:ا|ًا)?|دنانير|مليم)/giu,
  // Dates: "31/01/2027", "2027-01-31". One after a birth word is not kept: the redactor removes it.
  /(?<![\d])\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)\d{2}(?![\d])|(?<![\d])(?:19|20)\d{2}-\d{2}-\d{2}(?![\d])/g,
  // Deadlines: "30 jours", "15 يوما", "within 10 days".
  /(?<![\d])\d{1,3}[ \t]*(?:jours?|mois|semaines?|days?|weeks?|months?|يوما|يوم|أيام|ايام|أشهر|اشهر|شهرا|شهر|أسابيع)(?![\p{L}])/giu,
];

/** Phrases without a colon: "né à Sfax", "demeurant à …", "القاطن ب…". The value is up to five words. */
const PHRASES: Record<string, string[]> = {
  'place-of-birth': ['née à', 'né à', 'born in', 'المولود ب', 'المولودة ب'],
  address: [
    'demeurant à', 'demeurant au', 'demeurant', 'domiciliée à', 'domicilié à', 'résidant à', 'residing at', 'living at',
    'القاطنة ب', 'القاطن ب', 'القاطنة في', 'القاطن في', 'الساكنة ب', 'الساكن ب', 'القاطن', 'القاطنة',
  ],
};

/** A date of birth written with the month's name ("né le 3 mars 1985", "المولود في 3 مارس 1985"). */
const BIRTH_WORDS = /((?:n[ée]e? le|born on|المولود في|المولودة في|مولود في|مولودة في|المولود بتاريخ|المولودة بتاريخ|مولود بتاريخ|مولودة بتاريخ)[ \t]+)(\d{1,2}[ \t]+\p{L}+[ \t]+(?:19|20)\d{2})/giu;
/** The town after a date of birth: "né le [date-of-birth] à Sousse", "بتاريخ [date-of-birth] ب سوسة". */
const AFTER_BIRTH = /(\[date-of-birth\][ \t]*,?[ \t]+(?:à|a|in|ب|في)[ \t]*)(\p{L}[\p{L}'’-]*(?:[ \t]+\p{Lu}[\p{L}'’-]*)?)/gu;

/** A civility before a name: what follows is a name, unless it is a title ("Monsieur le Directeur", "السيد المدير"). */
const CIVILITY = /(?<![\p{L}\p{N}])(MM\.|M\.|Mr\.?|Mme\.?|Mmes\.?|Mlle\.?|Monsieur|Madame|Mademoiselle|Mrs\.?|Ms\.?|Miss|السيد|السيّد|السيدة|السيّدة|الآنسة|الانسة|المواطن|المواطنة)[ \t]+/gu;
/** Joining words inside a name: "Ben", "بن", "épouse". They count only between two name words. */
const CONNECTORS = new Set(['ben', 'bin', 'bel', 'el', 'ould', 'ibn', 'ép.', 'ep.', 'épouse', 'epouse', 'veuve', 'vve', 'بن', 'بنت', 'ابن', 'حرم', 'أرملة']);
/** Words that end an Arabic name: "السيد محمد بن علي المحترم", "… المولود في …", "… يطلب منكم". */
const ARABIC_ENDS = new Set([
  'المحترم', 'المحترمة', 'دام', 'حفظه', 'عدد', 'بتاريخ', 'المولود', 'المولودة', 'القاطن', 'القاطنة', 'الساكن', 'الساكنة', 'صاحب', 'صاحبة',
  'حامل', 'حاملة', 'و', 'ب', 'في', 'على', 'الى', 'إلى', 'من', 'عن', 'رقم', 'أن', 'ان', 'قد', 'تم', 'بأن', 'لدى', 'الذي', 'التي', 'حول',
  'بخصوص', 'مع', 'يطلب', 'نطلب', 'نعلمكم', 'نحيطكم', 'يرجى', 'لقد', 'وبعد', 'تحية', 'سلام',
]);
/** What a civility is followed by when it is not a name: "Monsieur le Directeur", "Madame la Maire". */
const LATIN_TITLES = new Set(['le', 'la', 'les', "l'", 'l’', 'directeur', 'directrice', 'président', 'présidente', 'ministre', 'maire', 'gouverneur', 'délégué', 'chef', 'receveur', 'receveuse', 'the']);

/** A street address with or without its number ("12, rue de Marseille", "5 avenue Habib Bourguiba"), to the end of the name. */
const STREET = /(?<![\p{L}\p{N}])(?:\d{1,4}(?:[ \t]*(?:bis|ter))?(?:[ \t]*,)?[ \t]*)?(?:rue|avenue|av\.|boulevard|bd\.?|impasse|street|road|cité|résidence|residence|lotissement|immeuble|imm\.|appartement|appt\.?)(?:[ \t]+(?:de|du|des|la|le|el|ibn|bin|[dl]['’]\p{L}+|[\p{Lu}\d][\p{L}\d'’.-]*)){1,6}(?:[ \t]*,?[ \t]*[1-9]\d{3}[ \t]+\p{Lu}[\p{L}'’-]+)?/gu;
const STREET_AR_STOP = '(?:في|من|قبل|ابتداء|بداية|وذلك|يوم|على|إلى|الى|لاستكمال|قصد|بغاية|أو|او)';
const STREET_AR = new RegExp(`(?<![\\p{L}])(?:نهج|شارع|زنقة|مسلك|عمارة|شقة|حي)(?:[ \\t]+(?!${STREET_AR_STOP}(?:[ \\t]|$))[^\\s،,;.:\\uE000]+){1,6}`, 'gu');
/** A line that is a postal code and a town ("2080 Ariana", "3000 صفاقس"): the end of an address. */
const POSTCODE_LINE = /^[ \t]*[1-9]\d{3}[ \t]+[\p{L}][\p{L}'’ .-]{1,40}[ \t]*$/gmu;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’]/g, "['’ ]?").replace(/\s+/g, '\\s+');
const alternation = (labels: string[]) => [...labels].sort((a, b) => b.length - a.length).map(escape).join('|');
const ALL_LABELS = alternation(Object.values(FIELDS).flat());
const squash = (label: string) => label.toLowerCase().replace(/['’\s]+/g, '');
const KIND_OF = new Map<string, string>();
for (const [kind, labels] of Object.entries(FIELDS)) for (const l of labels) KIND_OF.set(squash(l), kind);
// "Réf. :", "N° CIN :", "الاسم واللقب :": a label, an optional full stop, a colon, and the value on the same line.
const FIELD = new RegExp(`(?<![\\p{L}\\p{N}])(${ALL_LABELS})([ \\t]*\\.?[ \\t]*[:：][ \\t]*)([^\\n]+?)(?=[ \\t]+(?:${ALL_LABELS})[ \\t]*\\.?[ \\t]*[:：]|[ \\t]*(?:\\n|$))`, 'giu');

/** Set-aside markers: private-use characters, no digit and no letter, so no rule matches inside them. */
const MARK = '\uE000';
const markOf = (i: number) => `${MARK}${String.fromCharCode(0xe100 + i)}${MARK}`;
const MARKS = new RegExp(`${MARK}([\\uE100-\\uEFFF])${MARK}`, 'g');

export function redactNotice(input: string): Redaction {
  const found: Record<string, number> = {};
  const note = (kind: string) => { found[kind] = (found[kind] ?? 0) + 1; };
  // The person's own private-use characters are spaces here: only the redactor writes markers.
  let text = asciiDigits(input.normalize('NFC')).replace(/\r\n?/g, '\n').replace(/[\uE000-\uEFFF]/g, ' ')
    // A long run of spaces says nothing, and made the rules below try every way to share it out: seconds for one notice.
    .replace(/[ \t]{3,}/g, '  ');

  // 1. Fields. One pass over every label, so a line "Nom : X Prénom : Y" loses both values and keeps both labels.
  text = text.replace(FIELD, (m: string, label: string, colon: string, value: string) => {
    if (!/[\p{L}\p{N}]/u.test(value)) return m;
    const kind = KIND_OF.get(squash(label)) ?? 'reference';
    note(kind);
    return `${label}${colon}[${kind}]`;
  });

  // 2. A date of birth with its month's name.
  text = text.replace(BIRTH_WORDS, (_m: string, words: string) => { note('date-of-birth'); return `${words}[date-of-birth]`; });

  // 3. What is kept is set aside, so neither the rules below nor the question redactor change it. A numeric date after
  // a birth word is not kept: the question redactor removes it.
  const kept: string[] = [];
  for (const re of KEEP) {
    text = text.replace(re, (m: string, ...rest: unknown[]) => {
      const offset = rest.find((x) => typeof x === 'number') as number;
      if (/^\d{1,4}[/.-]\d/.test(m) && BIRTH_CONTEXT.test(text.slice(Math.max(0, offset - 40), offset))) return m;
      if (kept.length >= 0xeff) return m;
      kept.push(m);
      return markOf(kept.length - 1);
    });
  }

  // 4. Phrases: "né à Sfax", "demeurant à …", "القاطن ب…": up to five words, not across a kept span or punctuation.
  for (const [kind, phrases] of Object.entries(PHRASES)) {
    const re = new RegExp(`(?<![\\p{L}])(${alternation(phrases)})[ \\t]*([^\\s,;.:،؛\\uE000\\[]+(?:[ \\t]+[^\\s,;.:،؛\\uE000\\[]+){0,4})`, 'giu');
    text = text.replace(re, (m: string, phrase: string, value: string) => {
      if (!/[\p{L}\p{N}]/u.test(value)) return m;
      note(kind);
      return `${phrase} [${kind}]`;
    });
  }

  // 5. Names after a civility.
  text = replaceNames(text, note);

  // 6. Street addresses and postal-code lines.
  for (const re of [STREET, STREET_AR, POSTCODE_LINE]) {
    text = text.replace(re, (m: string) => {
      if (m.includes('[') || m.includes(MARK)) return m;
      note('address');
      return `${/^[ \t]*/.exec(m)?.[0] ?? ''}[address]`;
    });
  }

  // 7. The question redactor on what is left (numbers, e-mails, phones, a date of birth), then the town after a date of
  // birth, then what was set aside goes back.
  const rest = redact(text);
  for (const [k, n] of Object.entries(rest.found)) found[k] = (found[k] ?? 0) + n;
  const out = rest.text.replace(AFTER_BIRTH, (_m: string, before: string) => { note('place-of-birth'); return `${before}[place-of-birth]`; });
  return { text: out.replace(MARKS, (_m: string, c: string) => kept[c.charCodeAt(0) - 0xe100] ?? ''), found };
}

/** Up to five words after a civility, the first not a title, joined by "Ben", "بن"…, ended by punctuation or a stop word. */
function replaceNames(text: string, note: (kind: string) => void): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(CIVILITY)) {
    const start = m.index + m[0].length;
    if (start < last) continue;
    const words: { end: number; connector: boolean }[] = [];
    const word = /([^\s,;:.!?،؛()[\]\uE000]+)([.,;:!?،؛)]?)/y;
    let at = start;
    while (words.length < 5) {
      word.lastIndex = at;
      const w = word.exec(text);
      if (!w) break;
      const token = w[1]!;
      const lower = token.toLowerCase();
      const first = words.length === 0;
      const connector = CONNECTORS.has(lower);
      let ok = false;
      if (connector) ok = !first;
      else if (/^\p{Script=Arabic}+$/u.test(token)) ok = !ARABIC_ENDS.has(token) && !(first && token.startsWith('ال'));
      else if (/^\p{Script=Latin}[\p{Script=Latin}'’-]*$/u.test(token)) ok = /^\p{Lu}/u.test(token) && !(first && LATIN_TITLES.has(lower));
      if (!ok) break;
      words.push({ end: w.index + token.length, connector });
      if (w[2]) break;
      const gap = /^[ \t]+/.exec(text.slice(w.index + w[0].length));
      if (!gap) break;
      at = w.index + w[0].length + gap[0].length;
    }
    while (words.length && words[words.length - 1]!.connector) words.pop();
    if (!words.length) continue;
    note('name');
    out += `${text.slice(last, start)}[name]`;
    last = words[words.length - 1]!.end;
  }
  return out + text.slice(last);
}
