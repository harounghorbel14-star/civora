import type { PolicyEngine } from '@civora/policies';
import type { IamRepository } from './iam.repository';
import { effectiveStatus } from './mandate-rules';

/**
 * How another module acts for a principal under a mandate (public API; Phase 9, P9-F3). The module asks with the agent's
 * person id, the mandate and the action (e.g. `benefits:read`); the answer is the principal's person id, or null when the
 * mandate does not allow it. The decision is made by the Cedar policies (ADR-006, P3-T4), checked again in the database,
 * and every allowed use is recorded in the mandate's log, which the principal and the agent both see (P3-AC3).
 */
export interface MandateAuthority {
  actFor(agentId: string, mandateId: string, action: string): Promise<string | null>;
}

export class IamMandateAuthority implements MandateAuthority {
  constructor(private readonly repo: IamRepository, private readonly policies: PolicyEngine) {}

  async actFor(agentId: string, mandateId: string, action: string): Promise<string | null> {
    const m = await this.repo.getMandate(agentId, mandateId);
    if (!m || m.agent_id !== agentId) return null;
    const now = new Date();
    const facts = {
      id: m.id, principal: m.principal_id, agent: m.agent_id, scopes: m.scopes,
      active: effectiveStatus(m.status, m.expires_at, now) === 'active' && m.valid_from.getTime() <= now.getTime(),
    };
    if (!this.policies.mandateDecision({ actor: agentId, action, owner: m.principal_id, mandate: facts }).allowed) return null;
    const principal = await this.repo.recordMandateUse(agentId, mandateId, action);
    return principal === m.principal_id ? principal : null;
  }
}
