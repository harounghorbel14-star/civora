import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Body, Controller, Get, Headers, HttpStatus, Inject, NotFoundException, Param, Post, Query, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { type IntegrationLogger, stdoutIntegrationLog } from '../../../integration-log';
import { PaymentRequestRejected } from '../../../ports/payment-provider';
import { SIM_CARD_GATEWAY } from '../../../tokens';
import type { SimulatedCardGateway, SimulatedWebhook } from './simulated-card-gateway';
import { pageCsp, pageLang, renderPage } from './simulated-card-page';

const REF = /^pay_[A-Za-z0-9_-]{8,64}$/;
const DELIVERY_TIMEOUT_MS = 5000;

/**
 * The SIMULATED card gateway's payment page (Phase 8 week 3; docs/phase-8/01 §4.2), served by the core in simulated mode
 * only (PAYMENTS_MODE=simulated; decision P8-DEC1 (a)); otherwise every address here answers 404. It stands for the
 * provider's own site: no CIVORA token, no card field, no money. Set PAYMENTS_SIM_PAGE_URL to where this is reached
 * (…/sim-psp) and PAYMENTS_SIM_WEBHOOK_URL to CIVORA's webhook address (…/v1/webhooks/payments/simulated-card).
 *
 * Approving or declining records the outcome at the gateway, delivers its signed webhook to CIVORA over HTTP as a
 * provider would (two tries), then sends the citizen back to CIVORA's return page. A webhook that is not delivered is
 * not lost to CIVORA: before another attempt starts, CIVORA asks the gateway what became of this one (P8-AC1).
 * Limits: the gateway keeps its payments in memory, in one process (one replica; lost on restart): development and
 * tests only. Not routed by the edge gateway.
 */
@ApiExcludeController()
@Controller('sim-psp')
export class SimulatedCardPageController {
  private readonly log: IntegrationLogger = stdoutIntegrationLog;

  constructor(@Inject(SIM_CARD_GATEWAY) private readonly gateway: SimulatedCardGateway | null) {}

  private g(): SimulatedCardGateway {
    if (!this.gateway) throw new NotFoundException();
    return this.gateway;
  }

  @Get('pay/:ref')
  show(@Param('ref') ref: string, @Query('lang') lang: unknown, @Headers('accept-language') accept: string | undefined, @Res() res: Response): void {
    const g = this.g();
    const page = REF.test(ref) ? g.page(ref) : null;
    if (!page) throw new NotFoundException('no such payment');
    this.send(res, HttpStatus.OK, page.returnUrl, renderPage({ lang: pageLang(lang, accept), ref, page, token: g.pageToken(ref) }));
  }

  @Post('pay/:ref')
  async act(@Param('ref') ref: string, @Body() body: Record<string, unknown> | undefined, @Res() res: Response): Promise<void> {
    const g = this.g();
    const page = REF.test(ref) ? g.page(ref) : null;
    if (!page) throw new NotFoundException('no such payment');
    const lang = pageLang(body?.lang, undefined);
    const outcome = body?.outcome;
    const token = typeof body?.token === 'string' ? Buffer.from(body.token) : Buffer.alloc(0);
    const expected = Buffer.from(g.pageToken(ref));
    if ((outcome !== 'approve' && outcome !== 'decline') || token.length !== expected.length || !timingSafeEqual(token, expected)) {
      this.send(res, HttpStatus.BAD_REQUEST, page.returnUrl, renderPage({ lang, ref, page, token: g.pageToken(ref) }));
      return;
    }
    let webhook: SimulatedWebhook;
    try {
      webhook = g.complete(ref, outcome);
    } catch (e) {
      if (!(e instanceof PaymentRequestRejected)) throw e;
      // Closed (cancelled by CIVORA or past its time): nothing charged; the page says so.
      this.send(res, HttpStatus.CONFLICT, page.returnUrl, renderPage({ lang, ref, page: g.page(ref)!, token: g.pageToken(ref) }));
      return;
    }
    await this.deliver(webhook);
    res.status(HttpStatus.SEE_OTHER).setHeader('Location', page.returnUrl);
    res.setHeader('Cache-Control', 'no-store');
    res.end();
  }

  /** The provider's webhook to CIVORA, as a provider sends it: the exact bytes and the signature header. */
  private async deliver(w: SimulatedWebhook): Promise<void> {
    const url = process.env.PAYMENTS_SIM_WEBHOOK_URL;
    if (!url) return;
    if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('PAYMENTS_SIM_WEBHOOK_URL must be an http(s) URL');
    const correlationId = randomUUID();
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const started = Date.now();
      let outcome: 'ok' | 'rejected' | 'unavailable' = 'unavailable';
      try {
        const r = await fetch(url, { method: 'POST', headers: w.headers, body: w.body, signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS), redirect: 'error' });
        await r.arrayBuffer();
        outcome = r.ok ? 'ok' : r.status >= 500 ? 'unavailable' : 'rejected';
      } catch {
        outcome = 'unavailable';
      }
      this.log({ correlationId, port: 'PaymentProvider', provider: 'simulated-card', mode: 'simulated', operation: 'deliverWebhook',
        purpose: 'case fee payment (P8-F1)', legalBasisRef: 'SIMULATED: no agreement (register F-01 NOT STARTED)', outcome, latencyMs: Date.now() - started });
      if (outcome !== 'unavailable') return;
    }
  }

  private send(res: Response, status: number, returnUrl: string, html: string): void {
    res.status(status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', pageCsp(returnUrl));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.send(html);
  }
}
