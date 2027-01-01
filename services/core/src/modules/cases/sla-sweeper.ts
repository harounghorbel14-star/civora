import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Cases } from './cases.service';
import { CASES } from './tokens';

/**
 * P6-F4, P6-AC2: escalates overdue cases every SLA_SWEEP_SECONDS (default 60; `off` disables it, as the tests do to
 * drive the clock themselves). Safe with several instances of the API: the database skips cases another sweep or a
 * step holds, and escalates each deadline once.
 */
@Injectable()
export class SlaSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  /** The sweep under way, if any: shutdown waits for it, so that it never runs on a closing database pool. */
  private running: Promise<void> | null = null;
  private readonly log = new Logger('SlaSweeper');

  constructor(@Inject(CASES) private readonly cases: Cases | null) {}

  onApplicationBootstrap(): void {
    const setting = process.env.SLA_SWEEP_SECONDS ?? '60';
    if (!this.cases || setting === 'off') return;
    const seconds = Number(setting);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) throw new Error('SLA_SWEEP_SECONDS: 5 to 3600, or off');
    this.timer = setInterval(() => void this.sweep(), seconds * 1000);
    this.timer.unref();
  }

  sweep(): Promise<void> {
    if (this.running || !this.cases) return this.running ?? Promise.resolve();
    // The callback of finally always runs after this assignment, so the slot is freed only by the sweep it holds.
    const run: Promise<void> = this.escalate(this.cases).finally(() => { if (this.running === run) this.running = null; });
    this.running = run;
    return run;
  }

  private async escalate(cases: Cases): Promise<void> {
    try {
      const n = await cases.escalateDue();
      if (n > 0) this.log.log(`escalated ${n} overdue case(s)`);
      const lapsed = await cases.lapseDrafts(); // P10-WAI: values nobody reviewed in time are deleted
      if (lapsed > 0) this.log.log(`${lapsed} draft(s) lapsed`);
    } catch (e) {
      this.log.error(`deadline sweep failed: ${(e as Error).message}`);
    }
  }

  /** Stops the timer and waits for a sweep under way (review of PR #35, CR-7). */
  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }
}
