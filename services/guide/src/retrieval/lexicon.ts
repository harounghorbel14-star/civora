import type { Section } from '../corpus/chunker';

/**
 * Word lists for questions (P10-D2, P10-D4 language and dialect detection). **PROPOSED (P10-PV5)**: written here from
 * general knowledge of Tunisian Arabic, French and English, not from a reviewed source. Native speakers review them with
 * the golden sets (Q10-3). They hold no fact about any procedure: only how people ask.
 *
 * All entries are in normalised form (normalise.ts: lower case, no diacritics, folded letters, no article).
 */

/** Tunisian Arabic (Derja) in Arabic script: words that mark the dialect. Most are also question or function words. */
export const DERJA_MARKERS = new Set([
  'شنوه', 'شنوا', 'شنيه', 'شنيا', 'كيفاش', 'قداش', 'وقتاش', 'علاش', 'شكون', 'وين', 'منين', 'نحب', 'نحبو', 'نجم', 'ننجم',
  'باش', 'بش', 'برشا', 'فما', 'متاع', 'متاعي', 'توا', 'ياخي', 'نعمل', 'نخلص', 'نطلع', 'نلقي', 'ماذابيا', 'يلزم', 'لازمني',
  'عندي', 'كيما', 'اما', 'ناخذ', 'نجيب', 'هاذي', 'هاذا', 'هذاكا', 'زاده', 'برك',
]);

/** Tunisian Arabic in Latin script (Arabizi): words that mark it, besides digits inside words (3, 5, 7, 9, ...). */
export const ARABIZI_MARKERS = new Set([
  'chnowa', 'chnoua', 'chniya', 'chnia', 'kifech', 'kifach', 'kifeh', '9adech', 'gadech', 'adech', 'wa9tech', 'wakteh',
  '3lech', 'alech', 'chkoun', 'chkon', 'win', 'mnin', 'nheb', 'n7eb', 'n7ebb', 'nhebb', 'najjem', 'nnajjem', 'nejjem',
  'bech', 'bch', 'barcha', 'famma', 'fama', 'mte3', 'mta3', 'ta3', 'taw', 'tawa', 'ya5i', 'yekhi', 'na3mel', 'n5alles',
  'nkhalles', 'ntalla3', 'nalka', 'nal9a', 'yelzem', '3andi', 'andi', 'kima', 'ama', 'na5ou', 'nji', 'zeda', 'brabi',
]);

/** Function words of Derja and Arabizi: not terms (like the stop words of normalise.ts). */
export const DIALECT_STOP = new Set([
  ...DERJA_MARKERS, ...ARABIZI_MARKERS,
  // Arabizi articles, prepositions, pronouns
  'el', 'il', 'l', 'w', 'wel', 'fi', 'fel', 'fil', 'mel', 'mil', '3la', '3al', 'ala', 'ena', 'ana', 'enti', 'inti', 'enta',
  'howa', 'hiya', 'kan', 'ken', 'ki', 'kif', 'wala', 'walla', 'ya', 'wa', 'eli', 'elli', 'li', 'b', 'bel', 'bil', 'lel',
  'lil', 'men', 'min', 'ech', 'chay', 'haja', '7aja', 'kifech', 'ne7eb', 'nheb', 'bech', 'ni', 'ou', 'jdid',
  // Derja in Arabic script, normalised
  'اللي', 'الي', 'لي', 'كي', 'كان', 'حاجه', 'شي', 'انا', 'انتي', 'انت', 'هو', 'هي', 'بالله',
]);

/**
 * What a question asks about, by section of a procedure. Used by the re-ranker to prefer the matching passages, never
 * to decide anything. Keys are normalised words, in any of the five languages.
 */
export const INTENT_WORDS: Record<Exclude<Section, 'overview'>, string[]> = {
  document: ['documents', 'document', 'piece', 'pieces', 'papier', 'papiers', 'dossier', 'fournir', 'papers', 'paperwork',
    'bring', 'وثائق', 'وثيقه', 'اوراق', 'ورقه', 'ورق', 'مؤيدات', 'ملف', 'war9a', 'wra9', 'awra9', 'warka', 'papiet', 'papiers',
    'war9at', 'wra9at', 'lwra9'],
  fee: ['prix', 'cout', 'coute', 'frais', 'payer', 'tarif', 'combien', 'montant', 'timbre', 'fee', 'fees', 'cost', 'price',
    'pay', 'much', 'معلوم', 'معاليم', 'كلفه', 'ثمن', 'سعر', 'دفع', 'خلاص', 'قداش', 'نخلص', 'فلوس', '9adech', 'gadech', 'flous',
    'n5alles', 'nkhalles', 'khlass', '5lass', 'soum', 'بقداش', 'تتكلف', 'يتكلف', 'b9addech', 'tetkallef', 'yetkallef'],
  'processing-time': ['delai', 'delais', 'duree', 'temps', 'quand', 'jours', 'long', 'time', 'delay', 'days', 'when',
    'اجال', 'اجل', 'مده', 'وقت', 'متي', 'ايام', 'وقتاش', 'wa9tech', 'wa9t', 'wakt', 'nhar', 'iyem', 'نهار', 'نهارات', 'يوم'],
  step: ['etapes', 'etape', 'procedure', 'demarche', 'demarches', 'steps', 'step', 'process', 'procedure', 'مراحل', 'خطوات',
    'اجراءات', 'كيفاش', 'kifech', 'kifach', 'kifeh', 'comment', 'how'],
  condition: ['conditions', 'condition', 'eligible', 'requis', 'requirements', 'eligibility', 'شروط', 'شرط', 'chourout', 'chorout'],
  online: ['ligne', 'internet', 'site', 'online', 'website', 'web', 'خط', 'بعد', 'انترنات', 'انترنت', 'موقع', 'internet'],
};

/**
 * English to French, for the corpus's vocabulary (the drafts have no English text). Each English word gives French
 * words that the French passages use. A missing word only lowers recall for English questions; the golden sets measure it.
 */
export const EN_FR: Record<string, string[]> = {
  tax: ['impot', 'fiscal'], taxes: ['impot'], fiscal: ['fiscal'], identifier: ['identifiant'], id: ['identifiant'],
  number: ['identifiant', 'numero'], certificate: ['certificat', 'attestation'], certificates: ['certificat', 'attestation'],
  attestation: ['attestation'], statement: ['attestation'], copy: ['copie'], copies: ['copie'], original: ['original'],
  originals: ['original'], certified: ['conformite'], true: ['conformite'], vehicle: ['vehicule'], car: ['vehicule'],
  release: ['liberation', 'mainlevee'], clearance: ['liberation', 'mainlevee'], mortgage: ['hypotheque'], lien: ['hypotheque', 'nantissement'],
  procurement: ['marche'], tender: ['marche'], contracts: ['marche'], objection: ['opposition'], deposit: ['depot'],
  funds: ['fond'], money: ['fond'], treasury: ['tresorerie'], deed: ['acte'], act: ['acte'], registered: ['enregistre'],
  registration: ['enregistrement', 'immatriculation', 'inscription'], register: ['immatriculation', 'inscription'],
  extract: ['extrait'], local: ['local'], municipal: ['collectivite', 'local'], municipality: ['collectivite'],
  business: ['projet', 'commerce'], project: ['projet'], company: ['projet', 'creation'], start: ['creation'], create: ['creation'],
  individual: ['individuel'], sole: ['individuel'], online: ['teleliquidation', 'ligne'], filing: ['teleliquidation', 'declaration'],
  pawn: ['gage'], gold: ['or'], loan: ['pret'], tobacco: ['tabac'], tobacconist: ['debitant', 'tabac'], products: ['produit'],
  information: ['information'], access: ['acces'], bankruptcy: ['faillite'], insolvency: ['faillite'], books: ['livre'],
  ledgers: ['livre'], commercial: ['commerce'], trade: ['commerce'], pledge: ['nantissement'], goodwill: ['fonds', 'commerce'],
  death: ['deces'], inheritance: ['heredite'], heirs: ['heredite', 'heritier'], succession: ['heredite'], legal: ['judiciaire'],
  aid: ['aide'], court: ['tribunal', 'judiciaire'], alimony: ['pension', 'alimentaire'], maintenance: ['pension', 'alimentaire'],
  support: ['pension', 'alimentaire'], land: ['foncier', 'fonciere'], property: ['foncier', 'fonciere'], estate: ['foncier'],
  water: ['eau'], drinking: ['potable'], subscription: ['abonnement'], connection: ['branchement'], connect: ['branchement'],
  customs: ['douane'], currency: ['devise'], cash: ['devise'], foreign: ['devise'], declare: ['declaration'], declaration: ['declaration'],
};

/** Tunisian words for things the corpus names in Modern Standard Arabic (normalised, before stemming). */
export const DERJA_MSA: Record<string, string[]> = {
  'ورقه': ['وثيقه', 'شهاده'], 'كرهبه': ['سياره', 'نقل'], 'فلوس': ['اموال'], 'نطلع': ['استخراج', 'حصول'], 'نخلص': ['دفع'],
  'war9a': ['وثيقه', 'شهاده'], 'karhba': ['سياره', 'نقل'], 'flous': ['اموال'], 'ntalla3': ['استخراج', 'حصول'],
  'n5alles': ['دفع'], 'nkhalles': ['دفع'], 'me': ['ماء'], 'sonede': ['ماء', 'شرب'],
  'diwena': ['ديوانه'], 'douane': ['ديوانه'], 'bladia': ['بلديه'], 'baladiya': ['بلديه'], 'mahkma': ['محكمه'],
};

/**
 * Words that ask for something (get, obtain, apply, need) rather than name it. Searched with a low weight, and not
 * counted in the coverage of the question: "how do I obtain X" is answered when X is found.
 */
export const REQUEST_WORDS = new Set([
  'obtenir', 'avoir', 'demander', 'demande', 'besoin', 'dois', 'doit', 'faut', 'veux', 'voudrais', 'peux', 'puis', 'recevoir',
  'get', 'obtain', 'apply', 'need', 'want', 'have', 'has', 'must', 'should', 'request', 'receive', 'make',
  'احصل', 'نحصل', 'يحصل', 'تحصل', 'اطلب', 'نطلب', 'استخرج', 'نستخرج', 'اريد', 'يجب', 'يمكن', 'يمكنني', 'اعمل', 'مطلوب', 'مطلوبه', 'لازم',
  'na5ou', 'nakhou', 'nheb', 'n7eb', 'ntalla3', 'nejjem', 'najjem', 'lazem', 'yelzem',
]);
