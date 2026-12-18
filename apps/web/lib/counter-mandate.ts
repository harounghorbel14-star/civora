/**
 * Phase 9 week 3 (J3): scopes an agent may be given at a counter. The same list the app offers when a citizen gives a
 * mandate themselves; identity and mandates are never delegated. The core checks them again (mandate-rules.ts).
 */
export const COUNTER_SCOPES = ['cases:read', 'cases:submit', 'documents:read', 'appointments:manage', 'payments:read', 'benefits:read', 'benefits:submit'] as const;

export function counterScopesOf(values: unknown[]): string[] {
  return values.filter((v): v is string => typeof v === 'string' && (COUNTER_SCOPES as readonly string[]).includes(v));
}
