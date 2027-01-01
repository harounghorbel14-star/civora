import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpException, HttpStatus, Inject, NotFoundException, Param, Post, Put, Query, Req,
  Res, ServiceUnavailableException, UnprocessableEntityException, UnsupportedMediaTypeException, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AgentGuard, type AgentRequest, IdentityGuard, type IdentifiedRequest, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { type Caller, CasesError } from './cases.repository';
import { type Cases, staffActors } from './cases.service';
import { MAX_DOCUMENT_BYTES } from './documents';
import { CASES } from './tokens';

class OpenCaseDto {
  @ApiProperty({ example: '6f1c2c5e-3a43-4d8e-9c55-2b7f0d1e9a10', description: 'The institution (tenant) that offers the case type (GET /v1/case-offerings)' }) tenantId!: string;
  @ApiProperty({ example: 'CT-TN-CIV-BIRTH-EXTRACT' }) caseType!: string;
  @ApiProperty({ example: 'TN-11', description: 'Where the applicant applies: the case goes to the institution\'s office for this jurisdiction (P6-F3)' }) jurisdiction!: string;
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
class OfficeDto {
  @ApiProperty({ example: { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' }, description: 'The office\'s name in ar, fr and en' })
  name!: Record<string, string>;
  @ApiProperty({ example: ['TN-11', 'TN-12'], description: 'The jurisdictions it serves; within an institution, one active office per jurisdiction' }) jurisdictions!: string[];
  @ApiProperty({ example: true }) active!: boolean;
}
class AssignDto {
  @ApiProperty({ example: 3, description: 'The case version the caller read: a changed case answers 409' }) expectedVersion!: number;
  @ApiPropertyOptional({ description: 'The member of the office to assign the case to (supervisor); omitted: the caller claims it (officer)' }) assignee?: string;
}

class DocumentUploadDto {
  @ApiProperty({ example: 'id-card', description: 'A document of the case type (GET /v1/case-types, `documents`)' }) documentCode!: string;
  @ApiProperty({ type: 'string', format: 'binary', description: 'PDF, JPEG or PNG, at most 10 MB, recognised by content. Scanned for malware before anything is stored' }) file!: unknown;
}

/** Multer's file in memory: only what the service reads. */
interface UploadedDocument { buffer: Buffer; originalname?: string }

function rethrow(e: unknown): never {
  if (e instanceof CasesError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    if (e.kind === 'forbidden') throw new ForbiddenException(e.message);
    if (e.kind === 'conflict') throw new HttpException(e.message, HttpStatus.CONFLICT);
    if (e.kind === 'too-many') throw new HttpException(e.message, HttpStatus.TOO_MANY_REQUESTS);
    if (e.kind === 'unavailable') throw new ServiceUnavailableException(e.message);
    if (e.kind === 'unsupported') throw new UnsupportedMediaTypeException(e.message);
    if (e.kind === 'refused') throw new UnprocessableEntityException(e.message);
    const errors = (e as CasesError & { errors?: string[] }).errors;
    throw new BadRequestException(errors ? { message: e.message, errors } : e.message);
  }
  throw e;
}

abstract class CasesBase {
  constructor(@Inject(CASES) private readonly cases: Cases | null, @Inject(STAFF_DIRECTORY) private readonly staff: StaffDirectory | null) {}
  protected c(): Cases {
    if (!this.cases) throw new ServiceUnavailableException('Cases are not available in this cell');
    return this.cases;
  }

  /**
   * The caller from the verified token (ADR-016). A citizen applies and follows their own cases; staff act with a case
   * role on the cases of the units they work in, read from iam at each request (so a membership removed in iam takes
   * effect on the next request).
   */
  protected async caller(req: IdentifiedRequest, as: 'citizen' | 'case-staff' | 'tenant-admin' | 'any'): Promise<Caller> {
    const id = req.identity!;
    if (id.realm === 'citizens') {
      if (as === 'case-staff' || as === 'tenant-admin') throw new ForbiddenException('this is for an institution\'s staff');
      return { personId: id.personId, tenantId: null, tenantAdmin: false, actors: [], units: [], supervised: [] };
    }
    if (as === 'citizen') throw new ForbiddenException('this is for citizens');
    if (!id.tenantId) throw new ForbiddenException('a staff token carries its tenant');
    const c: Caller = { personId: id.personId, tenantId: id.tenantId, tenantAdmin: id.roles.includes('tenant-admin'), actors: staffActors(id.roles), units: [], supervised: [] };
    if (as === 'tenant-admin') {
      if (!c.tenantAdmin) throw new ForbiddenException('tenant administrator only');
      return c;
    }
    if (c.actors.length === 0) throw new ForbiddenException('a case role is required (case-handler, officer or supervisor)');
    if (!this.staff) throw new ServiceUnavailableException('Cases are not available in this cell');
    const m = await this.staff.memberships({ personId: c.personId, tenantId: id.tenantId, tenantAdmin: c.tenantAdmin });
    return { ...c, units: m.map((x) => x.unitId), supervised: m.filter((x) => x.role === 'supervisor').map((x) => x.unitId) };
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

  @Get('v1/case-offices')
  @ApiOperation({ summary: 'Offices of the institutions and the jurisdictions each serves (P6-F3). Public: names and codes only' })
  @ApiQuery({ name: 'tenantId', required: false })
  async offices(@Query('tenantId') tenantId?: string): Promise<unknown> {
    try { return await this.c().offices(tenantId); } catch (e) { rethrow(e); }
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
    try { return await this.c().open(await this.caller(req, 'citizen'), body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/cases/:id')
  @ApiOperation({ summary: 'A case: the applicant sees public statuses and reasons; the tenant\'s staff see state, intake and the audited history' })
  async get(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<unknown> {
    try { return await this.c().get(await this.caller(req, 'any'), id); } catch (e) { rethrow(e); }
  }

  @Get('v1/cases/:id/reads')
  @ApiOperation({ summary: 'What staff were given of this request, when and why (S11-3): the applicant without names, a supervisor of its office with them' })
  async reads(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<unknown> {
    try { return await this.c().reads(await this.caller(req, 'any'), id); } catch (e) { rethrow(e); }
  }

  @Post('v1/cases/:id/transitions')
  @HttpCode(200)
  @ApiOperation({ summary: 'One step of the workflow (P6-A2): checked by the engine and the database, recorded as a hash-chained event with an outbox entry (P6-SEC5, P6-A3)' })
  @ApiBody({ type: TransitionDto })
  async transition(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: TransitionDto): Promise<unknown> {
    try { return await this.c().transition(await this.caller(req, 'any'), id, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/me/cases')
  @ApiOperation({ summary: 'The citizen\'s own cases, newest first (P6-API4)' })
  async mine(@Req() req: IdentifiedRequest): Promise<unknown> {
    try { return await this.c().mine(await this.caller(req, 'citizen')); } catch (e) { rethrow(e); }
  }

  @Post('v1/cases/:id/documents')
  @ApiOperation({ summary: 'The applicant adds a document the case type lists, while the case is submitted or waiting for them (P6-F2). Scanned for malware first, '
    + 'fail closed (P6-SEC4): 503 when the scan cannot run, 422 when the file is refused (recorded in the history, not stored), 415 when it is not a PDF, JPEG or PNG' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: DocumentUploadDto })
  // In memory, one file, at most 10 MB (multer answers 413 above that); a few small fields.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 2, fieldSize: 200, parts: 3 } }))
  async addDocument(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: DocumentUploadDto, @UploadedFile() file?: UploadedDocument): Promise<unknown> {
    try { return await this.c().addDocument(await this.caller(req, 'citizen'), id, body ?? {}, file); } catch (e) { rethrow(e); }
  }

  @Get('v1/cases/:id/documents/:documentId')
  @ApiOperation({ summary: 'A document of a case, decrypted and checked against its recorded SHA-256, as an attachment: the applicant, or staff who may see the case' })
  async document(@Req() req: IdentifiedRequest, @Param('id') id: string, @Param('documentId') documentId: string, @Res() res: Response): Promise<void> {
    let doc;
    try { doc = await this.c().document(await this.caller(req, 'any'), id, documentId); } catch (e) { rethrow(e); }
    res.status(200).set({
      'Content-Type': doc.mediaType,
      'Content-Length': String(doc.content.length),
      'Content-Disposition': `attachment; filename="${doc.fileName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    }).end(doc.content);
  }
}

/** P6-F3: the work of the caller's offices, and assignment. */
@ApiTags('cases')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class WorkspaceCasesController extends CasesBase {
  @Get('v1/workspace/queues')
  @ApiOperation({ summary: 'Open cases of the caller\'s offices waiting in a queue, earliest deadline first; filter mine, unassigned, overdue or all (P6-F3, P6-F4)' })
  @ApiQuery({ name: 'queue', required: false, enum: ['officer', 'supervisor', 'applicant'] })
  @ApiQuery({ name: 'filter', required: false, enum: ['mine', 'unassigned', 'overdue', 'all'], description: 'overdue: past the deadline with the clock running (P6-F4)' })
  @ApiQuery({ name: 'officeId', required: false })
  async queue(@Req() req: IdentifiedRequest, @Query('queue') queue?: string, @Query('filter') filter?: string, @Query('officeId') officeId?: string): Promise<unknown> {
    try { return await this.c().queue(await this.caller(req, 'case-staff'), { queue, filter, officeId }); } catch (e) { rethrow(e); }
  }

  @Get('v1/workspace/dashboard')
  @ApiOperation({ summary: 'Figures of the caller\'s offices over the last days: open cases by state, received, closed, processing time, deadlines met, '
    + 'reason codes; the work per officer for supervisors (P6-F9, P6-D6; Cedar WD1, WD2)' })
  @ApiQuery({ name: 'days', required: false, description: 'The period, 1 to 365 days back from now (default 30)' })
  async dashboard(@Req() req: IdentifiedRequest, @Query('days') days?: string): Promise<unknown> {
    try { return await this.c().dashboard(await this.caller(req, 'case-staff'), { days }); } catch (e) { rethrow(e); }
  }

  @Post('v1/workspace/cases/:id\\:assign')
  @HttpCode(200)
  @ApiOperation({ summary: 'An officer claims an unassigned case of their office, or a supervisor assigns it to a member of the office (P6-F3, Cedar W4/W5)' })
  @ApiBody({ type: AssignDto })
  async assign(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: AssignDto): Promise<unknown> {
    try { return await this.c().assign(await this.caller(req, 'case-staff'), id, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Post('v1/workspace/cases/:id/documents/:documentId/drafts')
  @ApiOperation({ summary: 'Ask the Workspace assistant for a draft on one document: the officer the case is assigned to (P10-WAI, Cedar AG1). 503 where its switch is off' })
  async requestDraft(@Req() req: IdentifiedRequest, @Param('id') id: string, @Param('documentId') documentId: string): Promise<unknown> {
    try { return await this.c().requestDraft(await this.caller(req, 'case-staff'), id, documentId); } catch (e) { rethrow(e); }
  }

  @Get('v1/workspace/cases/:id/drafts')
  @ApiOperation({ summary: 'The assistant\'s drafts on a case, for staff who may see it. A draft is a proposal to check, never a decision' })
  async drafts(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<unknown> {
    try { return await this.c().drafts(await this.caller(req, 'case-staff'), id); } catch (e) { rethrow(e); }
  }

  @Post('v1/workspace/cases/:id/drafts/:draftId\\:review')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept or reject a draft, with a verdict on each field (Cedar AG3); recorded in the case\'s history, and the values read from the document are deleted' })
  async reviewDraft(@Req() req: IdentifiedRequest, @Param('id') id: string, @Param('draftId') draftId: string, @Body() body: unknown): Promise<unknown> {
    try { return await this.c().reviewDraft(await this.caller(req, 'case-staff'), id, draftId, body); } catch (e) { rethrow(e); }
  }
}

/** The routes of an AI agent, with its own token only (P10-WAI, ADR-026, Cedar AG2): the drafts it was asked for, their one document, its proposal. */
@ApiTags('agents')
@ApiBearerAuth()
@UseGuards(AgentGuard)
@Controller('v1/agent/drafts')
export class AgentDraftsController extends CasesBase {
  @Get()
  @ApiOperation({ summary: 'The drafts officers asked this agent for and are waiting for (at most 20). No personal data' })
  async list(@Req() req: AgentRequest): Promise<unknown> {
    try { return { drafts: await this.c().agentDrafts(req.agent!) }; } catch (e) { rethrow(e); }
  }

  @Get(':draftId/document')
  @ApiOperation({ summary: 'The document of an open request; the reading is recorded in the case\'s history with the officer it is for' })
  async file(@Req() req: AgentRequest, @Param('draftId') draftId: string, @Res() res: Response): Promise<void> {
    let doc;
    try { doc = await this.c().agentDocument(req.agent!, draftId); } catch (e) { rethrow(e); }
    res.status(200).set({ 'Content-Type': doc.mediaType, 'Content-Length': String(doc.content.length), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment', 'X-Document-Code': doc.documentCode }).end(doc.content);
  }

  @Post(':draftId/proposal')
  @HttpCode(204)
  @ApiOperation({ summary: 'The agent\'s proposal, in a closed form: the kind of document and values copied from it. An officer reviews it' })
  async propose(@Req() req: AgentRequest, @Param('draftId') draftId: string, @Body() body: unknown): Promise<void> {
    try { await this.c().agentPropose(req.agent!, draftId, body); } catch (e) { rethrow(e); }
  }

  @Post(':draftId/failure')
  @HttpCode(204)
  @ApiOperation({ summary: 'The agent could not read the document: a code, no text' })
  async fail(@Req() req: AgentRequest, @Param('draftId') draftId: string, @Body() body: unknown): Promise<void> {
    try { await this.c().agentFail(req.agent!, draftId, body); } catch (e) { rethrow(e); }
  }
}

/** The tenant administrator chooses which case types the institution accepts (configuration, P6-AC1) and its offices. */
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
    try { await this.c().setOffering(await this.caller(req, 'tenant-admin'), caseType, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Put('v1/workspace/offices/:unitId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Declare an organisation unit as an office and the jurisdictions it serves, or close it (tenant administrator, P6-F3)' })
  @ApiBody({ type: OfficeDto })
  async setOffice(@Req() req: IdentifiedRequest, @Param('unitId') unitId: string, @Body() body: OfficeDto): Promise<void> {
    try { await this.c().setOffice(await this.caller(req, 'tenant-admin'), unitId, body ?? {}); } catch (e) { rethrow(e); }
  }
}
