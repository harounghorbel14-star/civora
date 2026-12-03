import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpException, HttpStatus, Inject, NotFoundException, Param, Post, Put, Req,
  ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IdentityGuard, type IdentifiedRequest } from '../identity-access/public-api';
import { type Caller, CasesError } from './cases.repository';
import { type Cases, staffActors } from './cases.service';
import { CASES } from './tokens';

class OpenCaseDto {
  @ApiProperty({ example: '6f1c2c5e-3a43-4d8e-9c55-2b7f0d1e9a10', description: 'The institution (tenant) that offers the case type (GET /v1/case-offerings)' }) tenantId!: string;
  @ApiProperty({ example: 'CT-TN-CIV-BIRTH-EXTRACT' }) caseType!: string;
  @ApiProperty({ description: 'The intake form, valid against the case type\'s intake schema (GET /v1/case-types)', type: 'object', additionalProperties: true }) intake!: Record<string, unknown>;
}
class TransitionDto {
  @ApiProperty({ example: 'request-correction', description: 'A transition of the case type, available from the current state to the caller' }) transition!: string;
  @ApiProperty({ example: 2, description: 'The case version the caller read: a changed case answers 409' }) expectedVersion!: number;
  @ApiPropertyOptional({ example: 'illegible-document', description: 'Required by correction and rejection transitions (F5, F6)' }) reasonCode?: string;
  @ApiPropertyOptional({ description: 'Staff only, internal: never shown to the applicant. 1 to 2000 characters' }) note?: string;
}
class OfferingDto {
  @ApiProperty({ example: { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' }, description: 'The institution\'s name in ar, fr and en' })
  institution!: Record<string, string>;
  @ApiProperty({ example: true }) active!: boolean;
}

function rethrow(e: unknown): never {
  if (e instanceof CasesError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    if (e.kind === 'forbidden') throw new ForbiddenException(e.message);
    if (e.kind === 'conflict') throw new HttpException(e.message, HttpStatus.CONFLICT);
    if (e.kind === 'too-many') throw new HttpException(e.message, HttpStatus.TOO_MANY_REQUESTS);
    const errors = (e as CasesError & { errors?: string[] }).errors;
    throw new BadRequestException(errors ? { message: e.message, errors } : e.message);
  }
  throw e;
}

/** A citizen applies and follows their own cases; staff act on their tenant's cases with a case role. */
function caller(req: IdentifiedRequest, as: 'citizen' | 'case-staff' | 'tenant-admin' | 'any'): Caller {
  const id = req.identity!;
  if (id.realm === 'citizens') {
    if (as === 'case-staff' || as === 'tenant-admin') throw new ForbiddenException('this is for an institution\'s staff');
    return { personId: id.personId, tenantId: null, tenantAdmin: false, actors: [] };
  }
  if (as === 'citizen') throw new ForbiddenException('this is for citizens');
  if (!id.tenantId) throw new ForbiddenException('a staff token carries its tenant');
  const c: Caller = { personId: id.personId, tenantId: id.tenantId, tenantAdmin: id.roles.includes('tenant-admin'), actors: staffActors(id.roles) };
  if (as === 'tenant-admin' && !c.tenantAdmin) throw new ForbiddenException('tenant administrator only');
  if ((as === 'case-staff' || as === 'any') && c.actors.length === 0) throw new ForbiddenException('a case role is required (case-handler, officer or supervisor)');
  return c;
}

abstract class CasesBase {
  constructor(@Inject(CASES) private readonly cases: Cases | null) {}
  protected c(): Cases {
    if (!this.cases) throw new ServiceUnavailableException('Cases are not available in this cell');
    return this.cases;
  }
}

/** P6-D3: the case types of this cell's country pack, and which institutions offer them. Public: configuration only. */
@ApiTags('cases')
@Controller()
export class CaseTypesController extends CasesBase {
  @Get('v1/case-types')
  @ApiOperation({ summary: 'Case types of the country pack: intake schema, documents, states, transitions, reason codes, deadline (P6-D3, P6-F1)' })
  list(): unknown {
    return this.c().caseTypes();
  }

  @Get('v1/case-offerings')
  @ApiOperation({ summary: 'Which institution (tenant) accepts which case type' })
  async offerings(): Promise<unknown> {
    try { return await this.c().offerings(); } catch (e) { rethrow(e); }
  }
}

/** P6-API1, P6-API4: requests (cases), their transitions, and the citizen's own cases. */
@ApiTags('cases')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class CasesController extends CasesBase {
  @Post('v1/cases')
  @ApiOperation({ summary: 'A citizen opens a case with an institution (P6-D2); the intake is validated against the case type\'s schema (P6-F1)' })
  @ApiBody({ type: OpenCaseDto })
  async open(@Req() req: IdentifiedRequest, @Body() body: OpenCaseDto): Promise<unknown> {
    try { return await this.c().open(caller(req, 'citizen'), body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/cases/:id')
  @ApiOperation({ summary: 'A case: the applicant sees public statuses and reasons; the tenant\'s staff see state, intake and the audited history' })
  async get(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<unknown> {
    try { return await this.c().get(caller(req, 'any'), id); } catch (e) { rethrow(e); }
  }

  @Post('v1/cases/:id/transitions')
  @HttpCode(200)
  @ApiOperation({ summary: 'One step of the workflow (P6-A2): checked by the engine and the database, recorded as a hash-chained event with an outbox entry (P6-SEC5, P6-A3)' })
  @ApiBody({ type: TransitionDto })
  async transition(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: TransitionDto): Promise<unknown> {
    try { return await this.c().transition(caller(req, 'any'), id, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/me/cases')
  @ApiOperation({ summary: 'The citizen\'s own cases, newest first (P6-API4)' })
  async mine(@Req() req: IdentifiedRequest): Promise<unknown> {
    try { return await this.c().mine(caller(req, 'citizen')); } catch (e) { rethrow(e); }
  }
}

/** The tenant administrator chooses which case types the institution accepts (configuration, P6-AC1). */
@ApiTags('cases')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class OfferingsController extends CasesBase {
  @Put('v1/workspace/offerings/:caseType')
  @HttpCode(204)
  @ApiOperation({ summary: 'Offer a case type of the pack in this tenant, or stop offering it (tenant administrator)' })
  @ApiBody({ type: OfferingDto })
  async set(@Req() req: IdentifiedRequest, @Param('caseType') caseType: string, @Body() body: OfferingDto): Promise<void> {
    try { await this.c().setOffering(caller(req, 'tenant-admin'), caseType, body ?? {}); } catch (e) { rethrow(e); }
  }
}
