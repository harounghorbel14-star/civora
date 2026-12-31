import { randomBytes } from 'node:crypto';
import type { JWK } from 'jose';

/**
 * Server-side sessions of the backend-for-frontend. The browser holds only an opaque, random session id in an
 * HttpOnly cookie; tokens never leave the server. A new id is issued at every sign-in (no session fixation).
 * This store keeps sessions in the process memory: one replica only. A shared store (the cell's Valkey) is required
 * before running more than one replica (pilot gate, doc phase-3/08).
 */
export interface Tokens {
  accessToken: string;
  refreshToken: string;
  idToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

/** The session's DPoP key (RFC 9449): its access tokens are bound to it; it never leaves this server. */
export interface DpopKey {
  privateJwk: JWK;
  publicJwk: JWK;
}

export interface ActingContext {
  mandateId: string;
  scopes: string[];
  expiresAt: string;
}

export interface Session {
  id: string;
  subject: string;
  tokens: Tokens;
  dpop: DpopKey;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
  /** "Acting on behalf of" (P3-F6), chosen by the agent; checked again by the core on every use. */
  acting?: ActingContext;
  /** An identity-link attempt waiting for the eID's answer. */
  eidAttempt?: { id: string; lang: string };
  /** Shown once on the next page, then removed (e.g. a mandate's one-time code: never in a URL). */
  flash?: { mandateId: string; mandateCode: string };
  /**
   * Phase 9 (J3): a mandate an agent just set up at a counter. The one-time code is printed for the principal from
   * the next page, then removed; never in a URL or a log.
   */
  counterMandate?: { mandateId: string; code: string; scopes: string[]; expiresAt: string; sms: boolean; email: boolean };
  /** Phase 9 week 4: the last minor's mandate recorded at the counter, for the next page only. */
  minorMandate?: { mandateId: string; basis: string; scopes: string[]; endsOn: string; sms: boolean; email: boolean; others: number };
  /** Phase 9 week 4: the last revocation at the counter, for the next page only. */
  counterRevocation?: { revoked: string[]; sms: boolean; email: boolean };
  /**
   * Phase 9 week 6: a diploma file the page or the core refused (the rows and fixed problems the core listed, or the
   * columns that do not fit), shown once on the sending page (`at`, epoch ms). Never in a URL.
   */
  diplomaUpload?: { at: number; notice: string; rows?: { row: number; problems: string[] }[]; total?: number; duplicates?: string[]; unknown?: string[]; missing?: string[] };
  /** Phase 9 week 6: the collection codes of the last approval (or replacement), downloaded once as a CSV file, then removed. */
  diplomaCodes?: { batchId: string; at: number; codes: { diploma: string; row: number; diplomaNumber: string; code: string }[] };
  /**
   * Phase 9 week 7 (docs/phase-9/10): what the graduate asked for on a diploma's page, shown there once and never in a
   * URL: a new verification link (its token is shown once, PV-29), the offline QR code's presentation (PV-32), or the
   * offer of a copy bound to their wallet's key (its QR and six-digit code).
   */
  diplomaShare?: { diploma: string; token: string; claims: string[]; expiresAt: string };
  diplomaQr?: { diploma: string; presentation: string; claims: string[] };
  diplomaOffer?: { diploma: string; offerUri: string; txCode: string; expiresAt: string };
  /** A change of e-mail address or phone number waiting for the code sent to the new one (doc phase-3/16). */
  contactChange?: { id: string; channel: 'email' | 'phone'; target: string; expiresAt: string };
  /** A credential offer (P4-F1): its QR and six-digit code are shown once on the wallet page, never in a URL. */
  walletOffer?: { offerUri: string; txCode: string; expiresAt: string };
  /** Verifier mode (P4-D3): this staff member's open requests (for their QR codes) and the last outcome, shown once. */
  verifierRequests?: Record<string, { authorizationRequest: string; expiresAt: string }>;
  verifierOutcome?: { id: string; body: unknown };
  /** Editors (P5-D2): a draft the core refused, kept to fill the form again once (never in a URL). */
  editorDraft?: { target: string; text: string };
  /**
   * A citizen's request form the core or the page refused (P6-D2): the answers and the fields to fix, shown with the
   * refusal's notice for 30 minutes (`at`, epoch ms); replaced by the next refusal, dropped when a request is filed.
   */
  requestDraft?: { caseType: string; values: Record<string, string>; invalid: string[]; at: number };
  /** Phase 8: the payment this citizen last started and the language they started it in, for the page they come back to. */
  paymentReturn?: { intentId: string; lang: string };
  /**
   * Phase 7, citizen app: tokens of the health client (audience civora-health only, P7-C8), bound to their own DPoP key;
   * got from the same Keycloak session, for the same person (subject checked). Never sent to the core.
   */
  health?: { tokens: Tokens; dpop: DpopKey };
  /**
   * Phase 10 work package 8b, the Workspace: tokens of the Guide console's client (audience civora-guide only), bound to
   * their own DPoP key; got from the same Keycloak session, for the same person (subject checked). Never sent to the
   * core, and the core's tokens are never sent to guide-ai.
   */
  guide?: { tokens: Tokens; dpop: DpopKey };
  /** Phase 7, citizen app: a consent just given; its patient code is shown once (never in a URL). */
  healthGranted?: { id: string; patientCode: string; practitionerName: string };
  /** Phase 7, citizen app (finding PR-1): a health link through the national eID waiting for the eID's answer. */
  healthEidAttempt?: { id: string; lang: string };
  /**
   * Phase 7, clinic app (finding PR-2): the patient the clinician looked up before an emergency access, shown for
   * confirmation (name and year of birth only); one check opens one access, within 10 minutes.
   */
  clinicIdentityCheck?: ClinicIdentityCheck;
  /**
   * Phase 7, clinic app: the scoped token the bridge issued for one patient (15 minutes, or 30 for an emergency),
   * bound to this session's DPoP key; used for the record view and dropped when it ends or the clinician closes it.
   */
  clinicAccess?: ClinicAccess;
}

export interface ClinicIdentityCheck {
  id: string;
  name: string;
  birthYear: number | null;
  expiresAt: number;
}

export interface ClinicAccess {
  token: string;
  patient: string;
  resourceTypes: string[];
  purpose: 'TREAT' | 'ETREAT';
  expiresAt: number;
  /** An emergency access: its id and the end of its review period. */
  emergency?: { id: string; reviewDueAt: string };
}

/** Recovery R4 in this browser (doc phase-3/16): the e-mailed link's attempt and token, kept server-side (never in a page). */
export interface RecoveryLink {
  attemptId: string;
  token: string;
  lang: string;
  phoneEnding?: string;
}

export interface PendingLogin {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  createdAt: number;
  /**
   * A sign-in of the health client (Phase 7): whether it was silent (prompt=none) or a re-authentication, and the
   * session it was started from (the return from Keycloak is cross-site: the SameSite=Strict session cookie is not
   * sent with it, so the session is found from here; the callback checks the ID token names the same person).
   */
  health?: { silent: boolean; reauth: boolean; sessionId: string };
  /** A sign-in of the Guide console's client (Phase 10 work package 8b): silent or not, and the session it was started from. */
  guide?: { silent: boolean; sessionId: string };
}

export const newId = (): string => randomBytes(32).toString('base64url');
const PENDING_MS = 10 * 60_000;
const LINK_MS = 30 * 60_000;
/** Pending sign-ins kept at most (a flood of /auth/login cannot exhaust memory; the oldest go first). */
const MAX_PENDING = 10_000;

export class MemorySessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, PendingLogin>();
  private readonly recoveries = new Map<string, { attemptId: string; lang: string; createdAt: number }>();
  private readonly recoveryLinks = new Map<string, RecoveryLink & { createdAt: number }>();

  constructor(private readonly opts: { idleMs: number; maxMs: number; now?: () => number; maxPending?: number }) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  create(subject: string, tokens: Tokens, dpop: DpopKey): Session {
    const t = this.now();
    // Oldest first (insertion order): drop the sessions past their absolute limit at the head of the map.
    for (const [k, v] of this.sessions) {
      if (t > v.absoluteExpiresAt || t > v.tokens.refreshExpiresAt) this.sessions.delete(k);
      else break;
    }
    const s: Session = { id: newId(), subject, tokens, dpop, createdAt: t, lastSeenAt: t, absoluteExpiresAt: t + this.opts.maxMs };
    this.sessions.set(s.id, s);
    return s;
  }

  /** The session, if it exists and is neither idle too long nor past its absolute limit; touches it. */
  get(id: string | undefined): Session | null {
    if (!id) return null;
    const s = this.sessions.get(id);
    if (!s) return null;
    const t = this.now();
    if (t - s.lastSeenAt > this.opts.idleMs || t > s.absoluteExpiresAt || t > s.tokens.refreshExpiresAt) {
      this.sessions.delete(id);
      return null;
    }
    s.lastSeenAt = t;
    return s;
  }

  update(id: string, patch: Partial<Omit<Session, 'id' | 'createdAt' | 'absoluteExpiresAt'>>): void {
    const s = this.sessions.get(id);
    if (s) Object.assign(s, patch);
  }

  destroy(id: string | undefined): Session | null {
    if (!id) return null;
    const s = this.sessions.get(id) ?? null;
    this.sessions.delete(id);
    return s;
  }

  putPending(p: Omit<PendingLogin, 'createdAt'>): string {
    const t = this.now();
    const cap = this.opts.maxPending ?? MAX_PENDING;
    // Oldest first: drop expired entries and, under a flood, the oldest beyond the cap. Stops at the first entry kept,
    // so the cost does not grow with the number of pending sign-ins.
    for (const [k, v] of this.pending) {
      if (t - v.createdAt > PENDING_MS || this.pending.size >= cap) this.pending.delete(k);
      else break;
    }
    const id = newId();
    this.pending.set(id, { ...p, createdAt: t });
    return id;
  }

  /** Single use: the pending login is removed whether or not it is still valid. */
  takePending(id: string | undefined): PendingLogin | null {
    if (!id) return null;
    const p = this.pending.get(id) ?? null;
    this.pending.delete(id);
    return p && this.now() - p.createdAt <= PENDING_MS ? p : null;
  }

  /** A recovery attempt waiting for the eID's answer (no session: the person cannot sign in). Bounded and single use like pending sign-ins. */
  putRecovery(r: { attemptId: string; lang: string }): string {
    const t = this.now();
    const cap = this.opts.maxPending ?? MAX_PENDING;
    for (const [k, v] of this.recoveries) {
      if (t - v.createdAt > PENDING_MS || this.recoveries.size >= cap) this.recoveries.delete(k);
      else break;
    }
    const id = newId();
    this.recoveries.set(id, { ...r, createdAt: t });
    return id;
  }

  takeRecovery(id: string | undefined): { attemptId: string; lang: string } | null {
    if (!id) return null;
    const r = this.recoveries.get(id) ?? null;
    this.recoveries.delete(id);
    return r && this.now() - r.createdAt <= PENDING_MS ? { attemptId: r.attemptId, lang: r.lang } : null;
  }

  /** Recovery R4: the link's attempt, used for the SMS code and the completion; 30 minutes (the link's life), bounded. */
  putRecoveryLink(r: RecoveryLink): string {
    const t = this.now();
    const cap = this.opts.maxPending ?? MAX_PENDING;
    for (const [k, v] of this.recoveryLinks) {
      if (t - v.createdAt > LINK_MS || this.recoveryLinks.size >= cap) this.recoveryLinks.delete(k);
      else break;
    }
    const id = newId();
    this.recoveryLinks.set(id, { ...r, createdAt: t });
    return id;
  }

  getRecoveryLink(id: string | undefined): RecoveryLink | null {
    if (!id) return null;
    const r = this.recoveryLinks.get(id);
    if (!r) return null;
    if (this.now() - r.createdAt > LINK_MS) {
      this.recoveryLinks.delete(id);
      return null;
    }
    return { attemptId: r.attemptId, token: r.token, lang: r.lang, ...(r.phoneEnding ? { phoneEnding: r.phoneEnding } : {}) };
  }

  updateRecoveryLink(id: string, patch: Pick<RecoveryLink, 'phoneEnding'>): void {
    const r = this.recoveryLinks.get(id);
    if (r) Object.assign(r, patch);
  }

  dropRecoveryLink(id: string | undefined): void {
    if (id) this.recoveryLinks.delete(id);
  }

  get size(): number {
    return this.sessions.size;
  }

  get pendingSize(): number {
    return this.pending.size;
  }
}

/** One store per server process, shared by route handlers, server components and server actions (separate bundles). */
export function sessionStore(idleSeconds: number, maxSeconds: number): MemorySessionStore {
  const g = globalThis as unknown as { __civoraSessions?: MemorySessionStore };
  g.__civoraSessions ??= new MemorySessionStore({ idleMs: idleSeconds * 1000, maxMs: maxSeconds * 1000 });
  return g.__civoraSessions;
}
