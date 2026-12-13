/** Public interface of the payments module. Other modules may import ONLY from this file. */
export { PAYMENT_OUTBOX, RECEIPT_CLAIMS } from './tokens';
export { RECEIPT_CREDENTIAL, type ReceiptClaims } from './receipt-claims';
