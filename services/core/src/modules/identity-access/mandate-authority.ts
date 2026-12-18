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
  /**
   * Whether the mandate allows the agent `action` now, without acting: nothing is recorded in the mandate's log. For a
   * decision about the agent that the agent did not ask for (Phase 9 week 2: whether the agent who followed a principal's
   * claim is still told of its changes; PROPOSED, PV-9). Never use it to let the agent act: that is actFor.
   */
  covers(agentId: string, mandateId: string, action: string): Promise<boolean>;
}

export class IamMandateAuthority implements MandateAuthority {
  constructor(private readonly repo: IamRepository, private readonly policies: PolicyEngine) {}

  async actFor(agentId: string, mandateId: string, action: string): Promise<string | null> {
    const m = await this.allowed(agentId, mandateId, action);
    if (!m) return null;
    const principal = await this.repo.recordMandateUse(agentId, mandateId, action);
    return principal === m.principal_id ? principal : null;
  }

  async covers(agentId: string, mandateId: string, action: string): Promise<boolean> {
    return (await this.allowed(agentId, mandateId, action)) !== null;
  }

  private async allowed(agentId: string, mandateId: string, action: string): Promise<{ principal_id: string } | null> {
    const m = await this.repo.getMandate(agentId, mandateId);
    if (!m || m.agent_id !== agentId) return null;
    const now = new Date();
    const facts = {
      id: m.id, principal: m.principal_id, agent: m.agent_id, scopes: m.scopes,
      active: effectiveStatus(m.status, m.expires_at, now) === 'active' && m.valid_from.getTime() <= now.getTime(),
    };
    return this.policies.mandateDecision({ actor: agentId, action, owner: m.principal_id, mandate: facts }).allowed ? m : null;
  }
}
