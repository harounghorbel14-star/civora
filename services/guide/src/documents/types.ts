/**
 * The documents the Workspace assistant reads (Phase 10 work package 12, P10-WAI; doc phase-10/16): the kinds the
 * synthetic case types ask for, and the fields an officer copies from each. PROPOSED (P10-PV22): which documents and
 * which institutions come first is the founder's and the institutions' decision (Q10-7).
 */
export const DOCUMENT_TYPES = ['identity-card', 'proof-of-address', 'birth-certificate', 'student-card', 'membership-card', 'other'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** `name` and `text` are kept as written; `date` becomes YYYY-MM-DD; `code` loses its spaces and is upper case. */
export type FieldKind = 'name' | 'text' | 'date' | 'code' | 'year-range';

export interface FieldSpec {
  name: string;
  kind: FieldKind;
  /** For a code: the whole value, after normalisation. */
  pattern?: RegExp;
  /** What the model is told the field is. */
  hint: string;
  /** The labels written before the value on such a document, in French, Arabic and English. */
  labels: string[];
}

const HOLDER = ['nom et prénom', 'nom et prénoms', 'nom complet', 'nom', 'الاسم واللقب', 'الاسم الكامل', 'الاسم و اللقب', 'full name', 'name'];
const BIRTH_DATE = ['date de naissance', 'né le', 'née le', 'né(e) le', 'تاريخ الولادة', 'تاريخ الميلاد', 'date of birth', 'born on'];

export const FIELDS: Record<DocumentType, FieldSpec[]> = {
  'identity-card': [
    { name: 'document_number', kind: 'code', pattern: /^\d{8}$/, hint: 'the number of the identity card (8 digits)', labels: ['numéro de la carte', 'n° de la carte', 'carte n°', 'numéro', 'n°', 'رقم البطاقة', 'عدد البطاقة', 'الرقم', 'عدد'] },
    { name: 'family_name', kind: 'name', hint: 'the family name of the holder', labels: ['nom de famille', 'nom', 'اللقب', 'surname', 'family name'] },
    { name: 'given_name', kind: 'name', hint: 'the given name of the holder', labels: ['prénom', 'prénoms', 'الاسم', 'given name', 'first name'] },
    { name: 'birth_date', kind: 'date', hint: 'the date of birth of the holder', labels: BIRTH_DATE },
  ],
  'proof-of-address': [
    { name: 'full_name', kind: 'name', hint: 'the name of the customer the bill or statement is for', labels: [...HOLDER, 'client', 'abonné', 'nom du client', 'nom de l\'abonné', 'الحريف', 'المشترك', 'اسم المشترك', 'customer'] },
    { name: 'address', kind: 'text', hint: 'the address of the home the bill or statement is for', labels: ['adresse', 'adresse du logement', 'lieu de consommation', 'العنوان', 'عنوان السكن', 'address'] },
    { name: 'issue_date', kind: 'date', hint: 'the date the document was issued', labels: ['date d\'émission', 'date de la facture', 'émise le', 'établi le', 'تاريخ الإصدار', 'تاريخ الفاتورة', 'issue date', 'issued on'] },
  ],
  'birth-certificate': [
    { name: 'certificate_number', kind: 'code', pattern: /^[A-Z0-9][A-Z0-9/-]{2,29}$/, hint: 'the number of the certificate', labels: ['acte n°', 'numéro de l\'acte', 'n° de l\'acte', 'عدد الرسم', 'رقم الرسم', 'certificate number', 'certificate no'] },
    { name: 'full_name', kind: 'name', hint: 'the full name of the child', labels: [...HOLDER, 'nom de l\'enfant', 'nom et prénom de l\'enfant', 'اسم المولود', 'name of child', 'child'] },
    { name: 'birth_date', kind: 'date', hint: 'the date of birth of the child', labels: BIRTH_DATE },
    { name: 'birth_place', kind: 'text', hint: 'the town where the child was born', labels: ['lieu de naissance', 'مكان الولادة', 'place of birth'] },
    { name: 'father_name', kind: 'name', hint: 'the name of the father', labels: ['nom du père', 'père', 'اسم الأب', 'الأب', 'father\'s name', 'father'] },
    { name: 'mother_name', kind: 'name', hint: 'the name of the mother', labels: ['nom de la mère', 'mère', 'اسم الأم', 'الأم', 'mother\'s name', 'mother'] },
  ],
  'student-card': [
    { name: 'full_name', kind: 'name', hint: 'the name of the student', labels: [...HOLDER, 'étudiant', 'nom de l\'étudiant', 'اسم الطالب', 'الطالب', 'student'] },
    { name: 'student_number', kind: 'code', pattern: /^[A-Z0-9]{4,20}$/, hint: 'the student number', labels: ['numéro d\'étudiant', 'n° étudiant', 'matricule', 'رقم الطالب', 'رقم التسجيل', 'student number', 'student id'] },
    { name: 'academic_year', kind: 'year-range', hint: 'the academic year, such as 2025-2026', labels: ['année universitaire', 'السنة الجامعية', 'academic year'] },
  ],
  'membership-card': [
    { name: 'full_name', kind: 'name', hint: 'the name of the insured member', labels: [...HOLDER, 'assuré', 'affilié', 'nom de l\'assuré', 'المضمون الاجتماعي', 'المنخرط', 'member'] },
    { name: 'member_number', kind: 'code', pattern: /^[A-Z0-9]{6,16}$/, hint: 'the membership number', labels: ['numéro d\'affiliation', 'n° d\'affiliation', 'numéro d\'affilié', 'matricule', 'رقم الانخراط', 'عدد الانخراط', 'member number', 'membership number'] },
    { name: 'birth_date', kind: 'date', hint: 'the date of birth of the member', labels: BIRTH_DATE },
  ],
  other: [],
};

/** Words that name a kind of document, for the rules. A document that names two kinds is of neither, for them. */
export const TYPE_WORDS: Record<Exclude<DocumentType, 'other'>, string[]> = {
  'identity-card': ['carte d identite nationale', 'carte nationale d identite', 'carte d identite', 'بطاقة التعريف الوطنية', 'بطاقة تعريف', 'identity card'],
  'proof-of-address': ['facture d electricite', 'facture d eau', 'facture de telephone', 'facture', 'quittance de loyer', 'quittance', 'releve de consommation', 'فاتورة', 'فاتورة الكهرباء', 'فاتورة الماء', 'وصل كراء', 'utility bill'],
  'birth-certificate': ['extrait d acte de naissance', 'extrait de naissance', 'acte de naissance', 'certificat de naissance', 'مضمون ولادة', 'رسم ولادة', 'birth certificate', 'certificate of birth'],
  'student-card': ['carte d etudiant', 'carte etudiant', 'بطاقة طالب', 'student card'],
  'membership-card': ['carte d affiliation', 'carte d affilie', 'carte d assure social', 'carte d assure', 'بطاقة انخراط', 'بطاقة مضمون', 'membership card'],
};
