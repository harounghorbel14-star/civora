import { notFound } from 'next/navigation';

/**
 * Every address below a language that no other page answers. Without it Next.js shows its own "not found" page: English
 * only, and without a language for a screen reader (WCAG 3.1.1, docs/phase-11/07).
 */
export default function UnknownAddress() {
  notFound();
}
