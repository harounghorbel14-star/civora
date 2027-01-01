import { type CanActivate, type ExecutionContext, HttpException, HttpStatus, Inject, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { TOKEN_VERIFIER } from './tokens';
import { TokenError, type TokenVerifier, type VerifiedToken } from './token-verifier';

/** An AI agent of one institution (Phase 10 work package 12, ADR-026): `agent:<name>@<tenant>`. Never a person. */
export interface AgentIdentity { id: string; name: string; tenantId: string }
export type AgentRequest = Request & { agent?: AgentIdentity };

const ROLE = /^ai-agent-([a-z][a-z0-9-]{1,39})$/;

/** Whether a token is an agent's, whatever else it carries: such a token is refused everywhere but on the agents' routes. */
export const isAgentToken = (t: Pick<VerifiedToken, 'roles'>): boolean => t.roles.some((r) => r.startsWith('ai-agent-'));

/**
 * The agent a verified staff-realm token names, or null. Exactly one `ai-agent-<name>` role and no other (the realm's
 * own default role aside): an account that is both an agent and an officer is neither.
 */
export function agentOf(t: VerifiedToken): AgentIdentity | null {
  const roles = t.roles.filter((r) => !r.startsWith('default-roles-'));
  const name = roles.length === 1 ? ROLE.exec(roles[0]!)?.[1] : undefined;
  return t.realm === 'staff' && t.tenantId && name ? { id: `agent:${name}@${t.tenantId}`, name, tenantId: t.tenantId } : null;
}

/**
 * The agents' routes: an agent's own access token (client credentials, 5 minutes) and nobody else's. No person is
 * created for it. Tokens are never logged.
 */
@Injectable()
export class AgentGuard implements CanActivate {
  constructor(@Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AgentRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    if (!this.verifier.enabled) throw new ServiceUnavailableException('Authentication is not configured in this cell');
    // Verified whatever was sent: a missing or malformed header is an empty token, which the verifier refuses.
    const raw = /^Bearer ([A-Za-z0-9._~+/=-]{20,8192})$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    let token: VerifiedToken | null = null;
    try {
      token = await this.verifier.verify(raw);
    } catch (e) {
      if (!(e instanceof TokenError)) throw new HttpException('Token verification unavailable', HttpStatus.SERVICE_UNAVAILABLE);
    }
    // A key-bound token needs a proof this guard does not check: refused rather than taken as a bearer token.
    const agent = token && !token.jkt ? agentOf(token) : null;
    if (!agent) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="civora", error="invalid_token"');
      throw new UnauthorizedException('An agent access token is required');
    }
    req.agent = agent;
    return true;
  }
}
