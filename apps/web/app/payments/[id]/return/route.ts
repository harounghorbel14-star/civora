import { NextResponse, type NextRequest } from 'next/server';
import { isLang, negotiateLang } from '@/lib/locales';
import { UUID } from '@/lib/payments';
import { config, currentSession } from '@/server/context';

/** Back from the provider, now on this site: the payment's page, in the language the citizen started it in. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  const s = await currentSession();
  const started = s?.paymentReturn;
  const lang = started && started.intentId === id && isLang(started.lang) ? started.lang : negotiateLang(req.headers.get('accept-language'));
  const to = UUID.test(id) ? `/${lang}/payments/${id}` : `/${lang}`;
  return NextResponse.redirect(new URL(to, config().appOrigin), 303);
}
