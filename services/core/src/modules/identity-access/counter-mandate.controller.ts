import { BadRequestException, Body, Controller, ForbiddenException, HttpCode, HttpException, HttpStatus, Inject, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import {
  ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiServiceUnavailableResponse, ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { type CounterMandates, CounterMandateQuota } from './counter-mandate';
import { CounterRecoveryInvalid } from './counter-recovery';
import type { IdentifiedRequest } from './identity.guard';
import { type CounterRevocations } from './counter-revocation';
import { type MinorMandates } from './minor-mandate';
import { RequireStepUp } from './step-up.guard';
import { COUNTER_MANDATES, COUNTER_REVOCATIONS, MINOR_MANDATES } from './tokens';

class CounterMandateBody {
  @ApiProperty({ example: 'person@example.invalid', description: 'The e-mail address of the principal\'s citizen account, as the principal gives it' }) email!: string;
  @ApiProperty({ enum: ['cin', 'passport'], description: 'The principal\'s identity document, checked in person' }) documentType!: string;
  @ApiProperty({ example: '00000000', description: 'Its number (kept only as a keyed digest)' }) documentNumber!: string;
  @ApiProperty({ description: 'As written on the document' }) firstName!: string;
  @ApiProperty({ description: 'As written on the document' }) lastName!: string;
  @ApiProperty({ type: [String], example: ['benefits:read'], description: 'What the agent may do, as the principal said it' }) scopes!: string[];
  @ApiPropertyOptional({ format: 'date-time', description: 'Defaults to now' }) validFrom?: string;
  @ApiProperty({ format: 'date-time', description: 'At most 366 days after validFrom' }) expiresAt!: string;
  @ApiProperty({ description: 'PROPOSED (PV-7): the officer spoke with the person alone, without the future agent present. Must be true.' }) seenAlone!: boolean;
  @ApiProperty({ description: 'PROPOSED (PV-7): the person said in their own words what the agent may do. Must be true.' }) readBack!: boolean;
}
class PrincipalNotifiedDto {
  @ApiProperty() sms!: boolean;
  @ApiProperty() email!: boolean;
}
class CounterMandateDto {
  @ApiProperty({ enum: ['created', 'not-matched', 'limited'], description: 'not-matched does not say whether an account exists' }) outcome!: string;
  @ApiPropertyOptional({ format: 'uuid' }) mandateId?: string;
  @ApiPropertyOptional({ description: 'Shown once: printed for the principal, who gives it to the person they chose' }) invitationCode?: string;
  @ApiPropertyOptional({ type: [String] }) scopes?: string[];
  @ApiPropertyOptional({ format: 'date-time' }) validFrom?: string;
  @ApiPropertyOptional({ format: 'date-time' }) expiresAt?: string;
  @ApiPropertyOptional({ type: PrincipalNotifiedDto }) principalNotified?: PrincipalNotifiedDto;
}

/**
 * A mandate set up at a counter (Phase 9 week 3, J3; docs/phase-9/06): an agent with the realm role `mandate-agent`,
 * signed in recently with their security key, after checking the principal's identity document in person.
 */
@ApiTags('identity')
@ApiBearerAuth()
@Controller('v1/workspace/counter-mandates')
export class CounterMandateController {
  constructor(@Inject(COUNTER_MANDATES) private readonly mandates: CounterMandates | null) {}

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  @ApiOperation({ operationId: 'createMandateAtCounter', summary: 'Set up a mandate for a citizen who is at the counter, after checking their identity document (agents, recent sign-in)' })
  @ApiBody({ type: CounterMandateBody })
  @ApiOkResponse({ type: CounterMandateDto })
  @ApiForbiddenResponse({ description: 'Not an institution\'s agent with the role mandate-agent' })
  @ApiTooManyRequestsResponse({ description: 'The principal reached the daily limit on mandates' })
  @ApiServiceUnavailableResponse({ description: 'Mandates at a counter are not configured in this cell' })
  async create(@Req() req: IdentifiedRequest, @Body() body: unknown): Promise<CounterMandateDto> {
    const id = req.identity!;
    if (id.realm !== 'staff' || !id.tenantId || !id.roles.includes('mandate-agent')) throw new ForbiddenException('Agents of an institution with the role mandate-agent only');
    if (!this.mandates) throw new ServiceUnavailableException('Mandates at a counter are not configured in this cell');
    try {
      return await this.mandates.create({ tenantId: id.tenantId, personId: id.personId }, (body ?? {}) as Record<string, unknown>, String(req.headers['x-request-id'] ?? ''));
    } catch (e) {
      if (e instanceof CounterRecoveryInvalid) throw new BadRequestException({ errors: e.errors });
      if (e instanceof CounterMandateQuota) throw new HttpException('Too many mandates for this person today; try again tomorrow', HttpStatus.TOO_MANY_REQUESTS);
      throw e;
    }
  }
}

class MinorMandateBody {
  @ApiProperty({ example: 'parent@example.invalid', description: 'The e-mail address of the parent\'s (or guardian\'s) citizen account' }) email!: string;
  @ApiProperty({ enum: ['cin', 'passport'], description: 'The parent\'s identity document, checked in person' }) documentType!: string;
  @ApiProperty({ example: '00000000', description: 'Its number (kept only as a keyed digest)' }) documentNumber!: string;
  @ApiProperty({ description: 'As written on the document' }) firstName!: string;
  @ApiProperty({ description: 'As written on the document' }) lastName!: string;
  @ApiProperty({ enum: ['parental', 'guardianship'], description: 'PROPOSED (PV-8): parental (a birth certificate naming the parent) or guardianship (a court decision)' }) basis!: string;
  @ApiProperty({ example: 'SYN-2015-0001', description: 'The number of the minor\'s birth certificate (kept only as a keyed digest, to find the same minor again)' }) minorDocumentNumber!: string;
  @ApiProperty({ format: 'date', description: 'The minor\'s date of birth on that document: used once to compute the majority, not stored' }) minorBirthDate!: string;
  @ApiProperty({ description: 'The officer checked a document naming this parent or guardian. Must be true.' }) linkChecked!: boolean;
  @ApiProperty({ type: [String], example: ['benefits:read'], description: 'What the parent may do for the minor' }) scopes!: string[];
}
class MinorMandateDto {
  @ApiProperty({ enum: ['granted', 'not-matched', 'exists', 'limited'], description: 'exists: this parent already holds one for this minor; limited: two holders already, or the officer\'s limit' }) outcome!: string;
  @ApiPropertyOptional({ format: 'uuid' }) mandateId?: string;
  @ApiPropertyOptional({ enum: ['parental', 'guardianship'] }) basis?: string;
  @ApiPropertyOptional({ type: [String] }) scopes?: string[];
  @ApiPropertyOptional({ format: 'date', description: 'The date of majority: the mandate ends then' }) endsOn?: string;
  @ApiPropertyOptional({ type: PrincipalNotifiedDto, description: 'How the parent was told' }) parentNotified?: PrincipalNotifiedDto;
  @ApiPropertyOptional({ description: 'How many other holders for the same minor were told' }) othersNotified?: number;
}

/**
 * A parental or guardianship mandate for a minor (Phase 9 week 4, P9-SEC1; docs/phase-9/07), PROPOSED until Q9-1: an
 * agent with the realm role `mandate-agent`, signed in recently with their security key, after checking the parent's
 * identity document and a document naming them as the minor's parent or guardian.
 */
@ApiTags('identity')
@ApiBearerAuth()
@Controller('v1/workspace/minor-mandates')
export class MinorMandateController {
  constructor(@Inject(MINOR_MANDATES) private readonly mandates: MinorMandates | null) {}

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  @ApiOperation({ operationId: 'grantMinorMandateAtCounter', summary: 'Record a parental or guardianship mandate for a minor, at a counter (agents, recent sign-in; PROPOSED until Q9-1)' })
  @ApiBody({ type: MinorMandateBody })
  @ApiOkResponse({ type: MinorMandateDto })
  @ApiForbiddenResponse({ description: 'Not an institution\'s agent with the role mandate-agent' })
  @ApiServiceUnavailableResponse({ description: 'Mandates at a counter are not configured in this cell' })
  async grant(@Req() req: IdentifiedRequest, @Body() body: unknown): Promise<MinorMandateDto> {
    const id = req.identity!;
    if (id.realm !== 'staff' || !id.tenantId || !id.roles.includes('mandate-agent')) throw new ForbiddenException('Agents of an institution with the role mandate-agent only');
    if (!this.mandates) throw new ServiceUnavailableException('Mandates at a counter are not configured in this cell');
    try {
      return await this.mandates.grant({ tenantId: id.tenantId, personId: id.personId }, (body ?? {}) as Record<string, unknown>, String(req.headers['x-request-id'] ?? ''));
    } catch (e) {
      if (e instanceof CounterRecoveryInvalid) throw new BadRequestException({ errors: e.errors });
      throw e;
    }
  }
}

class CounterRevocationBody {
  @ApiProperty({ example: 'person@example.invalid', description: 'The e-mail address of the principal\'s citizen account' }) email!: string;
  @ApiProperty({ enum: ['cin', 'passport'], description: 'The principal\'s identity document, checked in person' }) documentType!: string;
  @ApiProperty({ example: '00000000', description: 'Its number (kept only as a keyed digest)' }) documentNumber!: string;
  @ApiProperty({ description: 'As written on the document' }) firstName!: string;
  @ApiProperty({ description: 'As written on the document' }) lastName!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'The mandate to revoke; or all: true' }) mandateId?: string;
  @ApiPropertyOptional({ description: 'Revoke every open mandate the person gave' }) all?: boolean;
}
class CounterRevocationDto {
  @ApiProperty({ enum: ['revoked', 'nothing-open', 'not-matched', 'limited'], description: 'not-matched does not say whether an account exists' }) outcome!: string;
  @ApiPropertyOptional({ type: [String], description: 'The numbers of the mandates revoked' }) revoked?: string[];
  @ApiPropertyOptional({ type: PrincipalNotifiedDto }) principalNotified?: PrincipalNotifiedDto;
}

/** Revocation at a counter (Phase 9 week 4, J3; docs/phase-9/07): the principal, present with their identity document. */
@ApiTags('identity')
@ApiBearerAuth()
@Controller('v1/workspace/counter-revocations')
export class CounterRevocationController {
  constructor(@Inject(COUNTER_REVOCATIONS) private readonly revocations: CounterRevocations | null) {}

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  @ApiOperation({ operationId: 'revokeMandatesAtCounter', summary: 'Revoke one or all of the mandates a citizen at the counter gave, after checking their identity document (agents, recent sign-in)' })
  @ApiBody({ type: CounterRevocationBody })
  @ApiOkResponse({ type: CounterRevocationDto })
  @ApiForbiddenResponse({ description: 'Not an institution\'s agent with the role mandate-agent' })
  @ApiServiceUnavailableResponse({ description: 'Mandates at a counter are not configured in this cell' })
  async revoke(@Req() req: IdentifiedRequest, @Body() body: unknown): Promise<CounterRevocationDto> {
    const id = req.identity!;
    if (id.realm !== 'staff' || !id.tenantId || !id.roles.includes('mandate-agent')) throw new ForbiddenException('Agents of an institution with the role mandate-agent only');
    if (!this.revocations) throw new ServiceUnavailableException('Mandates at a counter are not configured in this cell');
    try {
      return await this.revocations.revoke({ tenantId: id.tenantId, personId: id.personId }, (body ?? {}) as Record<string, unknown>, String(req.headers['x-request-id'] ?? ''));
    } catch (e) {
      if (e instanceof CounterRecoveryInvalid) throw new BadRequestException({ errors: e.errors });
      throw e;
    }
  }
}
