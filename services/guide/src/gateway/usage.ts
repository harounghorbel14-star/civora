/** Usage per day, tenant, route and task, for cost accounting (P10-D3). In memory; the last two days are kept. */
export interface UsageRow {
  day: string;
  tenant: string;
  route: string;
  task: string;
  calls: number;
  refusals: number;
  tokensIn: number;
  tokensOut: number;
  ms: number;
}

export class Usage {
  private readonly rows = new Map<string, UsageRow>();

  add(now: Date, tenant: string, route: string, task: string, d: { refused?: boolean; tokensIn?: number; tokensOut?: number; ms?: number }): void {
    const day = now.toISOString().slice(0, 10);
    const key = `${day}|${tenant}|${route}|${task}`;
    const row = this.rows.get(key) ?? { day, tenant, route, task, calls: 0, refusals: 0, tokensIn: 0, tokensOut: 0, ms: 0 };
    if (d.refused) row.refusals += 1;
    else row.calls += 1;
    row.tokensIn += d.tokensIn ?? 0;
    row.tokensOut += d.tokensOut ?? 0;
    row.ms += d.ms ?? 0;
    this.rows.set(key, row);
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    for (const [k, r] of this.rows) if (r.day !== day && r.day !== yesterday) this.rows.delete(k);
  }

  snapshot(): UsageRow[] {
    return [...this.rows.values()].map((r) => ({ ...r })).sort((a, b) => `${a.day}${a.tenant}${a.route}`.localeCompare(`${b.day}${b.tenant}${b.route}`));
  }
}
