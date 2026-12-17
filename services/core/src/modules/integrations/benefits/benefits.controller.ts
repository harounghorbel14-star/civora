import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, HttpStatus, Inject, NotFoundException,
  Param, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { IdentityGuard, type IdentifiedRequest } from '../../identity-access/public-api';
import { CLAIM_ACTIONS, CLAIM_STATUSES } from '../ports/status-feed';
import { BenefitsError } from './benefits.repository';
import { type Benefits, type ClaimDetailView, BenefitsRequestError, type ClaimView } from './benefits.service';
import { BENEFITS } from './tokens';

class FollowClaimDto {
  @ApiProperty({ example: 'sim-fund', description: 'The fund\'s code (only the SIMULATED fund, sim-fund, exists)' }) fund!: string;
  @ApiProperty({ example: 'SIM-7Q2K9D4M', description: 'The claim\'s reference at the fund' }) claimReference!: string;
  @ApiProperty({ example: '482913', description: 'The check the fund gave the insured person with the reference (PROPOSED, Q9-5). Never stored' })
  holderCheck!: string;
}

class ClaimStepDto {
  @ApiProperty({ enum: CLAIM_STATUSES }) status!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
}

class ClaimDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'sim-fund' }) fund!: string;
  @ApiProperty({ example: 'SIM-7Q2K9D4M' }) claimReference!: string;
  @ApiProperty({ enum: CLAIM_STATUSES, description: 'As the fund reports it (PROPOSED vocabulary, Q9-5)' }) status!: string;
  @ApiProperty({ format: 'date-time' }) statusAt!: string;
  @ApiProperty({ type: [ClaimStepDto], description: 'Steps so far, oldest first' }) history!: ClaimStepDto[];
  @ApiPropertyOptional({ description: 'Approved or paid amount, in the currency\'s smallest unit (millimes for TND)' }) amount?: number;
  @ApiPropertyOptional({ example: 'TND' }) currency?: string;
  @ApiPropertyOptional({ enum: CLAIM_ACTIONS, description: 'What the fund asks of the person, when the status is action-needed' }) action?: string;
  @ApiProperty({ format: 'date-time', description: 'When the fund last answered for this claim' }) checkedAt!: string;
  @ApiProperty({ description: 'True when the fund did not answer this time: the status is the last one it gave' }) stale!: boolean;
  @ApiPropertyOptional({ enum: ['not-found', 'unavailable'] }) staleReason?: string;
  @ApiProperty({ description: 'True when the statuses come from a SIMULATED fund: no real claim' }) simulated!: boolean;
  @ApiProperty({ enum: ['holder', 'agent'], description: 'Who started following it: the holder, or an agent under a mandate' }) followedBy!: string;
}

class ClaimChangeDto {
  @ApiProperty({ enum: CLAIM_STATUSES }) status!: string;
  @ApiProperty({ format: 'date-time', description: 'When the fund says the claim reached this status' }) statusAt!: string;
  @ApiPropertyOptional({ enum: CLAIM_ACTIONS }) action?: string;
  @ApiPropertyOptional() amount?: number;
  @ApiPropertyOptional({ example: 'TND' }) currency?: string;
  @ApiProperty({ enum: ['follow', 'refresh', 'read', 'callback'], description: 'Where CIVORA saw it: when the claim was followed, a person\'s refresh, the scheduled read, the fund\'s signed callback' })
  source!: string;
  @ApiProperty({ format: 'date-time', description: 'When CIVORA saw it' }) seenAt!: string;
}

class ClaimDetailDto extends ClaimDto {
  @ApiProperty({ type: [ClaimChangeDto], description: 'The changes CIVORA saw, oldest first (P9-F1)' }) changes!: ClaimChangeDto[];
}

const MANDATE_QUERY = {
  name: 'mandate', required: false, format: 'uuid',
  description: 'Act for the principal of this mandate (you are its agent). Its scopes must cover the action; every use is in the mandate\'s log',
};

function rethrow(e: unknown, res?: Response): never {
  if (e instanceof BenefitsRequestError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    if (e.kind === 'forbidden') throw new ForbiddenException(e.message);
    if (e.kind === 'too-many-attempts') {
      res?.setHeader('Retry-After', '3600');
      throw new HttpException({ message: e.message, code: 'too-many-attempts' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (e.kind === 'unavailable') {
      res?.setHeader('Retry-After', '30');
      throw new ServiceUnavailableException(e.message);
    }
    throw new BadRequestException(e.message);
  }
  if (e instanceof BenefitsError) throw new HttpException({ message: e.message, code: 'too-many-claims' }, HttpStatus.CONFLICT);
  throw e;
}

/**
 * Claims at social funds (Phase 9 week 1; P9-API1, P9-F3; docs/phase-9/02). Served by the integrations module, which owns
 * the StatusFeed port and the followed claims (ADR-001 unchanged). SIMULATED fund only: no fund is connected (registers
 * S-01 to S-03 NOT STARTED).
 */
@ApiTags('benefits')
@ApiBearerAuth()
@Controller('v1/benefits/claims')
@UseGuards(IdentityGuard)
export class BenefitsController {
  constructor(@Inject(BENEFITS) private readonly benefits: Benefits | null) {}

  private b(): Benefits {
    if (!this.benefits) throw new ServiceUnavailableException('Benefit claims are not available in this cell');
    return this.benefits;
  }

  private citizen(req: IdentifiedRequest): string {
    const id = req.identity!;
    if (id.realm !== 'citizens') throw new ForbiddenException('claims are followed by the insured person, or their agent under a mandate');
    return id.personId;
  }

  @Get()
  @ApiOperation({
    operationId: 'listBenefitClaims',
    summary: 'The claims at social funds the caller follows, or (with mandate) the principal\'s, needing benefits:read (P9-API1, P9-F3). '
      + 'Each is asked of the fund again; when the fund does not answer, the last status it gave, marked stale. SIMULATED fund only',
  })
  @ApiQuery(MANDATE_QUERY)
  @ApiResponse({ status: 200, type: [ClaimDto] })
  @ApiResponse({ status: 403, description: 'Staff, or no active mandate of yours allows benefits:read' })
  @ApiResponse({ status: 503, description: 'Not available in this cell (STATUS_FEED_MODE off)' })
  async list(@Req() req: IdentifiedRequest, @Query('mandate') mandate?: string): Promise<ClaimView[]> {
    try {
      const b = this.b();
      return await b.list(await b.caller(this.citizen(req), mandate, 'benefits:read'));
    } catch (e) { rethrow(e); }
  }

  @Post()
  @ApiOperation({
    operationId: 'followBenefitClaim',
    summary: 'Follow a claim at a fund, by its reference and the holder check the fund gave (P9-F3); with mandate, for the principal, '
      + 'needing benefits:submit. 201 new; 200 already followed. 404 when the fund knows no such claim or the check does not match (never '
      + 'told apart). 429 after ten claims not found in an hour (PROPOSED). 409 at twenty followed claims (PROPOSED). SIMULATED fund only',
  })
  @ApiQuery(MANDATE_QUERY)
  @ApiBody({ type: FollowClaimDto })
  @ApiResponse({ status: 201, type: ClaimDto })
  @ApiResponse({ status: 200, type: ClaimDto, description: 'Already followed: refreshed' })
  async follow(@Req() req: IdentifiedRequest, @Body() body: FollowClaimDto, @Res({ passthrough: true }) res: Response,
    @Query('mandate') mandate?: string): Promise<ClaimView> {
    try {
      const b = this.b();
      const out = await b.follow(await b.caller(this.citizen(req), mandate, 'benefits:submit'), body);
      res.status(out.created ? HttpStatus.CREATED : HttpStatus.OK);
      return out.claim;
    } catch (e) { rethrow(e, res); }
  }

  @Get(':id')
  @ApiOperation({
    operationId: 'getBenefitClaim',
    summary: 'One followed claim, asked of the fund again, with the changes CIVORA saw (P9-F1); with mandate, the principal\'s, needing '
      + 'benefits:read. SIMULATED fund only',
  })
  @ApiQuery(MANDATE_QUERY)
  @ApiResponse({ status: 200, type: ClaimDetailDto })
  @ApiResponse({ status: 403, description: 'Staff, or no active mandate of yours allows benefits:read' })
  @ApiResponse({ status: 404, description: 'No such followed claim of yours (or of the principal)' })
  async get(@Req() req: IdentifiedRequest, @Param('id') id: string, @Query('mandate') mandate?: string): Promise<ClaimDetailView> {
    try {
      const b = this.b();
      return await b.get(await b.caller(this.citizen(req), mandate, 'benefits:read'), id);
    } catch (e) { rethrow(e); }
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'unfollowBenefitClaim', summary: 'Stop following a claim; with mandate, for the principal, needing benefits:submit' })
  @ApiQuery(MANDATE_QUERY)
  @ApiResponse({ status: 204, description: 'No longer followed' })
  @ApiResponse({ status: 404, description: 'No such followed claim of yours (or of the principal)' })
  async unfollow(@Req() req: IdentifiedRequest, @Param('id') id: string, @Query('mandate') mandate?: string): Promise<void> {
    try {
      const b = this.b();
      await b.unfollow(await b.caller(this.citizen(req), mandate, 'benefits:submit'), id);
    } catch (e) { rethrow(e); }
  }
}
