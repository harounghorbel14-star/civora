'use client';

import { useParams } from 'next/navigation';
import { useEffect } from 'react';
import { DEFAULT_LANG, isLang } from '@/lib/locales';
import { ERROR_TEXT } from '@/lib/messages-error';

/**
 * The app's own page for a page that could not be made, inside the language layout: in the person's language, saying
 * nothing of the error itself, with a way to try again and a way back (docs/phase-11/07). Without it Next.js shows its
 * own page, in English only. The error is logged by the server.
 */
export default function ErrorPage() {
  const { lang: segment } = useParams<{ lang: string }>();
  const lang = isLang(segment) ? segment : DEFAULT_LANG;
  const text = ERROR_TEXT[lang];
  // Title and place in the page: the address may not have changed, so a screen reader is told by both (WCAG 2.4.2, 4.1.3).
  useEffect(() => {
    document.title = `${text.title} — CIVORA`;
    document.getElementById('error-title')?.focus();
  }, [text]);
  return (
    <section data-testid="error-page">
      <h1 id="error-title" tabIndex={-1}>{text.title}</h1>
      <p>{text.text}</p>
      <p><button type="button" data-testid="error-retry" onClick={() => window.location.reload()}>{text.retry}</button></p>
      <p><a href={`/${lang}`}>{text.home}</a></p>
    </section>
  );
}
