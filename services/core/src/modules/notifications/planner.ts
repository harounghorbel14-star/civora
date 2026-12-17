import type { OutboxEvent } from '../../common/outbox';

export type Channel = 'in-app' | 'email' | 'sms';

/** A message as notifications.record_messages takes it (migration 1766275200000). */
export interface PlannedMessage {
  tenant_id: string | null;
  person_id: string | null;
  office_id: string | null;
  source: string;
  source_event_id: number;
  event_type: string;
  subject_kind: 'case' | 'appointment' | 'payment' | 'claim';
  subject_id: string;
  template_key: string;
  params: Record<string, unknown>;
  channel: Channel;
  state: 'sent' | 'pending' | 'skipped';
  occurred_at: string;
  last_error: string | null;
}

/**
 * Which changes a citizen hears about, and how (P6-F8). Every one goes to the in-app inbox (what a phone app would
 * push) and by e-mail; those that need the citizen to act, or that the office made for them, also by SMS.
 * - A case's public status: received, being examined, information needed (SMS), decided (SMS). Internal steps that
 *   keep the public status (assignment, a second review) send nothing.
 * - A document of the case not accepted.
 * - An appointment booked, moved or cancelled; by SMS too when the office moved or cancelled it. A remote appointment
 *   (P7-F4) has its own wording.
 * - A case past its deadline: to the office's supervisors, in the Workspace only.
 * - A payment received or declined (Phase 8 week 3): to the payer, in the inbox and by e-mail (they are paying at that
 *   moment: no SMS). A duplicate charge is told with its refund (week 4).
 * - A claim at a social fund (Phase 9 week 2, P9-F2): its status as the fund reports it changed, or the fund asks for
 *   something else. To the holder; by SMS too when the fund asks for something, has paid or has rejected the claim. To
 *   the agent who followed it for them, while their mandate covers benefits:read (PROPOSED, PV-9), in the inbox and by
 *   e-mail only, with wording of its own. The first status (when the claim is followed) is not told: the person sees it.
 */
const CASE_STATUS: Record<string, { key: string; sms: boolean }> = {
  received: { key: 'case.received', sms: false },
  'in-analysis': { key: 'case.in-analysis', sms: false },
  'information-requested': { key: 'case.information-requested', sms: true },
  decided: { key: 'case.decided', sms: true },
};

const CLAIM_STATUS: Record<string, { sms: boolean }> = {
  'under-review': { sms: false },
  'action-needed': { sms: true },
  approved: { sms: false },
  paid: { sms: true },
  rejected: { sms: true },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);

export interface PlanOptions {
  /** Which channels this cell can send on. A message on a missing channel is recorded as skipped, so the gap shows. */
  email: boolean;
  sms: boolean;
  /** The cell's time zone, for the dates in the case messages. */
  timeZone: string;
}

export function plan(e: OutboxEvent, o: PlanOptions): PlannedMessage[] {
  const p = e.payload;
  const base = {
    source: e.source, source_event_id: e.id, event_type: e.type, occurred_at: e.occurredAt.toISOString(),
    tenant_id: uuid(p.tenantId), subject_id: e.aggregateId, last_error: null,
  };
  const toPerson = (personId: string | null, kind: PlannedMessage['subject_kind'], key: string, params: Record<string, unknown>, sms: boolean): PlannedMessage[] => {
    if (!personId) return [];
    const m = { ...base, person_id: personId, office_id: null, subject_kind: kind, template_key: key, params };
    const out: PlannedMessage[] = [{ ...m, channel: 'in-app', state: 'sent' }];
    out.push(o.email ? { ...m, channel: 'email', state: 'pending' } : { ...m, channel: 'email', state: 'skipped', last_error: 'no e-mail channel in this cell' });
    if (sms) out.push(o.sms ? { ...m, channel: 'sms', state: 'pending' } : { ...m, channel: 'sms', state: 'skipped', last_error: 'no SMS channel in this cell' });
    return out;
  };

  if (e.source === 'cases') {
    const params = { reference: str(p.reference), at: e.occurredAt.toISOString(), timeZone: o.timeZone };
    const applicant = uuid(p.applicantId);
    if (e.type === 'case.opened' || e.type === 'case.transitioned') {
      const status = str(p.publicStatus);
      if (!status || status === p.previousPublicStatus) return [];
      const s = CASE_STATUS[status];
      return s ? toPerson(applicant, 'case', s.key, params, s.sms) : [];
    }
    if (e.type === 'case.document-refused') return toPerson(applicant, 'case', 'case.document-refused', params, false);
    if (e.type === 'case.sla-escalated') {
      const office = uuid(p.officeId);
      if (!office || !base.tenant_id) return [];
      // A deadline is local midnight at the end of its last day (doc phase-6/04 §2): the message names that last day.
      const due = str(p.dueAt) ? Date.parse(str(p.dueAt)!) : Number.NaN;
      const lastDay = Number.isNaN(due) ? null : new Date(due - 1).toISOString();
      return [{ ...base, person_id: null, office_id: office, subject_kind: 'case', template_key: 'case.overdue', channel: 'in-app', state: 'sent',
        params: { reference: str(p.reference), at: lastDay, timeZone: o.timeZone } }];
    }
    return [];
  }

  if (e.source === 'appointments') {
    const kind = e.type.replace(/^appointment\./, '');
    if (!['booked', 'rescheduled', 'cancelled'].includes(kind)) return [];
    const params = { reference: str(p.reference), office: p.office ?? null, at: str(p.startsAt), timeZone: str(p.timeZone) ?? o.timeZone };
    // P7-F4: a remote appointment's messages say so and do not send the applicant to the office.
    const remote = p.mode === 'remote' ? '-remote' : '';
    return toPerson(uuid(p.personId), 'appointment', `appointment.${kind}${remote}`, params, kind !== 'booked' && p.actorKind === 'staff');
  }

  if (e.source === 'payments') {
    // Week 4: a refund that reached the provider is told to the payer, with the refund's amount (not the payment's).
    if (e.type !== 'payment.succeeded' && e.type !== 'payment.failed' && e.type !== 'payment.refund-succeeded') return [];
    const raw = e.type === 'payment.refund-succeeded' ? p.refundAmount : p.amount;
    const amount = typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
    const params = { reference: str(p.reference), amount, currency: str(p.currency), at: str(p.at) ?? e.occurredAt.toISOString(), timeZone: o.timeZone };
    return toPerson(uuid(p.payerId), 'payment', e.type, params, false);
  }

  if (e.source === 'integrations') {
    if (e.type !== 'claim.status-changed') return [];
    const status = str(p.status);
    const s = status ? CLAIM_STATUS[status] : undefined;
    // A change of the action asked for keeps the status action-needed: it is told again.
    if (!s || (status === p.previousStatus && status !== 'action-needed')) return [];
    const amount = typeof p.amount === 'number' && Number.isSafeInteger(p.amount) ? p.amount : null;
    const params = { reference: str(p.reference), amount, currency: str(p.currency), at: str(p.statusAt) ?? e.occurredAt.toISOString(), timeZone: o.timeZone };
    if (p.role === 'agent') return toPerson(uuid(p.recipientId), 'claim', `claim.agent-${status}`, params, false);
    if (p.role !== 'holder') return [];
    return toPerson(uuid(p.recipientId), 'claim', `claim.${status}`, params, s.sms);
  }
  return [];
}
