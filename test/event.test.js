import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import {
  SOURCES,
  KINDS,
  StitchError,
  sanitize,
  validate,
  makeEvent,
  stripText,
} from '../src/event.js';

test('SOURCES and KINDS match the spec', () => {
  assert.deepEqual(SOURCES, ['human', 'agent', 'mcp', 'a2a', 'ticket', 'sensor', 'warden', 'system']);
  assert.deepEqual(KINDS, ['message', 'signal', 'anomaly', 'ticket', 'proposal', 'decision', 'action']);
});

test('makeEvent builds a valid event', () => {
  const e = makeEvent({ room: 'lab', source: 'human', kind: 'message', actor: 'nina', body: 'hello' });
  const check = validate(e);
  assert.ok(check.ok, check.errors.join('; '));
  assert.equal(e.source, 'human');
  assert.equal(e.kind, 'message');
  assert.equal(e.body, 'hello');
});

test('makeEvent rejects unknown source and kind', () => {
  assert.throws(() => makeEvent({ room: 'lab', source: 'alien', kind: 'message' }), StitchError);
  assert.throws(() => makeEvent({ room: 'lab', source: 'human', kind: 'burp' }), StitchError);
  assert.throws(() => makeEvent({ source: 'human', kind: 'message' }), StitchError);
});

test('sanitize strips HTML and control characters', () => {
  const e = sanitize({
    room: 'lab',
    ts: 1,
    source: 'human',
    kind: 'message',
    actor: '<b>bob</b>\u0007',
    body: 'hi <script>alert(1)</script>there\u0000\u001B',
    data: {},
  });
  assert.equal(e.actor, 'bob');
  assert.equal(e.body, 'hi alert(1)there');
  assert.equal(stripText('<img src=x onerror=y>ok'), 'ok');
});

test('sanitize caps body, actor and data', () => {
  const big = 'x'.repeat(10_000);
  const e = sanitize({
    room: 'lab',
    ts: 1,
    source: 'sensor',
    kind: 'signal',
    actor: big,
    body: big,
    data: { blob: 'y'.repeat(5000) },
  });
  assert.equal(e.body.length, 500);
  assert.equal(e.actor.length, 60);
  assert.deepEqual(e.data, { truncated: true });
});

test('sanitize keeps data under the cap untouched', () => {
  const e = sanitize({ room: 'lab', ts: 1, source: 'sensor', kind: 'signal', actor: 'd', body: 'b', data: { a: 1 } });
  assert.deepEqual(e.data, { a: 1 });
});

test('validate flags bad source, kind, and long body', () => {
  assert.equal(validate({ room: 'r', ts: 1, source: 'nope', kind: 'message', actor: 'a', body: 'b' }).ok, false);
  assert.equal(validate({ room: 'r', ts: 1, source: 'human', kind: 'nope', actor: 'a', body: 'b' }).ok, false);
  assert.equal(
    validate({ room: 'r', ts: 1, source: 'human', kind: 'message', actor: 'a', body: 'x'.repeat(501) }).ok,
    false
  );
  assert.equal(
    validate({ room: 'r', ts: 1, source: 'human', kind: 'message', actor: 'a', body: 'b', data: { x: 'y'.repeat(5000) } })
      .ok,
    false
  );
  assert.equal(validate('nonsense').ok, false);
});

test('StitchError carries a status', () => {
  const err = new StitchError('bad', 400);
  assert.ok(err instanceof Error);
  assert.equal(err.status, 400);
});

// Property: sanitize(makeEvent(x)) always validates (Req 1.3-1.4).
test('property: sanitize(makeEvent(...)) always validates for arbitrary strings', () => {
  const bodyArb = fc.string({ maxLength: 2000 });
  const actorArb = fc.string({ maxLength: 500 });
  const dataArb = fc.oneof(fc.constant(undefined), fc.jsonValue());
  const idx = (n) => n % SOURCES.length;
  const kindIdx = (n) => n % KINDS.length;
  fc.assert(
    fc.property(
      fc.record({ room: fc.nat(999999).map((n) => 'room' + n),
                  s: fc.nat(SOURCES.length - 1),
                  k: fc.nat(KINDS.length - 1),
                  actor: actorArb,
                  body: bodyArb,
                  data: dataArb }),
      ({ room, s, k, actor, body, data }) => {
        const e = makeEvent({
          room, source: SOURCES[idx(s)], kind: KINDS[kindIdx(k)], actor, body, data,
        });
        const check = validate(sanitize(e));
        assert.ok(check.ok, check.errors.join('; '));
        assert.ok(e.body.length <= 500);
        assert.ok(e.actor.length <= 60);
        assert.ok(JSON.stringify(e.data).length <= 4096);
      }
    )
  );
});
