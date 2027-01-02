'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useTransition } from 'react';

/**
 * Asks the server for the page's content again every few seconds, while it is rendered. Unlike a reload, the page stays:
 * what was typed, the focus and the place of a screen reader are kept (WCAG 2.2.1, 3.2.5). One request at a time.
 */
export function RefreshWhilePending({ seconds }: { seconds: number }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  useEffect(() => {
    if (busy) return undefined;
    const timer = setTimeout(() => start(() => router.refresh()), seconds * 1000);
    return () => clearTimeout(timer);
  }, [busy, router, seconds]);
  return null;
}
