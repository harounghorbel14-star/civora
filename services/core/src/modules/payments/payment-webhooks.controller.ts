import { BadRequestException, ConflictException, Controller, Headers, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post, Req,
  type RawBodyRequest, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { PaymentsError, type WebhookOutcome } from './payments.repository';
import type { Payments } from './payments.service';
import { PAYMENTS } from './tokens';

/** Header values as the adapter takes them: a header sent twice is not a signature. */
function single(headers: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = typeof v === 'string' ? v : undefined;
  return out;
}

/**
 * P8-API2 (`POST /v1/webhooks/payments/{provider}`), P8-A3, P8-SEC2 (docs/phase-8/01 §3, §4.1). The provider tells
 * CIVORA what happened to a payment. No user token: the provider is not a user. Its adapter verifies the signature over
 * the raw body and the five-minute window before anything in the body is read; a refused webhook is counted and nothing
 * of it is kept. The edge gateway routes only POST here, without a token, with a small body limit
 * (infra/tests/api-gateway/routes.yaml, route payment-webhooks). SIMULATED provider only (P8-DEC1 (a)).
 */
@ApiTags('payments')
@Controller()
export class PaymentWebhooksController {
  constructor(@Inject(PAYMENTS) private readonly payments: Payments | null) {}

  @Post('v1/webhooks/payments/:provider')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'A payment provider\'s webhook (the provider only; no user token; P8-API2). The body is verified against the provider\'s '
      + 'signature and a five-minute window before it is read; an event already received is not applied twice; an amount or currency '
      + 'other than the payment\'s is recorded and refused. 200 for every verified event, with what was done (outcome)',
  })
  @ApiHeader({ name: 'x-sim-signature', required: false, description: 'The SIMULATED provider\'s signature: t=<unix seconds>,v1=<HMAC-SHA-256 hex>. A real provider\'s adapter reads its own header' })
  @ApiResponse({ status: 200, description: 'Verified: { received: true, outcome }' })
  @ApiResponse({ status: 400, description: 'Not a webhook of this provider; nothing kept' })
  @ApiResponse({ status: 401, description: 'Signature missing or wrong, or outside the time window; nothing kept' })
  @ApiResponse({ status: 404, description: 'No such provider in this cell' })
  @ApiResponse({ status: 409, description: 'An event this cell does not apply yet (refunds); the provider delivers it again later' })
  async receive(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>): Promise<{ received: true; outcome: WebhookOutcome }> {
    if (!this.payments) throw new NotFoundException('no such payment provider');
    let answer;
    try {
      answer = await this.payments.webhook(provider, req.rawBody, single(headers));
    } catch (e) {
      if (e instanceof PaymentsError && e.kind === 'invalid') throw new BadRequestException('not a webhook of this provider');
      // The database refused or was busy: the provider delivers the webhook again.
      if (e instanceof PaymentsError) throw new ServiceUnavailableException('the webhook could not be applied now; deliver it again');
      throw e;
    }
    if (answer.accepted) return { received: true, outcome: answer.outcome };
    if (answer.reason === 'unknown-provider') throw new NotFoundException('no such payment provider');
    if (answer.reason === 'signature' || answer.reason === 'stale') throw new UnauthorizedException('the webhook signature was not accepted');
    if (answer.reason === 'unsupported') throw new ConflictException('this event is not applied in this cell yet');
    throw new BadRequestException('not a webhook of this provider');
  }
}
