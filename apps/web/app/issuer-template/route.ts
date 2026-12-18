import { NextResponse } from 'next/server';
import { templateCsv } from '@/lib/diplomas';
import { config } from '@/server/context';

/** Phase 9 week 6: the diploma file's template (the columns and one synthetic row), for a university's staff. */
export async function GET(): Promise<Response> {
  if (config().appMode !== 'workspace') return new NextResponse(null, { status: 404 });
  return new NextResponse(templateCsv(), {
    status: 200,
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="diplomas-template.csv"', 'x-content-type-options': 'nosniff' },
  });
}
