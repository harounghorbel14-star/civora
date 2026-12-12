import { BadGatewayException, BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpException, HttpStatus, Inject,
  NotFoundException, Param, Post, Req, Res, ServiceUnavailableException, UnprocessableEntityException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { IdentityGuard, type IdentifiedRequest, RequireStepUp } from '../identity-access/public-api';
import { type Caller, PaymentsError } from './payments.repository';
import type { IntentView, Payments } from './payments.service';
import { PAYMENTS } from './tokens';

class StartPaymentDto {
  @ApiProperty({ description: 'One of the caller\'s open cases' }) caseId!: string;
  @ApiProperty({ example: 'SYNTHETIC-FEE', description: 'The code of one of the case type\'s fees (the amount comes from the fee, never from the client)' })
  feeCode!: string;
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
  constructor(@Inject(PAYMENTS) private readonly payments: Payments | null) {}

  private p(): Payments {
    if (!this.payments) throw new ServiceUnavailableException('Payments are not available in this cell');
    return this.payments;
  }

  private citizen(req: IdentifiedRequest): Caller {
    const id = req.identity!;
    if (id.realm !== 'citizens') throw new ForbiddenException('a fee is paid by a citizen for their own case');
    return { personId: id.personId, tenantId: null };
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

  @Get('v1/me/payments')
  @UseGuards(IdentityGuard)
  @ApiOperation({ summary: 'The caller\'s payments, newest first (citizens)' })
  async mine(@Req() req: IdentifiedRequest): Promise<IntentView[]> {
    try { return await this.p().mine(this.citizen(req)); } catch (e) { rethrow(e); }
  }
}
