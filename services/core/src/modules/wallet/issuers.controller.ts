import { Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { PolicyEngine } from '@civora/policies';
import type { Response } from 'express';
import { IdentityGuard, type IdentifiedRequest, POLICY_ENGINE } from '../identity-access/public-api';
import { educationActors, issuerProfileView, type IssuerProfileRow } from './education';
import { WALLET_REPOSITORY } from './tokens';
import type { WalletRepository } from './wallet.repository';

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * P9-A2, P9-SEC2 (2): what anyone may read about the cell's education issuers (published, no personal data): who each
 * is, that it is SIMULATED, that no accreditation can be shown yet (Q9-2), its key with the key ceremony's facts, its
 * credential types and the PROPOSED issuance rules. `{id}` is the issuer's slug, as in week 6's batch path.
 */
@ApiTags('wallet')
@Controller('v1/issuers')
export class IssuersController {
  constructor(@Inject(WALLET_REPOSITORY) private readonly repo: WalletRepository | null) {}

  private r(): WalletRepository {
    if (!this.repo) throw new ServiceUnavailableException('The wallet is not available in this cell');
    return this.repo;
  }

  private static publish(res: Response, body: unknown): void {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).json(body);
  }

  @Get()
  @ApiOperation({ operationId: 'listEducationIssuers', summary: 'The cell\'s education issuers (SIMULATED only): keys, ceremony facts, credential types, PROPOSED issuance rules' })
  async list(@Res() res: Response): Promise<void> {
    IssuersController.publish(res, { issuers: (await this.r().educationIssuers()).map(issuerProfileView) });
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getEducationIssuer', summary: 'One education issuer by its slug' })
  async get(@Param('id') id: string, @Res() res: Response): Promise<void> {
    if (!SLUG.test(id)) throw new NotFoundException();
    const [p] = await this.r().educationIssuers({ slug: id });
    if (!p) throw new NotFoundException('no such education issuer');
    IssuersController.publish(res, issuerProfileView(p));
  }
}

/**
 * P9-SEC2 (1): the education issuer of the caller's institution, and what the caller may do for it, decided by the
 * Cedar rules ED1 to ED4 and FED1, FED2 (PROPOSED, Q9-3): prepare batches (diploma-officer), approve a batch another
 * member of staff prepared and revoke a diploma (diploma-approver). Week 6's issuer portal starts here.
 */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/workspace/issuer')
export class WorkspaceIssuerController {
  constructor(@Inject(WALLET_REPOSITORY) private readonly repo: WalletRepository | null, @Inject(POLICY_ENGINE) private readonly policies: PolicyEngine) {}

  @Get()
  @UseGuards(IdentityGuard)
  @ApiOperation({ operationId: 'getMyEducationIssuer', summary: 'The education issuer of your institution, and what you may do for it (staff with diploma-officer or diploma-approver)' })
  async mine(@Req() req: IdentifiedRequest): Promise<unknown> {
    if (!this.repo) throw new ServiceUnavailableException('The wallet is not available in this cell');
    const id = req.identity!;
    if (id.realm !== 'staff' || !id.tenantId) throw new ForbiddenException('staff of an institution only');
    const [p] = await this.repo.educationIssuers({ tenantId: id.tenantId });
    if (!p) throw new NotFoundException('your institution is not an education issuer');
    const may = WorkspaceIssuerController.decide(this.policies, p, id.personId, id.tenantId, id.roles);
    if (!may.view) throw new ForbiddenException('the diploma-officer or diploma-approver role is required');
    return { issuer: issuerProfileView(p), you: { roles: educationActors(id.roles), may } };
  }

  /** The decisions for this member of staff; `approve` is for a batch someone else prepared (never one's own, FED1). */
  static decide(policies: PolicyEngine, p: IssuerProfileRow, personId: string, tenantId: string, roles: string[]): Record<'prepare' | 'view' | 'approve' | 'revoke', boolean> {
    const staff = { id: personId, tenant: tenantId, actors: educationActors(roles) };
    const issuer = { id: p.issuerId, tenant: p.tenantId };
    return {
      prepare: policies.educationDecision({ action: 'diploma:prepare', staff, issuer }).allowed,
      view: policies.educationDecision({ action: 'diploma:view', staff, issuer }).allowed,
      approve: policies.educationDecision({ action: 'diploma:approve', staff, issuer, batch: { id: 'any', tenant: p.tenantId, preparedBy: `not-${personId}` } }).allowed,
      revoke: policies.educationDecision({ action: 'diploma:revoke', staff, issuer, diploma: { id: 'any', tenant: p.tenantId } }).allowed,
    };
  }
}
