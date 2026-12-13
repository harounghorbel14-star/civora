/**
 * Phase 8 week 4 (P8-F2; docs/phase-8/01 §2.5): the claims of a payment receipt as a wallet credential.
 * The wallet module asks for them through this port (public API), as the receipt's payer: it never reads the payments
 * schema. A receipt credential is a PROTOTYPE (Q8-4): the receipt's legal form is not settled, and it is made from a
 * SIMULATED provider's payments only (P8-DEC1). Synthetic data only.
 */
export interface ReceiptClaims {
  /**
   * The claims of the receipt `receiptId` for the person `personId`, or null when there is no such receipt or the
   * person is not its payer (a member of staff never gets a receipt credential).
   */
  claimsFor(personId: string, receiptId: string): Promise<Record<string, unknown> | null>;
}

/** The credential type of a receipt, as provisioning registers it in the wallet (wallet.register_credential_type). */
export const RECEIPT_CREDENTIAL = {
  vct: 'urn:civora:tn:synthetic:payment-receipt:1',
  claims: [
    'receipt_id', 'receipt_number', 'receipt_kind', 'amount', 'currency', 'currency_minor_units', 'fee_code', 'case_type',
    'payment_reference', 'refund_reference', 'refers_to_receipt', 'second_charge', 'money_moved_at', 'receipt_issued_at',
    'simulated', 'prototype',
  ],
  /** The holder may show these one by one; the receipt's id, number and kind and the simulated and prototype flags are always shown. */
  selectivelyDisclosable: [
    'amount', 'currency', 'currency_minor_units', 'fee_code', 'case_type', 'payment_reference', 'refund_reference', 'refers_to_receipt',
    'second_charge', 'money_moved_at', 'receipt_issued_at',
  ],
  /** A receipt does not lapse; the credential's own expiry is long, and no reminder is sent before it. */
  validityDays: 3650,
} as const;
