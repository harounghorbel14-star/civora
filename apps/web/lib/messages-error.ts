import type { Lang } from './locales';

/**
 * Text of the page shown when a page cannot be made (the core does not answer, for example; docs/phase-11/07). It is
 * sent to the browser with that page only, so it is kept apart from the other catalogues.
 */
export const ERROR_TEXT: Record<Lang, { title: string; text: string; retry: string; home: string }> = {
  ar: {
    title: 'تعذّر عرض هذه الصفحة الآن',
    text: 'حدث عطل من جهتنا، وليس بسببك. إن كنت بصدد إرسال شيء، فتحقق بعد العودة هل وصل قبل إرساله من جديد.',
    retry: 'حاول من جديد',
    home: 'الرئيسية',
  },
  fr: {
    title: 'Cette page ne peut pas s’afficher pour le moment',
    text: 'Le problème vient de nous, pas de vous. Si vous étiez en train d’envoyer quelque chose, vérifiez à votre retour s’il est bien arrivé avant de le renvoyer.',
    retry: 'Réessayer',
    home: 'Accueil',
  },
  en: {
    title: 'This page cannot be shown right now',
    text: 'The problem is on our side, not yours. If you were sending something, check when you are back whether it arrived before you send it again.',
    retry: 'Try again',
    home: 'Home',
  },
};
