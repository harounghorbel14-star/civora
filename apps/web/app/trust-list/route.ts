import { NextResponse } from 'next/server';
import { parseTrustList } from '@civora/offline-verify';
import { publicCoreGet } from '@/lib/core';
import { config, correlationId } from '@/server/context';

/**
 * Phase 9 week 7 (PV-31; docs/phase-9/10): the trust list for the employer's page, from this site (the page's policy
 * allows connections to this site only). Public facts: issuer keys, types and signed status lists, all SIMULATED.
 * Read and checked for its form here; the page checks every signature it uses.
 */
export async function GET(): Promise<Response> {
  if (!['citizen', 'verifier'].includes(config().appMode)) return new NextResponse(null, { status: 404 });
  const r = await publicCoreGet(config(), '/v1/trust-list', await correlationId()).catch(() => null);
  const list = r && r.status === 200 ? parseTrustList(r.body) : null;
  if (!list) return NextResponse.json({ error: 'unavailable' }, { status: 502, headers: { 'cache-control': 'no-store' } });
  return NextResponse.json(list, { status: 200, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}
