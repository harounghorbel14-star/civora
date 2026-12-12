import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { containsCardNumber, luhnValid } from './card-data';

/** P8-SEC1: the guard that keeps anything shaped like a card number out of CIVORA. The numbers are public test numbers. */
test('card numbers are found, written plain, in groups with spaces or hyphens, inside JSON', () => {
  for (const s of ['4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '{"note":"5555555555554444"}', 'pan=378282246310005;', '6011 0009 9013 9424'])
    assert.ok(containsCardNumber(s), s);
});

test('nothing else is: short or Luhn-invalid runs, digits glued to letters, amounts, dates, references and UUIDs', () => {
  assert.equal(luhnValid('4111111111111112'), false);
  for (const s of ['4111111111111112', '2500', '2026-12-12T10:00:00.000Z', 'pay_A1b2C3d4E5f6G7h8', 'x4111111111111111', '4111111111111111x', '41111111111111110000'])
    assert.ok(!containsCardNumber(s), s);
  // UUIDs are removed before the scan: 20 000 random ones never trip the guard.
  for (let i = 0; i < 20_000; i++) { const u = randomUUID(); assert.ok(!containsCardNumber(`{"order":"${u}"}`), u); }
});
