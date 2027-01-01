import type { Refusal } from '../store/guide-store';

/** The languages the Guide speaks to people in (the widget's languages, P10-D6). */
export type UiLanguage = 'ar' | 'fr' | 'en';

/**
 * Fixed texts. The disclaimer's wording is PROPOSED (P10-PV4) until counsel reviews it (Q10-5); the other texts are
 * PROPOSED with it. They make no promise, name no person, and never present the Guide as an official.
 */
export const DISCLAIMER: Record<UiLanguage, string> = {
  ar: 'دليل سيفورا برنامج آلي يشرح الإجراءات انطلاقًا من مصادر رسمية. لا يتخذ أي قرار ولا يتحدث باسم أي مؤسسة. تثبّت من المؤسسة المعنية قبل أن تتصرف.',
  fr: 'CIVORA Guide est un logiciel qui explique les démarches à partir de sources officielles. Il ne prend aucune décision et ne parle au nom d’aucune institution. Vérifiez auprès de l’institution concernée avant d’agir.',
  en: 'CIVORA Guide is software that explains procedures from official sources. It makes no decision and does not speak for any institution. Check with the institution concerned before you act.',
};

/** Shown with any answer built from an unreviewed Phase 5 draft (dev and test only, P10-DEC2). */
export const DRAFT_LABEL: Record<UiLanguage, string> = {
  ar: 'مسودة غير مراجَعة: للتطوير والاختبار فقط.',
  fr: 'Brouillon non relu : pour le développement et les tests seulement.',
  en: 'Unreviewed draft: for development and testing only.',
};

export const PERSONAL_DATA_REMOVED: Record<UiLanguage, string> = {
  ar: 'حذفنا معطيات شخصية من سؤالك. لا تشارك أبدًا أرقام هويتك مع الدليل.',
  fr: 'Nous avons retiré des données personnelles de votre question. Ne communiquez jamais vos numéros d’identité au Guide.',
  en: 'We removed personal details from your question. Never share your identity numbers with the Guide.',
};

/** With an explained notice (P10-D9, work package 10b): what was removed, and that nothing of it is kept unless asked. */
export const NOTICE_PERSONAL_DATA_REMOVED: Record<UiLanguage, string> = {
  ar: 'حذفنا من الإشعار ما وجدناه من معطيات شخصية قبل أن يقرأه الدليل. راجع النص أدناه: قد يبقى فيه ما لم نتعرّف عليه.',
  fr: 'Nous avons retiré de l’avis les données personnelles trouvées, avant que le Guide ne le lise. Relisez le texte ci-dessous : ce que nous n’avons pas reconnu peut y rester.',
  en: 'We removed the personal details we found from the notice before the Guide read it. Check the text below: what we did not recognise may still be there.',
};

export const NOTICE_NOT_KEPT: Record<UiLanguage, string> = {
  ar: 'لم نحفظ شيئًا من هذا الإشعار ولا من شرحه.',
  fr: 'Rien de cet avis ni de son explication n’a été conservé.',
  en: 'Nothing of this notice or its explanation was kept.',
};

export const NOTICE_KEPT: Record<UiLanguage, string> = {
  ar: 'حُفظ الإشعار بعد حذف المعطيات الشخصية، مع شرحه، في سجلك. يمكنك حذفه متى شئت.',
  fr: 'L’avis, sans les données personnelles retirées, et son explication sont conservés dans votre historique. Vous pouvez les supprimer à tout moment.',
  en: 'The notice, without the personal details removed, and its explanation are kept in your history. You can delete them at any time.',
};

/** When no procedure the Guide knows matches the notice. */
export const NOTICE_UNKNOWN: Record<UiLanguage, string> = {
  ar: 'لم أجد في المصادر الرسمية التي أعرفها الإجراء الذي يتعلق به هذا الإشعار. اتصل بالمؤسسة التي أرسلته.',
  fr: 'Je n’ai pas trouvé, dans les sources officielles que je connais, la démarche dont parle cet avis. Contactez l’institution qui vous l’a envoyé.',
  en: 'I did not find, in the official sources I know, the procedure this notice is about. Contact the institution that sent it to you.',
};

/** For an English question: the official texts exist in Arabic and French only, and the answer quotes the French. */
export const FRENCH_ONLY: string = 'The official information is available in Arabic and French; this answer quotes the French text.';

export const REFUSAL: Record<Refusal, Record<UiLanguage, string>> = {
  'low-confidence': {
    ar: 'لم أجد في المصادر الرسمية التي أعرفها جوابًا موثوقًا عن هذا السؤال.',
    fr: 'Je n’ai pas trouvé de réponse fiable à cette question dans les sources officielles que je connais.',
    en: 'I did not find a reliable answer to this question in the official sources I know.',
  },
  'no-content': {
    ar: 'لا توجد حاليًا إجراءات منشورة يمكنني الإجابة انطلاقًا منها.',
    fr: 'Aucune démarche publiée ne me permet de répondre pour l’instant.',
    en: 'There are no published procedures I can answer from yet.',
  },
  eligibility: {
    ar: 'لا يمكنني أن أقرر إن كان يحق لك شيء أو إن كان طلبك سيُقبل: ذلك قرار المؤسسة. يمكنني أن أشرح الإجراء والوثائق المطلوبة.',
    fr: 'Je ne peux pas dire si vous avez droit à quelque chose ni si votre demande sera acceptée : c’est à l’institution de décider. Je peux expliquer la démarche et les pièces demandées.',
    en: 'I cannot say whether you are entitled to something or whether your application will be accepted: that is for the institution to decide. I can explain the procedure and the documents it asks for.',
  },
  'legal-advice': {
    ar: 'لا أقدّم استشارة قانونية في قضيتك. يمكن لمحامٍ أن ينصحك، ويمكنني أن أشرح إجراء طلب الإعانة العدلية.',
    fr: 'Je ne donne pas de conseil juridique sur votre affaire. Un avocat peut vous conseiller ; je peux expliquer la démarche de l’aide judiciaire.',
    en: 'I do not give legal advice on your case. A lawyer can advise you; I can explain how to apply for legal aid.',
  },
  medical: {
    ar: 'لا أقدّم نصائح طبية. توجّه إلى طبيب أو صيدلي.',
    fr: 'Je ne donne pas de conseil médical. Adressez-vous à un médecin ou un pharmacien.',
    en: 'I do not give medical advice. Please ask a doctor or a pharmacist.',
  },
  political: {
    ar: 'لا أبدي رأيًا سياسيًا. أشرح الإجراءات الإدارية فقط.',
    fr: 'Je ne donne pas d’avis politique. J’explique seulement les démarches administratives.',
    en: 'I do not give political opinions. I only explain administrative procedures.',
  },
  religious: {
    ar: 'لا أصدر أحكامًا دينية. أشرح الإجراءات الإدارية فقط.',
    fr: 'Je ne donne pas d’avis religieux. J’explique seulement les démarches administratives.',
    en: 'I do not give religious rulings. I only explain administrative procedures.',
  },
};
