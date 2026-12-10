import type { NextRequest } from 'next/server';
import { interstitial } from '@/server/interstitial';

/**
 * Finding PR-1: the national eID sends the browser back here after a health link (another site): continue on this site
 * so that the session cookie (SameSite=Strict) is sent with the completion. Only well-formed values are carried on.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const q = req.nextUrl.searchParams;
  const code = q.get('code') ?? '';
  const state = q.get('state') ?? '';
  const ok = /^[A-Za-z0-9._~+/=-]{1,2048}$/.test(code) && /^[A-Za-z0-9_-]{43}$/.test(state);
  return interstitial(ok ? `/health/eid/complete?${new URLSearchParams({ code, state })}` : '/health/eid/complete?error=1');
}
