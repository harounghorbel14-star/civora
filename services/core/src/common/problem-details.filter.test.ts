import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ConflictException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { ProblemDetailsFilter } from './problem-details.filter';

/** RFC 9457 problems (ADR-015): fixed fields, no exception message, and a problem code only when the code set one. */
function render(e: unknown): { status: number; body: Record<string, unknown> } {
  const out = { status: 0, body: {} as Record<string, unknown> };
  const res = { status(s: number) { out.status = s; return res; }, type() { return res; }, json(b: Record<string, unknown>) { out.body = b; return res; } };
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ headers: {}, originalUrl: '/v1/x?secret=1' }) }) };
  new ProblemDetailsFilter().catch(e, host as never);
  return out;
}

test('a problem never carries the exception message; a fixed code passes, anything else is dropped', () => {
  const plain = render(new NotFoundException('case 1234 of Synthetic Person not found'));
  assert.deepEqual(Object.keys(plain.body).sort(), ['instance', 'requestId', 'status', 'title', 'type']);
  assert.equal(plain.body.instance, '/v1/x');
  assert.ok(!JSON.stringify(plain.body).includes('Synthetic'));
  const coded = render(new HttpException({ message: 'this fee is already paid', code: 'fee-already-paid' }, HttpStatus.CONFLICT));
  assert.equal(coded.status, 409);
  assert.equal(coded.body.code, 'fee-already-paid');
  assert.ok(!JSON.stringify(coded.body).includes('already paid'));
  for (const bad of ['Fee', 'fee already paid', 'x'.repeat(5) + '-<script>', 'a-b-c-d-e-f-g-h', 42]) {
    assert.equal(render(new ConflictException({ code: bad })).body.code, undefined, String(bad));
  }
  // Never on a server error.
  assert.equal(render(new HttpException({ code: 'internal-detail' }, 500)).body.code, undefined);
  assert.equal(render(new Error('boom')).status, 500);
});

test('text PostgreSQL cannot hold (a zero byte) is the sender\'s error; any other database error stays ours', () => {
  for (const code of ['22021', '22P05']) assert.equal(render(Object.assign(new Error('invalid byte sequence'), { code })).status, 400, code);
  for (const code of ['23505', '22003', '55P03', 'ECONNREFUSED']) assert.equal(render(Object.assign(new Error('x'), { code })).status, 500, code);
});
