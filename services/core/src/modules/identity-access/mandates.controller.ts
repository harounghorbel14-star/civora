import { HttpException, HttpStatus, BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { MANDATE_ACTIONS as POLICY_ACTIONS, type PolicyEngine } from '@civora/policies';
import { IdentityGuard, type IdentifiedRequest } from './identity.guard';
import { newInvitationCode, type IamRepository, type MandateRow } from './iam.repository';
import { effectiveStatus, MANDATE_ACTIONS, MANDATE_DOMAINS, mandateProblems } from './mandate-rules';
import { IAM_REPOSITORY, POLICY_ENGINE } from './tokens';

const SCOPE_HELP = `Each scope is <domain>:<action>, domain in ${MANDATE_DOMAINS.join(', ')}, action in ${MANDATE_ACTIONS.join(', ')}`;

export class MandateDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['principal', 'agent'], description: 'Your side of the mandate' }) role!: 'principal' | 'agent';
  @ApiProperty({ enum: ['proposed', 'active', 'revoked', 'expired'] }) status!: string;
  @ApiProperty({ type: [String], example: ['cases:read', 'payments:submit'], description: SCOPE_HELP }) scopes!: string[];
  @ApiProperty({ format: 'date-time' }) validFrom!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiPropertyOptional({ format: 'date-time', type: String }) acceptedAt?: string;
  @ApiPropertyOptional({ format: 'date-time', type: String }) revokedAt?: string;
  @ApiProperty({ enum: ['voluntary', 'parental', 'guardianship'], description: 'Phase 9: voluntary (the principal chose the agent), or parental or guardianship (the principal is a minor; recorded at a counter, ends at majority; PROPOSED until Q9-1)' }) legalBasis!: string;
}
export class CreatedMandateDto extends MandateDto {
  @ApiProperty({ description: 'Give this code to the agent, once. It is not stored and cannot be shown again' }) invitationCode!: string;
}
class CreateMandate {
  @ApiProperty({ type: [String], example: ['cases:read'], description: SCOPE_HELP }) scopes!: string[];
  @ApiPropertyOptional({ format: 'date-time', description: 'Default: now' }) validFrom?: string;
  @ApiProperty({ format: 'date-time', description: 'At most 366 days after validFrom' }) expiresAt!: string;
}
class AcceptMandate {
  @ApiProperty({ description: 'The invitation code received from the principal' }) invitationCode!: string;
}
class MandateEventDto {
  /** A life-cycle event, or `<domain>:<level>` when the agent used the mandate in a module (Phase 9, P9-F3), e.g. `benefits:read`. */
  @ApiProperty({ example: 'acted', description: "created, created-at-counter (set up for the principal at a counter, Phase 9), granted-at-counter (a minor's parental or guardianship mandate, Phase 9), accepted, revoked, revoked-at-counter (Phase 9), renounced, acted, or <domain>:<level> (e.g. benefits:read) when the agent used the mandate" }) action!: string;
  @ApiProperty({ enum: ['principal', 'agent'] }) actorRole!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
}

class PermissionDto {
  @ApiProperty({ example: 'cases:read' }) action!: string;
  @ApiProperty() allowed!: boolean;
}
class PermissionsDto {
  @ApiProperty({ format: 'uuid' }) mandateId!: string;
  @ApiProperty({ enum: ['principal', 'agent'] }) role!: string;
  @ApiProperty({ type: [PermissionDto] }) permissions!: PermissionDto[];
}

class ActingDto {
  @ApiProperty({ format: 'uuid' }) mandateId!: string;
  @ApiProperty({ type: [String], example: ['cases:read'] }) scopes!: string[];
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}

function toDto(m: MandateRow, me: string): MandateDto {
  return {
    id: m.id,
    role: m.principal_id === me ? 'principal' : 'agent',
    status: effectiveStatus(m.status, m.expires_at),
    scopes: m.scopes,
    validFrom: m.valid_from.toISOString(),
    expiresAt: m.expires_at.toISOString(),
    createdAt: m.created_at.toISOString(),
    acceptedAt: m.accepted_at?.toISOString(),
    revokedAt: m.revoked_at?.toISOString(),
    legalBasis: m.legal_basis ?? 'voluntary',
  };
}

/**
 * Mandates (P3-F5, P3-API5): a principal lets an agent act on their behalf within scopes until an expiry.
 * The agent is never chosen from a directory: the principal hands over a one-time invitation code.
 * Each action is recorded and visible to both parties (P3-AC3).
 */
@ApiTags('mandates')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'No valid access token' })
@UseGuards(IdentityGuard)
@Controller('v1/mandates')
export class MandatesController {
  constructor(@Inject(IAM_REPOSITORY) private readonly repo: IamRepository, @Inject(POLICY_ENGINE) private readonly policies: PolicyEngine) {}

  @Post()
  @ApiOperation({ operationId: 'createMandate', summary: 'Propose a mandate; returns a one-time invitation code for the agent' })
  @ApiBody({ type: CreateMandate })
  @ApiCreatedResponse({ type: CreatedMandateDto })
  async create(@Req() req: IdentifiedRequest, @Body() body: unknown): Promise<CreatedMandateDto> {
    const b = (body ?? {}) as Record<string, unknown>;
    const errors = mandateProblems({ scopes: b.scopes, validFrom: b.validFrom, expiresAt: b.expiresAt });
    if (errors.length) throw new BadRequestException({ errors });
    const code = newInvitationCode();
    const me = req.identity!.personId;
    const m = await this.repo.createMandate(
      me,
      { scopes: b.scopes as string[], validFrom: b.validFrom ? new Date(String(b.validFrom)) : new Date(), expiresAt: new Date(String(b.expiresAt)) },
      code,
    ).catch((e: unknown) => {
      // R-P3-15: at most 30 proposals a day per person (database quota).
      if ((e as { code?: string }).code === '53400') throw new HttpException('Too many mandates proposed today; try again tomorrow', HttpStatus.TOO_MANY_REQUESTS);
      throw e;
    });
    return { ...toDto(m, me), invitationCode: code };
  }

  @Get()
  @ApiOperation({ operationId: 'listMandates', summary: 'Mandates where you are the principal or the agent' })
  @ApiOkResponse({ type: [MandateDto] })
  async list(@Req() req: IdentifiedRequest): Promise<MandateDto[]> {
    const me = req.identity!.personId;
    return (await this.repo.listMandates(me)).map((m) => toDto(m, me));
  }

  @Post(':id\\:accept')
  @HttpCode(200)
  @ApiOperation({ operationId: 'acceptMandate', summary: 'Accept a mandate as the agent, with its invitation code' })
  @ApiBody({ type: AcceptMandate })
  @ApiOkResponse({ type: MandateDto })
  @ApiNotFoundResponse({ description: 'No such open mandate, or the code does not match (deliberately not distinguished)' })
  async accept(@Req() req: IdentifiedRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown): Promise<MandateDto> {
    const code = (body as { invitationCode?: unknown } | undefined)?.invitationCode;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new BadRequestException({ errors: ['invitationCode: the 43-character code from the principal is required'] });
    const me = req.identity!.personId;
    if (!(await this.repo.acceptMandate(me, id, code))) throw new NotFoundException();
    return toDto((await this.repo.getMandate(me, id))!, me);
  }

  @Post(':id\\:revoke')
  @HttpCode(200)
  @ApiOperation({ operationId: 'revokeMandate', summary: 'End a mandate: the principal revokes it, the agent renounces it' })
  @ApiOkResponse({ type: MandateDto })
  @ApiNotFoundResponse({ description: 'No such open mandate where you are a party' })
  async revoke(@Req() req: IdentifiedRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<MandateDto> {
    const me = req.identity!.personId;
    if (!(await this.repo.revokeMandate(me, id))) throw new NotFoundException();
    return toDto((await this.repo.getMandate(me, id))!, me);
  }

  @Post(':id\\:act')
  @HttpCode(200)
  @ApiOperation({ operationId: 'actUnderMandate', summary: 'Start acting on behalf of the principal (P3-F6); recorded and visible to both parties' })
  @ApiOkResponse({ type: ActingDto })
  @ApiNotFoundResponse({ description: 'No active, unexpired mandate where you are the agent' })
  async act(@Req() req: IdentifiedRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<ActingDto> {
    const r = await this.repo.actUnderMandate(req.identity!.personId, id);
    if (!r) throw new NotFoundException();
    return { mandateId: id, scopes: r.scopes, expiresAt: r.expiresAt.toISOString() };
  }

  @Get(':id/permissions')
  @ApiOperation({ operationId: 'mandatePermissions', summary: 'What the caller may do when acting under this mandate (Cedar policies, ADR-006; P3-T4)' })
  @ApiOkResponse({ type: PermissionsDto })
  @ApiNotFoundResponse({ description: 'No such mandate where you are a party' })
  async permissions(@Req() req: IdentifiedRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<PermissionsDto> {
    const me = req.identity!.personId;
    const m = await this.repo.getMandate(me, id);
    if (!m) throw new NotFoundException();
    const now = new Date();
    const facts = {
      id: m.id, principal: m.principal_id, agent: m.agent_id ?? '', scopes: m.scopes,
      active: effectiveStatus(m.status, m.expires_at, now) === 'active' && m.valid_from.getTime() <= now.getTime(),
    };
    return {
      mandateId: m.id,
      role: m.principal_id === me ? 'principal' : 'agent',
      permissions: POLICY_ACTIONS.map((action) => ({ action, allowed: this.policies.mandateDecision({ actor: me, action, owner: m.principal_id, mandate: facts }).allowed })),
    };
  }

  @Get(':id/events')
  @ApiOperation({ operationId: 'listMandateEvents', summary: 'Every action taken on a mandate, for its principal and agent (P3-AC3)' })
  @ApiOkResponse({ type: [MandateEventDto] })
  @ApiNotFoundResponse({ description: 'No such mandate where you are a party' })
  async events(@Req() req: IdentifiedRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<MandateEventDto[]> {
    const me = req.identity!.personId;
    if (!(await this.repo.getMandate(me, id))) throw new NotFoundException();
    return (await this.repo.mandateEvents(me, id)).map((e) => ({ action: e.action, actorRole: e.actorRole, at: e.at.toISOString() }));
  }
}
