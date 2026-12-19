import { NextResponse, type NextRequest } from 'next/server';
import { codesCsv, UUID } from '@/lib/diplomas';
import { config, currentSession, store } from '@/server/context';

/**
 * Phase 9 week 6 (PV-26; docs/phase-9/09): the collection codes of the batch just approved (or replaced), as a CSV
 * file, once. They were kept in this person's session only, never in a URL or a log, and are removed when downloaded:
 * the core keeps only their digests. Lost before they reach the graduates? An approver replaces them for the diplomas
 * not yet collected.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ batchId: string }> }): Promise<Response> {
  const { batchId } = await params;
  if (config().appMode !== 'workspace' || !UUID.test(batchId)) return new NextResponse(null, { status: 404 });
  const session = await currentSession();
  const kept = session?.diplomaCodes;
  // Kept for an hour at most.
  if (!session || !kept || kept.batchId !== batchId || Date.now() - kept.at > 3_600_000) return new NextResponse(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  store().update(session.id, { diplomaCodes: undefined });
  return new NextResponse(codesCsv(kept.codes), {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="collection-codes-${batchId.slice(0, 8)}.csv"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
