import { BadRequestException, Body, Controller, ForbiddenException, HttpCode, Inject, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiProperty, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { type CounterRecovery, CounterRecoveryInvalid } from './counter-recovery';
import type { IdentifiedRequest } from './identity.guard';
import { RequireStepUp } from './step-up.guard';
import { COUNTER_RECOVERY } from './tokens';

class CounterRecoveryBody {
  @ApiProperty({ example: 'person@example.invalid', description: 'The address the person gives; the new activation link goes there' }) email!: string;
  @ApiProperty({ enum: ['cin', 'passport'], description: 'The identity document checked in person' }) documentType!: string;
  @ApiProperty({ example: '00000000', description: 'Its number (kept only as a keyed digest)' }) documentNumber!: string;
  @ApiProperty({ description: 'As written on the document' }) firstName!: string;
  @ApiProperty({ description: 'As written on the document' }) lastName!: string;
}
class CounterRecoveryDto {
  @ApiProperty({ enum: ['recovered', 'not-matched', 'limited'], description: 'not-matched does not say whether an account exists' }) outcome!: string;
}

/**
 * Recovery at a counter (R2; doc phase-6/08): an agent with the realm role `recovery-agent`, signed in recently with
 * their security key, after checking an identity document in person.
 */
@ApiTags('identity')
@ApiBearerAuth()
@Controller('v1/workspace/counter-recoveries')
export class CounterRecoveryController {
  constructor(@Inject(COUNTER_RECOVERY) private readonly recovery: CounterRecovery | null) {}

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  @ApiOperation({ operationId: 'recoverAtCounter', summary: 'Recover a citizen\'s account after checking an identity document in person (agents, recent sign-in)' })
  @ApiBody({ type: CounterRecoveryBody })
  @ApiOkResponse({ type: CounterRecoveryDto })
  @ApiForbiddenResponse({ description: 'Not an institution\'s agent with the role recovery-agent' })
  @ApiServiceUnavailableResponse({ description: 'Recovery at a counter is not configured in this cell' })
  async recover(@Req() req: IdentifiedRequest, @Body() body: unknown): Promise<CounterRecoveryDto> {
    const id = req.identity!;
    if (id.realm !== 'staff' || !id.tenantId || !id.roles.includes('recovery-agent')) throw new ForbiddenException('Agents of an institution with the role recovery-agent only');
    if (!this.recovery) throw new ServiceUnavailableException('Recovery at a counter is not configured in this cell');
    try {
      return await this.recovery.recover({ tenantId: id.tenantId, personId: id.personId }, (body ?? {}) as Record<string, unknown>, String(req.headers['x-request-id'] ?? ''));
    } catch (e) {
      if (e instanceof CounterRecoveryInvalid) throw new BadRequestException({ errors: e.errors });
      throw e;
    }
  }
}
