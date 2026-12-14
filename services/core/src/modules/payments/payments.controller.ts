import { BadGatewayException, BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, HttpException, HttpStatus, Inject,
  NotFoundException, Param, Post, Query, Req, Res, ServiceUnavailableException, UnprocessableEntityException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { IdentityGuard, type IdentifiedRequest, RequireStepUp, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { type Caller, PaymentsError } from './payments.repository';
import { type CasePaymentsView, type IntentView, type PaymentAlertView, type Payments, type ReceiptView, type ReconciliationBatchView,
  type ReconciliationReportView, type ReconciliationRunView, REFUND_REASONS, type RefundView, type StaffCaller, staffActors } from './payments.service';
import { PAYMENTS } from './tokens';

class StartPaymentDto {
  @ApiProperty({ description: 'One of the caller\'s open cases' }) caseId!: string;
  @ApiProperty({ example: 'SYNTHETIC-FEE', description: 'The code of one of the case type\'s fees (the amount comes from the fee, never from the client)' })
  feeCode!: string;
}

class RequestRefundDto {
  @ApiProperty({ example: 1000, description: 'In the currency\'s smallest unit (millimes for TND); at most what is left of the payment' }) amount!: number;
  @ApiProperty({ enum: REFUND_REASONS, description: 'second-charge for a second charge of a paid fee; institution-decision for the fee\'s payment' })
  reason!: string;
}

class RefundDecisionDto {
  @ApiProperty({ enum: ['approve', 'reject'] }) decision!: string;
}

class ReconcileDayDto {
  @ApiProperty({ example: '2026-12-12', description: 'The day to reconcile, at the provider (its settlement time zone): today so far, or one of the last 90 days' })
  day!: string;
}

function rethrow(e: unknown, res?: Response): never {
  if (e instanceof PaymentsError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    if (e.kind === 'forbidden') throw new ForbiddenException(e.message);
    // The problem body carries a fixed code (common/problem-details.filter.ts); the open payment is in Location.
    if (e.kind === 'key-reused') throw new UnprocessableEntityException({ message: e.message, code: 'idempotency-key-reused' });
    if (e.kind === 'open') {
      if (e.openIntentId) res?.setHeader('Location', `/v1/payment-intents/${e.openIntentId}`);
      throw new HttpException({ message: e.message, code: 'payment-open' }, HttpStatus.CONFLICT);
    }
    if (e.kind === 'already-paid') throw new HttpException({ message: e.message, code: 'fee-already-paid' }, HttpStatus.CONFLICT);
    if (e.kind === 'refund-open') throw new HttpException({ message: e.message, code: 'refund-open' }, HttpStatus.CONFLICT);
    if (e.kind === 'above-remaining') throw new UnprocessableEntityException({ message: e.message, code: 'refund-above-remaining' });
    // An earlier attempt's answer from the provider contradicts CIVORA's record: alerted on, resolved by a person.
    if (e.kind === 'under-review') throw new HttpException({ message: e.message, code: 'payment-under-review' }, HttpStatus.CONFLICT);
    if (e.kind === 'conflict') throw new HttpException(e.message, HttpStatus.CONFLICT);
    if (e.kind === 'unavailable') {
      res?.setHeader('Retry-After', '5');
      throw new ServiceUnavailableException(e.message);
    }
    if (e.kind === 'provider-refused') throw new BadGatewayException(e.message);
    throw new BadRequestException(e.message);
  }
  throw e;
}

/**
 * P8-API1, P8-API2 (docs/phase-8/01 §3). Payments of case fees by citizens, on a SIMULATED provider only (founder
 * decision P8-DEC1 (a)): no money moves.
 */
@ApiTags('payments')
@ApiBearerAuth()
@Controller()
export class PaymentsController {
  constructor(@Inject(PAYMENTS) private readonly payments: Payments | null, @Inject(STAFF_DIRECTORY) private readonly staff: StaffDirectory | null) {}

  private p(): Payments {
    if (!this.payments) throw new ServiceUnavailableException('Payments are not available in this cell');
    return this.payments;
  }

  private citizen(req: IdentifiedRequest): Caller {
    const id = req.identity!;
    if (id.realm !== 'citizens') throw new ForbiddenException('a fee is paid by a citizen for their own case');
    return { personId: id.personId, tenantId: null };
  }

  /** A member of staff, with the offices they work in read from iam at this request (ADR-016). */
  private async staffOnly(req: IdentifiedRequest): Promise<StaffCaller> {
    const c = await this.anyone(req);
    if (!c.tenantId) throw new ForbiddenException('for the institution\'s staff');
    return c as StaffCaller;
  }

  /** A citizen, or a member of staff with the offices they work in read from iam at this request (ADR-016). */
  private async anyone(req: IdentifiedRequest): Promise<Caller | StaffCaller> {
    const id = req.identity!;
    if (id.realm === 'citizens') return { personId: id.personId, tenantId: null };
    if (!id.tenantId) throw new ForbiddenException('a staff token carries its tenant');
    if (!this.staff) throw new ServiceUnavailableException('Payments are not available in this cell');
    const tenantAdmin = id.roles.includes('tenant-admin');
    const m = await this.staff.memberships({ personId: id.personId, tenantId: id.tenantId, tenantAdmin });
    return { personId: id.personId, tenantId: id.tenantId, tenantAdmin, actors: staffActors(id.roles),
      units: m.map((x) => x.unitId), supervised: m.filter((x) => x.role === 'supervisor').map((x) => x.unitId) };
  }

  @Post('v1/payment-intents')
  @RequireStepUp()
  @ApiOperation({
    summary: 'Pay a fee of one of the caller\'s open cases (citizens, recent sign-in; P8-API1). Returns the provider\'s page to go to. '
      + 'The same Idempotency-Key with the same request returns the same payment (200); with another request 422. '
      + '409 when the fee is paid (code fee-already-paid), or while another payment of it is open (code payment-open; Location: the caller\'s '
      + 'open payment, to resume). An earlier attempt is first settled with the provider (its page closed, or its payment recorded): '
      + '503 if the provider does not answer; 409 code payment-under-review if its answer contradicts CIVORA\'s record. SIMULATED provider only',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'A UUID made by the client for this payment; reused on every retry' })
  @ApiBody({ type: StartPaymentDto })
  @ApiResponse({ status: 201, description: 'A new payment, sent to the provider' })
  @ApiResponse({ status: 200, description: 'The payment this Idempotency-Key already made' })
  async start(@Req() req: IdentifiedRequest, @Headers('idempotency-key') key: string | undefined, @Body() body: StartPaymentDto,
    @Res({ passthrough: true }) res: Response): Promise<IntentView> {
    try {
      const out = await this.p().start(this.citizen(req), key, body ?? {});
      res.status(out.created ? HttpStatus.CREATED : HttpStatus.OK);
      return out.intent;
    } catch (e) {
      rethrow(e, res);
    }
  }

  @Get('v1/payment-intents/:id')
  @UseGuards(IdentityGuard)
  @ApiOperation({ summary: 'A payment of the caller, with its history (P8-API2). Another person\'s → 404' })
  async get(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<IntentView> {
    try { return await this.p().get(this.citizen(req), id); } catch (e) { rethrow(e); }
  }

  @Get('v1/cases/:id/payments')
  @UseGuards(IdentityGuard)
  @ApiOperation({
    summary: 'The fees of a case and its payments (P8-F1): each fee with where it stands and whether the applicant can pay it now, and '
      + 'the history of its payments. The applicant reads their own case; staff a case of an office they work in or supervise (Cedar '
      + 'payment:view), with every change and its source. Anything else → 404. SIMULATED provider only',
  })
  async casePayments(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<CasePaymentsView> {
    try { return await this.p().casePayments(await this.anyone(req), id); } catch (e) { rethrow(e); }
  }

  @Post('v1/payment-intents/:id/refunds')
  @RequireStepUp()
  @ApiOperation({
    summary: 'Start a refund of a charge of a case (staff, recent sign-in; P8-F3). A supervisor of the office that holds the case (Cedar '
      + 'payment:refund). Above the institution\'s threshold it waits for a second supervisor (state awaiting-approval); otherwise it is sent '
      + 'to the provider now. The same Idempotency-Key with the same request returns the same refund (200); with another 422. 409 code '
      + 'refund-open while another refund of the payment is open; 422 code refund-above-remaining above what is left. PROPOSED DEFAULTS '
      + 'pending Q8-5. SIMULATED provider only',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'A UUID made by the client for this refund; reused on every retry' })
  @ApiBody({ type: RequestRefundDto })
  @ApiResponse({ status: 201, description: 'A new refund' })
  @ApiResponse({ status: 200, description: 'The refund this Idempotency-Key already made' })
  async requestRefund(@Req() req: IdentifiedRequest, @Param('id') id: string, @Headers('idempotency-key') key: string | undefined,
    @Body() body: RequestRefundDto, @Res({ passthrough: true }) res: Response): Promise<RefundView> {
    try {
      const out = await this.p().requestRefund(await this.staffOnly(req), id, key, body ?? {});
      res.status(out.created ? HttpStatus.CREATED : HttpStatus.OK);
      return out.refund;
    } catch (e) {
      rethrow(e, res);
    }
  }

  @Post('v1/payment-refunds/:id/decision')
  @RequireStepUp()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Approve or reject a refund awaiting approval (staff, recent sign-in; P8-F3): a supervisor of the office that holds the case, '
      + 'never the person who asked (Cedar payment:refund-approve, four eyes; checked by the database too). Approved: sent to the provider. '
      + '409 if already decided. PROPOSED DEFAULTS pending Q8-5',
  })
  @ApiBody({ type: RefundDecisionDto })
  async decideRefund(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: RefundDecisionDto): Promise<RefundView> {
    try { return await this.p().decideRefund(await this.staffOnly(req), id, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/receipts/:id')
  @UseGuards(IdentityGuard)
  @ApiOperation({
    summary: 'A receipt (P8-F2): the payer\'s own, or for staff one of a case whose payments they may read (Cedar payment:view). Anything '
      + 'else → 404. Every receipt is a PROTOTYPE (its legal value is open: Q8-4), and simulated while the provider is',
  })
  async receipt(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<ReceiptView> {
    try { return await this.p().receipt(await this.anyone(req), id); } catch (e) { rethrow(e); }
  }

  @Get('v1/me/receipts')
  @UseGuards(IdentityGuard)
  @ApiOperation({ summary: 'The caller\'s receipts, newest first (citizens; P8-F2). PROTOTYPES (Q8-4)' })
  async myReceipts(@Req() req: IdentifiedRequest): Promise<ReceiptView[]> {
    try { return await this.p().myReceipts(this.citizen(req)); } catch (e) { rethrow(e); }
  }

  @Get('v1/me/payments')
  @UseGuards(IdentityGuard)
  @ApiOperation({ summary: 'The caller\'s payments, newest first (citizens)' })
  async mine(@Req() req: IdentifiedRequest): Promise<IntentView[]> {
    try { return await this.p().mine(this.citizen(req)); } catch (e) { rethrow(e); }
  }
  @Get('v1/admin/reconciliation')
  @UseGuards(IdentityGuard)
  @ApiOperation({
    summary: 'The institution\'s reconciliation with the provider\'s settlement (finance staff, Cedar reconciliation:view; P8-D4, P8-API4): '
      + 'one batch per settlement file and day, newest day first, with what CIVORA expected and what the file held, how many differences '
      + 'and how many are open for a person; current: the latest batch of its day. Days from..to (YYYY-MM-DD, at most 92 apart; default the '
      + 'last 31 days). 403 for anyone else. SIMULATED provider only',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-11-13' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-13' })
  async reconciliation(@Req() req: IdentifiedRequest, @Query('from') from?: string, @Query('to') to?: string): Promise<ReconciliationBatchView[]> {
    try { return await this.p().reconciliationBatches(await this.staffOnly(req), { from, to }); } catch (e) { rethrow(e); }
  }

  @Get('v1/admin/reconciliation/:id')
  @UseGuards(IdentityGuard)
  @ApiOperation({
    summary: 'A reconciliation batch and its report of differences (finance staff, Cedar reconciliation:view; P8-D4): each difference by kind, '
      + 'intent, refund and provider reference (never by card), the amounts expected and found, and whether reconciliation applied it (the '
      + 'provider\'s word that was missing and agrees) or left it open for a person. Another institution\'s → 404',
  })
  async reconciliationReport(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<ReconciliationReportView> {
    try { return await this.p().reconciliationReport(await this.staffOnly(req), id); } catch (e) { rethrow(e); }
  }

  @Post('v1/admin/reconciliation')
  @RequireStepUp()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reconcile a day again (finance staff, recent sign-in, Cedar reconciliation:run; P8-D4): after a difference was settled with the '
      + 'provider, or for a day the schedule did not reach. Fetches the provider\'s settlement for the institution\'s merchant account, matches '
      + 'it with CIVORA\'s record and returns a new batch (the latest of a day is the current one). What the provider\'s word settles is '
      + 'applied, with receipts and notifications. 503 if the provider gives no file. SIMULATED provider only',
  })
  @ApiBody({ type: ReconcileDayDto })
  async reconcile(@Req() req: IdentifiedRequest, @Body() body: ReconcileDayDto, @Res({ passthrough: true }) res: Response): Promise<ReconciliationRunView> {
    try { return await this.p().runReconciliation(await this.staffOnly(req), body ?? {}); } catch (e) { rethrow(e, res); }
  }

  @Get('v1/admin/payment-alerts')
  @UseGuards(IdentityGuard)
  @ApiOperation({
    summary: 'The institution\'s payment alerts (finance staff, Cedar payment-alerts:view; P8-SEC4): payment attempts or declines above a '
      + 'threshold in a window, per person or per institution, newest first, each with its count, its threshold (PROPOSED pending Q8-8: '
      + 'thresholdProposed) and the attempts it counted (the latest 50) by reference and case, never the person. Recorded on days from..to '
      + '(YYYY-MM-DD, at most 92 apart; default the last 31 days). An alert blocks nothing. 403 for anyone else. SIMULATED provider only',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-11-13' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-13' })
  async paymentAlerts(@Req() req: IdentifiedRequest, @Query('from') from?: string, @Query('to') to?: string): Promise<PaymentAlertView[]> {
    try { return await this.p().paymentAlerts(await this.staffOnly(req), { from, to }); } catch (e) { rethrow(e); }
  }
}
