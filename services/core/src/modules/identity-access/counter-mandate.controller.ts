import { BadRequestException, Body, Controller, ForbiddenException, HttpCode, HttpException, HttpStatus, Inject, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import {
  ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiServiceUnavailableResponse, ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { type CounterMandates, CounterMandateQuota } from './counter-mandate';
import { CounterRecoveryInvalid } from './counter-recovery';
import type { IdentifiedRequest } from './identity.guard';
import { RequireStepUp } from './step-up.guard';
import { COUNTER_MANDATES } from './tokens';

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
