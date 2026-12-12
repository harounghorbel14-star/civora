import type { NextRequest } from 'next/server';
import { UUID } from '@/lib/payments';
import { interstitial } from '@/server/interstitial';

/**
 * The payment provider sends the browser back here (another site; PAYMENTS_RETURN_URL of the core + the payment's id):
 * continue on this site so the SameSite=Strict session cookie is sent with the next request. Nothing is decided here:
 * the payment's state comes from the core, which heard it from the provider's signed webhook (Phase 8, P8-A3).
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return interstitial(UUID.test(id) ? `/payments/${id.toLowerCase()}/return` : '/');
}
