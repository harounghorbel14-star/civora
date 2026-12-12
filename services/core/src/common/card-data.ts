/**
 * P8-SEC1: CIVORA never stores card data (the PCI scope stays with the provider). This guard refuses any text that holds
 * something shaped like a card number: a run of 13 to 19 digits, possibly in groups separated by single spaces or
 * hyphens, that passes the Luhn check and stands on its own (no letter or digit right before or after it).
 *
 * UUIDs are removed before the scan: their digit groups could otherwise form a Luhn-valid run by chance and a valid
 * webhook would be refused.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const RUN = /(?<![0-9A-Za-z])\d(?:[ -]?\d){12,18}(?![0-9A-Za-z])/g;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function containsCardNumber(text: string): boolean {
  for (const m of text.replace(UUID, ' ').matchAll(RUN)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
  }
  return false;
}
