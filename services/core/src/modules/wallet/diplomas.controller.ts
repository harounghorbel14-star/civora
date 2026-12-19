import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, Param, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional, ApiResponse, ApiTags } from '@nestjs/swagger';
import { STATUS_CODES } from 'node:http';
import type { Request, Response } from 'express';
import { IdentityGuard, type IdentifiedRequest, RequireStepUp } from '../identity-access/public-api';
import type { DiplomaVerification } from './diploma-verify';
import { DiplomaError, type DiplomaIssuance, type Staff } from './diplomas';
import { DIPLOMA_VERIFY, DIPLOMAS } from './tokens';

/**
 * Phase 9 week 6 (P9-API2, P9-F4; docs/phase-9/09): a SIMULATED university's diplomas, in batches. Each route checks who
 * may act (Cedar ED1 to ED4, FED1, FED2, PROPOSED pending Q9-3) and the wallet schema checks again. Every decision of the
 * university's approvers needs a recent sign-in (step-up, P3-A4). Synthetic data only.
 */
class DiplomaRowDto {
  @ApiProperty() given_name!: string;
  @ApiProperty() family_name!: string;
  @ApiProperty({ format: 'date' }) birth_date!: string;
  @ApiProperty({ enum: ['licence', 'master', 'ingenieur', 'doctorat'] }) degree_level!: string;
  @ApiProperty() degree_title!: string;
  @ApiProperty() field_of_study!: string;
  @ApiProperty({ format: 'date' }) award_date!: string;
  @ApiProperty({ pattern: '^[A-Z0-9][A-Z0-9/-]{3,39}$' }) diploma_number!: string;
  @ApiPropertyOptional({ enum: ['passable', 'assez-bien', 'bien', 'tres-bien'] }) honours?: string;
}

class BatchDto {
  @ApiProperty({ type: [DiplomaRowDto], minItems: 1, maxItems: 2000, description: 'One row per diploma (PROPOSED claims, PV-23; at most 2,000 rows, PV-22)' }) rows!: DiplomaRowDto[];
}

class RejectDto {
  @ApiProperty({ enum: ['errors-in-rows', 'not-ours', 'sent-twice', 'other'] }) reason!: string;
}

class StatusDto {
  @ApiProperty({ enum: ['under-review', 'review-cleared', 'issued-in-error', 'data-changed', 'fraud'], description: 'suspend: under-review; reinstate: review-cleared; revoke: issued-in-error, data-changed or fraud' })
  reason!: string;
}

class CollectDto {
  @ApiProperty({ example: 'K7Q2M-9XH4T-B3N8P-W5R1D', description: 'The collection code the university gave the graduate (20 letters and digits; spaces and hyphens ignored)' }) code!: string;
}

class ShareDto {
  @ApiProperty({ type: [String], maxItems: 9, example: ['degree_level', 'degree_title', 'field_of_study', 'award_date'], description: 'The claims the link shows (the graduate chooses; PV-29)' }) claims!: string[];
  @ApiPropertyOptional({ enum: [1, 7, 30, 90], default: 30, description: 'How many days the link works (PROPOSED, PV-29)' }) days?: number;
}

class PresentDto {
  @ApiProperty({ type: [String], maxItems: 9, description: 'The claims the QR code shows (PV-32)' }) claims!: string[];
}

const CODES = { description: 'The collection codes, once: one per diploma signed now (give each to its graduate; only their digest is kept)' };

/** Errors of this service as RFC 9457 problem details; the extra members are fixed text and the issuer's own row numbers. */
function problem(res: Response, req: Request, e: DiplomaError): void {
  res.status(e.status).type('application/problem+json').json({
    type: `https://docs.civora.invalid/problems/${e.status}`, title: STATUS_CODES[e.status], status: e.status, code: e.code, detail: e.message,
    instance: req.originalUrl?.split('?')[0], ...(e.details ?? {}),
  });
}

async function answer(res: Response, req: Request, status: number, work: () => Promise<unknown>): Promise<void> {
  try {
    const body = await work();
    if (body === undefined) res.status(status).end();
    else res.status(status).json(body);
  } catch (e) {
    if (e instanceof DiplomaError) return problem(res, req, e);
    throw e;
  }
}

function service(d: DiplomaIssuance | null): DiplomaIssuance {
  if (!d) throw new ServiceUnavailableException('The wallet is not available in this cell');
  return d;
}

function staffOf(req: IdentifiedRequest): Staff {
  const id = req.identity!;
  if (id.realm !== 'staff' || !id.tenantId) throw new ForbiddenException('staff of an institution only');
  return { personId: id.personId, tenantId: id.tenantId, roles: id.roles };
}

/** The university's system or portal sends a batch (ED1). Its body may reach 1 MiB (src/common/large-json-body.ts). */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/issuers')
export class DiplomaBatchController {
  constructor(@Inject(DIPLOMAS) private readonly diplomas: DiplomaIssuance | null) {}

  @Post(':id/credentials\\:batch')
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'sendDiplomaBatch', summary: 'Send a batch of diplomas (diploma-officer of the issuer\'s institution): checked, kept for a second person\'s approval, not signed' })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: '16 to 64 letters, digits, - or _: the same key with the same rows is the same batch (200); with other rows, 409' })
  @ApiBody({ type: BatchDto })
  @ApiResponse({ status: 201, description: 'Batch kept, waiting for approval' })
  @ApiResponse({ status: 200, description: 'The same batch, already sent with this key' })
  @ApiResponse({ status: 409, description: 'This key was used for other rows' })
  @ApiResponse({ status: 422, description: 'Rows with problems, too many rows, or diploma numbers sent twice or already issued: nothing kept' })
  async send(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Headers('idempotency-key') key: string | undefined, @Body() body: BatchDto): Promise<void> {
    const staff = staffOf(req);
    const d = service(this.diplomas);
    try {
      const r = await d.prepare(id, staff, key, body);
      res.status(r.created ? 201 : 200).json(r.batch);
    } catch (e) {
      if (e instanceof DiplomaError) return problem(res, req, e);
      throw e;
    }
  }
}

/** The university's portal: its batches, decisions on them, and its diplomas' status. */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/workspace/issuer')
export class DiplomaPortalController {
  constructor(@Inject(DIPLOMAS) private readonly diplomas: DiplomaIssuance | null) {}

  @Get('batches')
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'listDiplomaBatches', summary: 'Your institution\'s diploma batches, newest first (diploma-officer or diploma-approver)' })
  async list(@Req() req: IdentifiedRequest, @Res() res: Response, @Query('limit') limit?: string): Promise<void> {
    const n = Math.min(Math.max(Number.parseInt(limit ?? '50', 10) || 50, 1), 200);
    await answer(res, req, 200, () => service(this.diplomas).batches(staffOf(req), n));
  }

  @Get('batches/:id')
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'getDiplomaBatch', summary: 'One batch with its diplomas: claims as sent, status, collected or not (your institution\'s staff)' })
  async get(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).batch(staffOf(req), id));
  }

  @Post('batches/:id\\:approve')
  @RequireStepUp()
  @ApiOperation({ operationId: 'approveDiplomaBatch', summary: 'Approve a batch another member of staff sent (diploma-approver; never your own, PV-21): every diploma is signed; the collection codes are returned once' })
  @ApiResponse({ status: 200, ...CODES })
  async approve(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).approve(staffOf(req), id));
  }

  @Post('batches/:id\\:reject')
  @RequireStepUp()
  @ApiOperation({ operationId: 'rejectDiplomaBatch', summary: 'Reject a batch another member of staff sent (diploma-approver): its rows are deleted' })
  @ApiBody({ type: RejectDto })
  async reject(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: RejectDto): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).reject(staffOf(req), id, body?.reason));
  }

  @Post('batches/:id\\:new-collection-codes')
  @RequireStepUp()
  @ApiOperation({ operationId: 'replaceDiplomaBatchCodes', summary: 'New collection codes for the batch\'s diplomas not yet collected (the codes were lost); decided as approval is' })
  @ApiResponse({ status: 200, ...CODES })
  async newCodes(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).newBatchCodes(staffOf(req), id));
  }

  @Post('diplomas/:id\\:new-collection-code')
  @RequireStepUp()
  @ApiOperation({ operationId: 'replaceDiplomaCode', summary: 'A new collection code for one diploma not yet collected; decided as approval of its batch is' })
  async newCode(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).newCode(staffOf(req), id));
  }

  @Post('diplomas/:id\\:suspend')
  @RequireStepUp()
  @ApiOperation({ operationId: 'suspendDiploma', summary: 'Suspend a diploma for a review (diploma-approver; reason under-review)' })
  @ApiBody({ type: StatusDto })
  async suspend(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: StatusDto): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).setStatus(staffOf(req), id, 'suspend', body?.reason));
  }

  @Post('diplomas/:id\\:reinstate')
  @RequireStepUp()
  @ApiOperation({ operationId: 'reinstateDiploma', summary: 'Reinstate a suspended diploma (diploma-approver; reason review-cleared)' })
  @ApiBody({ type: StatusDto })
  async reinstate(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: StatusDto): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).setStatus(staffOf(req), id, 'reinstate', body?.reason));
  }

  @Post('diplomas/:id\\:revoke')
  @RequireStepUp()
  @ApiOperation({ operationId: 'revokeDiploma', summary: 'Revoke a diploma (diploma-approver; issued-in-error, data-changed or fraud); final' })
  @ApiBody({ type: StatusDto })
  async revoke(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: StatusDto): Promise<void> {
    await answer(res, req, 200, () => service(this.diplomas).setStatus(staffOf(req), id, 'revoke', body?.reason));
  }
}

/** The graduate's side: collect a diploma with its code, and list one's diplomas. */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/wallet')
export class HeldDiplomasController {
  constructor(@Inject(DIPLOMAS) private readonly diplomas: DiplomaIssuance | null) {}

  private citizen(req: IdentifiedRequest): string {
    if (req.identity!.realm !== 'citizens') throw new ForbiddenException('for citizens');
    return req.identity!.personId;
  }

  @Post('diplomas\\:collect')
  @HttpCode(200)
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'collectDiploma', summary: 'Collect a diploma with the code your university gave you (10 wrong codes a day at most, PV-27)' })
  @ApiBody({ type: CollectDto })
  async collect(@Req() req: IdentifiedRequest, @Res() res: Response, @Body() body: CollectDto): Promise<void> {
    const person = this.citizen(req);
    await answer(res, req, 200, () => service(this.diplomas).collect(person, body?.code));
  }

  @Get('diplomas')
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'listMyDiplomas', summary: 'Your diplomas: issuer (SIMULATED), claims, status, and the signed credential you present' })
  async list(@Req() req: IdentifiedRequest, @Res() res: Response): Promise<void> {
    const person = this.citizen(req);
    await answer(res, req, 200, async () => ({ diplomas: await service(this.diplomas).held(person) }));
  }
}

function verifier(d: DiplomaVerification | null): DiplomaVerification {
  if (!d) throw new ServiceUnavailableException('The wallet is not available in this cell');
  return d;
}

/**
 * Phase 9 week 7 (P9-API3, P9-F5; docs/phase-9/10): the graduate shares a diploma: links that show chosen claims (PV-29),
 * the log of checks (PV-30), the diploma with chosen claims for an offline QR code (PV-32), and a copy bound to a
 * wallet's key. A citizen's own diplomas only.
 */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/wallet')
@UseGuards(IdentityGuard)
export class DiplomaSharingController {
  constructor(@Inject(DIPLOMA_VERIFY) private readonly verify: DiplomaVerification | null) {}

  private citizen(req: IdentifiedRequest): string {
    if (req.identity!.realm !== 'citizens') throw new ForbiddenException('for citizens');
    return req.identity!.personId;
  }

  @Post('diplomas/:id\\:share')
  @ApiOperation({ operationId: 'shareDiploma', summary: 'Make a verification link for one of your valid diplomas, with the claims it shows; the link is returned once (PV-29)' })
  @ApiBody({ type: ShareDto })
  async share(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: ShareDto): Promise<void> {
    const person = this.citizen(req);
    res.setHeader('Cache-Control', 'no-store');
    await answer(res, req, 201, () => verifier(this.verify).share(person, id, body ?? {}));
  }

  @Get('diplomas/:id/links')
  @ApiOperation({ operationId: 'listDiplomaLinks', summary: 'The verification links of one of your diplomas (never the links themselves: only you saw them, once)' })
  async links(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    const person = this.citizen(req);
    await answer(res, req, 200, async () => ({ links: await verifier(this.verify).links(person, id) }));
  }

  @Post('diploma-links/:id\\:stop')
  @HttpCode(204)
  @ApiOperation({ operationId: 'stopDiplomaLink', summary: 'Switch off one of your verification links now' })
  @ApiResponse({ status: 204, description: 'Switched off' })
  async stop(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    const person = this.citizen(req);
    await answer(res, req, 204, async () => { await verifier(this.verify).stop(person, id); });
  }

  @Get('diplomas/:id/checks')
  @ApiOperation({ operationId: 'listDiplomaChecks', summary: 'Who checked one of your diplomas and when: link checks (time and result only) and wallet presentations (the registered verifier), PV-30' })
  async checks(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    const person = this.citizen(req);
    await answer(res, req, 200, async () => ({ checks: await verifier(this.verify).checks(person, id) }));
  }

  @Post('diplomas/:id\\:present')
  @HttpCode(200)
  @ApiOperation({ operationId: 'presentDiploma', summary: 'One of your valid diplomas with only the claims you choose, for the QR code an employer checks offline (PV-32)' })
  @ApiBody({ type: PresentDto })
  async present(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string, @Body() body: PresentDto): Promise<void> {
    const person = this.citizen(req);
    res.setHeader('Cache-Control', 'no-store');
    await answer(res, req, 200, () => verifier(this.verify).present(person, id, body ?? {}));
  }

  @Post('diplomas/:id\\:offer')
  @ApiOperation({ operationId: 'offerDiplomaCopy', summary: 'An offer (OpenID4VCI) of a copy of one of your valid diplomas bound to your wallet\'s key; same claims, status and expiry' })
  async offer(@Req() req: IdentifiedRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    const person = this.citizen(req);
    res.setHeader('Cache-Control', 'no-store');
    await answer(res, req, 201, () => verifier(this.verify).offerCopy(person, id));
  }
}

/**
 * Phase 9 week 7 (P9-API3, P9-D4): public. A verification link's check (anyone holding the link), and the trust list an
 * employer's page keeps to check diplomas offline (PV-31). Both answer public or chosen facts only.
 */
@ApiTags('wallet')
@Controller('v1')
export class DiplomaCheckController {
  constructor(@Inject(DIPLOMA_VERIFY) private readonly verify: DiplomaVerification | null) {}

  @Get('verify/:credentialId')
  @ApiOperation({ operationId: 'verifyDiplomaLink', summary: 'Check a diploma by its verification link: result now, the issuer (SIMULATED) and the claims its holder chose; one 404 for unknown, switched-off and expired links' })
  async check(@Req() req: Request, @Res() res: Response, @Param('credentialId') token: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    await answer(res, req, 200, () => verifier(this.verify).verifyLink(token));
  }

  @Get('trust-list')
  @ApiOperation({ operationId: 'getTrustList', summary: 'The issuers an employer\'s page trusts offline: keys, types and signed status lists (all SIMULATED; PV-31)' })
  async trustList(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await answer(res, req, 200, () => verifier(this.verify).trustList());
  }
}
