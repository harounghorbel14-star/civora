import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Holder, MemoryCredentialStore, MemoryKeyStore } from '@civora/holder';
import type { Client } from 'pg';
import { RECEIPT_CREDENTIAL } from '../payments/public-api';
import { display, hsmInstalled, mappedFetch, PUBLIC, startWalletCell, type WalletCell } from './testkit.test.helper';

/**
 * Phase 8 week 4 (P8-F2; docs/phase-8/01 §2.5), end to end: a payment receipt as a credential in the citizen's wallet.
 * The receipt comes from a SIMULATED provider's payment (P8-DEC1), written by the payments schema's own functions; the
 * wallet gets its claims through the payments module's public API, as the payer, and the issuer key is in SoftHSM.
 * Only the payer gets the credential; the offer must name a receipt for the receipt type and only for it. The credential
 * is a prototype (Q8-4). Needs TEST_DATABASE_URL and SoftHSM. Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const required = process.env.CIVORA_HSM_TESTS === 'required';
const skip = !adminUrl ? 'TEST_DATABASE_URL not set' : !hsmInstalled && !required ? 'SoftHSM 2 and OpenSC are not installed (CI requires them)' : false;
const PAYMENTS_ISSUER = `${PUBLIC}/issuers/demo-payments`;
const REGISTRY_ISSUER = `${PUBLIC}/issuers/demo-civil-registry`;
const CONFIG = 'payment-receipt-1';
const FEE = 'SYNTHETIC-FEE';
const TENANT = randomUUID();
const OFFICE = randomUUID();

describe('payment receipt as a wallet credential, end to end (Phase 8 week 4, P8-F2)', { skip }, () => {
  let cell: WalletCell;
  before(async () => {
    assert.ok(hsmInstalled, 'softhsm2 and opensc must be installed when CIVORA_HSM_TESTS=required');
    // Payments on, with the simulated provider (as in payments.e2e.test.ts); the wallet cell starts the application.
    Object.assign(process.env, {
      SLA_SWEEP_SECONDS: 'off', PAYMENTS_MODE: 'simulated', PAYMENTS_SIM_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
      PAYMENTS_RETURN_URL: 'https://app.civora.example.invalid/payments', PAYMENTS_SIM_PAGE_URL: 'http://127.0.0.1:9/sim-psp',
    });
    cell = await startWalletCell(adminUrl!, async (admin, ceremony) => {
      const registry = (await admin.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
        ['demo-civil-registry', REGISTRY_ISSUER, display('Demo civil registry'), 'demo-civil-registry-1', ceremony('01', 'demo-civil-registry-1'), 'civora-wallet', '01'])).rows[0].id;
      await admin.query('select wallet.register_credential_type($1,$2,$3,$4,$5,$6,$7,$8)',
        [registry, 'urn:civora:tn:synthetic:residence-certificate:1', display('Residence certificate (demo)'), ['given_name', 'family_name'], ['given_name'], 365, null, [30, 7]]);
      const payments = (await admin.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
        ['demo-payments', PAYMENTS_ISSUER, display('Fee payments (demo)'), 'demo-payments-1', ceremony('03', 'demo-payments-1'), 'civora-wallet', '03'])).rows[0].id;
      const type = (await admin.query('select wallet.register_credential_type($1,$2,$3,$4,$5,$6,$7,$8) as id',
        [payments, RECEIPT_CREDENTIAL.vct, display('Payment receipt (prototype)'), RECEIPT_CREDENTIAL.claims, RECEIPT_CREDENTIAL.selectivelyDisclosable,
          RECEIPT_CREDENTIAL.validityDays, null, []])).rows[0].id;
      await admin.query("select wallet.set_claim_source($1, 'payment-receipt')", [type]);
    });
  });
  after(async () => { await cell?.close(); });

  const http = async (method: string, path: string, token?: string, json?: unknown) => {
    const res = await fetch(cell.base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body };
  };
  const personOf = async (token: string): Promise<string> => (await http('GET', '/v1/me', token)).body.id as string;

  /** A fee the simulated provider charged, written as the API and the provider's webhook write it; its receipt's id. */
  const paidReceipt = async (admin: Client, payer: string): Promise<{ receiptId: string; reference: string }> => {
    const caseId = randomUUID();
    const as = async (person: string, sql: string, params: unknown[]) => {
      await admin.query('begin');
      try {
        await admin.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', '', true)", [person]);
        const r = await admin.query(sql, params);
        await admin.query('commit');
        return r;
      } catch (e) { await admin.query('rollback'); throw e; }
    };
    const digest = createHash('sha256').update(`${caseId}\n${FEE}`).digest('hex');
    const intent = (await as(payer, 'select id from payments.create_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [caseId, TENANT, OFFICE, 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', FEE, 2500, 'TND', 'simulated-card', 'simulated', randomUUID(), digest, 1800])).rows[0].id as string;
    const ref = `pay_${randomUUID().replace(/-/g, '')}`;
    await as(payer, 'select version from payments.set_redirect($1, $2, $3)', [intent, ref, `https://sim-psp.example.invalid/pay/${ref}`]);
    const applied = (await as('', 'select outcome from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)',
      ['simulated-card', `evt_${randomUUID().replace(/-/g, '')}`, 'payment.succeeded', intent, ref, 2500, 'TND', new Date()])).rows[0].outcome;
    assert.equal(applied, 'applied');
    const r = (await admin.query("select id, intent_reference from payments.receipt where intent_id = $1 and kind = 'payment'", [intent])).rows[0];
    return { receiptId: r.id, reference: r.intent_reference };
  };

  it('the issuer\'s metadata offers the receipt type, with its claims; only the payer gets the credential, holding the receipt\'s claims', async () => {
    const meta = await http('GET', '/.well-known/openid-credential-issuer/issuers/demo-payments');
    assert.equal(meta.status, 200);
    const config = meta.body.credential_configurations_supported[CONFIG];
    assert.equal(config.vct, RECEIPT_CREDENTIAL.vct);
    assert.deepEqual(config.credential_metadata.claims.map((c: { path: string[] }) => c.path[0]), [...RECEIPT_CREDENTIAL.claims]);

    const payerToken = await cell.sign(`citizen-${randomUUID()}`);
    const payer = await personOf(payerToken);
    const { receiptId, reference } = await paidReceipt(cell.admin, payer);
    const offer = await http('POST', '/v1/issuers/demo-payments/credential-offers', payerToken, { credential_configuration_id: CONFIG, subject_ref: receiptId.toUpperCase() });
    assert.equal(offer.status, 201, JSON.stringify(offer.body));
    assert.doesNotMatch(offer.body.offer_uri, new RegExp(receiptId, 'i'), 'the offer (QR code) does not carry the receipt');
    const holder = new Holder({ fetch: mappedFetch(cell.base), keys: new MemoryKeyStore(), store: new MemoryCredentialStore() });
    const held = await holder.accept(offer.body.offer_uri, offer.body.tx_code);
    const claims = await holder.claims(held.id);
    assert.equal(claims.receipt_id, receiptId);
    assert.equal(claims.receipt_kind, 'payment');
    assert.equal(typeof claims.receipt_number, 'number');
    assert.equal(claims.amount, 2500);
    assert.equal(claims.currency, 'TND');
    assert.equal(claims.currency_minor_units, 3);
    assert.equal(claims.fee_code, FEE);
    assert.equal(claims.case_type, 'CT-TN-CIV-BIRTH-EXTRACT');
    assert.equal(claims.payment_reference, reference);
    assert.equal(claims.second_charge, false);
    assert.equal(claims.simulated, true);
    assert.equal(claims.prototype, true, 'a prototype receipt (Q8-4)');
    assert.ok(!('refund_reference' in claims) && !('refers_to_receipt' in claims), 'a payment\'s receipt has no refund claims');
    // The issuer keeps which receipt the credential was made from, and no claim value.
    const issued = (await cell.admin.query('select subject_person_id, subject_ref from wallet.issued_credential where subject_ref = $1', [receiptId])).rows;
    assert.deepEqual(issued, [{ subject_person_id: payer, subject_ref: receiptId }]);
    // The holder can show the amount without the case type or the references (selective disclosure).
    const shown = await holder.present(held.id, ['amount', 'currency'], { aud: 'https://verifier.example.invalid', nonce: randomUUID() });
    const disclosed = shown.split('~').slice(1, -1).map((d) => JSON.parse(Buffer.from(d, 'base64url').toString('utf8'))[1]);
    assert.deepEqual(disclosed.sort(), ['amount', 'currency']);
  });

  it('refusals: no receipt named, a malformed one, another person\'s or an unknown receipt, and a receipt named for another type', async () => {
    const payerToken = await cell.sign(`citizen-${randomUUID()}`);
    const { receiptId } = await paidReceipt(cell.admin, await personOf(payerToken));
    const offer = (token: string, body: Record<string, unknown>, issuer = 'demo-payments') =>
      http('POST', `/v1/issuers/${issuer}/credential-offers`, token, body);

    let r = await offer(payerToken, { credential_configuration_id: CONFIG });
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_request']);
    r = await offer(payerToken, { credential_configuration_id: CONFIG, subject_ref: 'not-a-receipt' });
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_request']);
    r = await offer(payerToken, { credential_configuration_id: CONFIG, subject_ref: 7 });
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_request']);
    r = await offer(payerToken, { credential_configuration_id: CONFIG, subject_ref: randomUUID() });
    assert.deepEqual([r.status, r.body.error], [404, 'not_found']);
    // Another citizen cannot have the payer's receipt, and is not told it exists (same answer as an unknown one).
    const otherToken = await cell.sign(`citizen-${randomUUID()}`);
    await personOf(otherToken);
    r = await offer(otherToken, { credential_configuration_id: CONFIG, subject_ref: receiptId });
    assert.deepEqual([r.status, r.body.error], [404, 'not_found']);
    // A member of staff of the institution is not the payer either.
    const staffToken = await cell.sign(`staff-${randomUUID()}`, { tenantId: TENANT });
    await personOf(staffToken);
    r = await offer(staffToken, { credential_configuration_id: CONFIG, subject_ref: receiptId });
    assert.deepEqual([r.status, r.body.error], [404, 'not_found']);
    // A demo credential names no receipt.
    r = await offer(payerToken, { credential_configuration_id: 'residence-certificate-1', subject_ref: receiptId }, 'demo-civil-registry');
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_request']);
    // The database refuses the same mismatches whatever the core sends (22023).
    const type = (await cell.admin.query('select id from wallet.credential_type where vct = $1', [RECEIPT_CREDENTIAL.vct])).rows[0].id;
    await assert.rejects(cell.admin.query('select * from wallet.create_offer($1, $2, $3, $4, 600, null)', [type, randomUUID(), randomBytes(32), randomBytes(32)]),
      (e: { code?: string }) => e.code === '22023');
    // And a type's claim source cannot change once it was offered.
    await assert.rejects(cell.admin.query("select wallet.set_claim_source($1, 'demo')", [type]), (e: { code?: string }) => e.code === '55000');
  });
});
