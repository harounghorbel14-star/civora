import type { Channel } from './planner';

export type Locale = 'ar' | 'fr' | 'en';
export const LOCALES: readonly Locale[] = ['ar', 'fr', 'en'];

export interface TemplateRow { key: string; channel: Channel; locale: Locale; version: number; subject: string | null; body: string }

/** The language to use: the first of ar, fr, en that the given tag starts with; Arabic otherwise. */
export function pickLocale(tag: string | null | undefined): Locale {
  return LOCALES.find((l) => (tag ?? '').toLowerCase().startsWith(l)) ?? 'ar';
}

/** The templates (P6-DB9), latest version of each key, channel and language. */
export class Templates {
  private readonly latestByKey = new Map<string, TemplateRow>();

  constructor(rows: TemplateRow[]) {
    for (const r of rows) {
      const k = `${r.key}|${r.channel}|${r.locale}`;
      const seen = this.latestByKey.get(k);
      if (!seen || seen.version < r.version) this.latestByKey.set(k, r);
    }
  }

  latest(key: string, channel: Channel, locale: Locale): TemplateRow | null {
    return this.latestByKey.get(`${key}|${channel}|${locale}`) ?? null;
  }
}

const TAG: Record<Locale, string> = { ar: 'ar-TN', fr: 'fr-TN', en: 'en-GB' };

/** An amount in the currency's smallest unit, in its major unit as the language writes it (TND: three decimals). */
function money(minor: unknown, currency: unknown, locale: Locale): string {
  if (typeof minor !== 'number' || !Number.isSafeInteger(minor) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return '';
  try {
    const f = new Intl.NumberFormat(TAG[locale], { style: 'currency', currency });
    return f.format(minor / 10 ** (f.resolvedOptions().maximumFractionDigits ?? 0));
  } catch {
    return '';
  }
}

/**
 * Fills a template's placeholders: {reference}, {office} (the office's name in the language), {date} and {time} (the
 * event's instant in its time zone), {amount} (a payment's amount in its currency). Values are inserted as plain text;
 * nothing else in the template is interpreted.
 */
export function render(t: TemplateRow, params: Record<string, unknown>, locale: Locale): { subject: string | null; text: string } {
  const at = typeof params.at === 'string' ? new Date(params.at) : null;
  const timeZone = typeof params.timeZone === 'string' ? params.timeZone : 'Africa/Tunis';
  const valid = at && !Number.isNaN(at.getTime());
  const office = params.office && typeof params.office === 'object' ? (params.office as Record<string, unknown>)[locale] : null;
  const values: Record<string, string> = {
    reference: typeof params.reference === 'string' ? params.reference : '',
    office: typeof office === 'string' ? office : '',
    date: valid ? new Intl.DateTimeFormat(TAG[locale], { dateStyle: 'long', timeZone }).format(at!) : '',
    // A 24-hour clock in every language (CLDR gives fr-TN a 12-hour one; offices post 24-hour times).
    time: valid ? new Intl.DateTimeFormat(TAG[locale], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(at!) : '',
    amount: money(params.amount, params.currency, locale),
  };
  const fill = (s: string) => s.replace(/\{(reference|office|date|time|amount)\}/g, (_, k: string) => values[k]!);
  return { subject: t.subject === null ? null : fill(t.subject), text: fill(t.body) };
}
