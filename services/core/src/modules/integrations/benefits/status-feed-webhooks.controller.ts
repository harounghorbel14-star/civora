import { BadRequestException, Controller, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post, Req, type RawBodyRequest,
  ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { SIM_FUND_SIGNATURE } from '../adapters/status-feed/simulated-fund/simulated-fund.adapter';
import type { Benefits } from './benefits.service';
import { BENEFITS } from './tokens';

/**
 * P9-F2 (docs/phase-9/05 §2): a fund tells CIVORA that a claim's state changed. No user token: the fund is not a user.
 * Its adapter verifies the signature over the raw body and the five-minute window before anything in the body is read;
 * a refused callback is counted and nothing of it is kept. Each event is applied once. The fund is not told whether
 * CIVORA follows the claim. The edge gateway routes only POST here, without a token, with a small body limit
 * (infra/tests/api-gateway/routes.yaml, route status-feed-webhooks). SIMULATED fund only (S-01 to S-03 NOT STARTED).
 */
@ApiTags('benefits')
@Controller()
export class StatusFeedWebhooksController {
  constructor(@Inject(BENEFITS) private readonly benefits: Benefits | null) {}

  @Post('v1/webhooks/status-feed/:provider')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'receiveStatusFeedCallback',
    summary: 'A fund\'s callback: a claim\'s state changed (the fund only; no user token; P9-F2). Verified against the fund\'s signature '
      + 'and a five-minute window before it is read; an event already received is not applied twice; an answer older than the one '
      + 'CIVORA has changes nothing. 200 for every verified event, whether or not CIVORA follows the claim',
  })
  @ApiHeader({ name: SIM_FUND_SIGNATURE, required: false, description: 'The SIMULATED fund\'s signature: t=<unix seconds>,v1=<HMAC-SHA-256 hex>. A real fund\'s adapter reads its own header' })
  @ApiResponse({ status: 200, description: 'Verified: { received: true, outcome } (applied or duplicate-event)' })
  @ApiResponse({ status: 400, description: 'Not a callback of this fund; nothing kept' })
  @ApiResponse({ status: 401, description: 'Signature missing or wrong, or outside the time window; nothing kept' })
  @ApiResponse({ status: 404, description: 'No such provider in this cell' })
  @ApiResponse({ status: 503, description: 'Could not be applied now; the fund delivers it again' })
  async receive(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>): Promise<{ received: true; outcome: 'applied' | 'duplicate-event' }> {
    if (!this.benefits) throw new NotFoundException('no such provider');
    let answer;
    try {
      answer = await this.benefits.callback(provider, req.rawBody, req.headers);
    } catch {
      // The database refused or was busy: the fund delivers the callback again.
      throw new ServiceUnavailableException('the callback could not be applied now; deliver it again');
    }
    if (answer.accepted) return { received: true, outcome: answer.outcome };
    if (answer.reason === 'unknown-provider') throw new NotFoundException('no such provider');
    if (answer.reason === 'signature' || answer.reason === 'stale') throw new UnauthorizedException('the callback signature was not accepted');
    throw new BadRequestException('not a callback of this fund');
  }
}
