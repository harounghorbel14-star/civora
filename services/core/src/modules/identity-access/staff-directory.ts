import type { IamRepository, StaffContext } from './iam.repository';

export type UnitRole = 'member' | 'supervisor';

/**
 * How other modules learn a staff member's place in their institution (public API; ADR-001): the organisation units
 * they work in and with which role, and whether a colleague works in a unit. Read from iam under the caller's own
 * tenant (row-level security), never across tenants. Used by the case engine's office rules (Phase 6, P6-SEC2).
 */
export interface StaffDirectory {
  /**
   * The units the caller works in, with their role. A role in a branch also holds in the teams under it, as for
   * iam.unit_role; 'supervisor' outranks 'member'.
   */
  memberships(staff: StaffContext): Promise<{ unitId: string; role: UnitRole }[]>;
  /** The role of `personId` in `unitId` of the caller's tenant (directly or through the unit's branch), or null. */
  roleIn(staff: StaffContext, personId: string, unitId: string): Promise<UnitRole | null>;
  /** Whether `unitId` is an organisation unit of the caller's tenant. */
  unitExists(staff: StaffContext, unitId: string): Promise<boolean>;
}

export class IamStaffDirectory implements StaffDirectory {
  constructor(private readonly repo: Pick<IamRepository, 'myMemberships' | 'unitRoleOf' | 'listUnits'>) {}

  async memberships(staff: StaffContext): Promise<{ unitId: string; role: UnitRole }[]> {
    const direct = await this.repo.myMemberships(staff);
    if (direct.length === 0) return [];
    const units = await this.repo.listUnits(staff);
    const roles = new Map<string, UnitRole>();
    const grant = (unitId: string, role: UnitRole) => { if (roles.get(unitId) !== 'supervisor') roles.set(unitId, role); };
    for (const m of direct) {
      const role: UnitRole = m.role === 'supervisor' ? 'supervisor' : 'member';
      grant(m.unitId, role);
      for (const u of units) if (u.parentId === m.unitId) grant(u.id, role);
    }
    return [...roles].map(([unitId, role]) => ({ unitId, role })).sort((a, b) => a.unitId.localeCompare(b.unitId));
  }

  async roleIn(staff: StaffContext, personId: string, unitId: string): Promise<UnitRole | null> {
    const r = await this.repo.unitRoleOf(staff, personId, unitId);
    return r === 'supervisor' || r === 'member' ? r : null;
  }

  async unitExists(staff: StaffContext, unitId: string): Promise<boolean> {
    return (await this.repo.listUnits(staff)).some((u) => u.id === unitId);
  }
}
