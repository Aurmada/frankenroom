import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import { parse } from '../src/stitches/senml.js';
import { validate } from '../src/event.js';
import { StitchError } from '../src/event.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOM = 'lab-01';

function fixture(name) {
  return JSON.parse(readFileSync(join(__dir, '..', 'fixtures', name), 'utf8'));
}

// ---- Unit tests (fixture) ----

test('senml: parses freezer fixture into 4 signal events', () => {
  const events = parse(fixture('senml-freezer.json'), { room: ROOM });
  assert.equal(events.length, 4);
  for (const e of events) {
    const check = validate(e);
    assert.ok(check.ok, check.errors.join('; '));
    assert.equal(e.source, 'sensor');
    assert.equal(e.kind, 'signal');
    assert.equal(e.room, ROOM);
  }
});

test('senml: base name (bn) is prepended to record name', () => {
  const events = parse(fixture('senml-freezer.json'), { room: ROOM });
  assert.ok(events[0].data.name.startsWith('urn:dev:freezer-07:'));
  assert.ok(events[0].data.name.includes('freezer.temp'));
});

test('senml: base unit (bu) used as fallback when record has no u', () => {
  const events = parse(fixture('senml-freezer.json'), { room: ROOM });
  // first record has no per-record 'u', so it falls back to bn base unit "Cel"
  assert.equal(events[0].data.unit, 'Cel');
});

test('senml: per-record unit overrides base unit', () => {
  const events = parse(fixture('senml-freezer.json'), { room: ROOM });
  // door.open record has u:"1"
  assert.equal(events[1].data.unit, '1');
});

test('senml: timestamp resolved with base time (bt)', () => {
  const events = parse(fixture('senml-freezer.json'), { room: ROOM });
  // bt=1700000000, no per-record t, so t=0 → ts = 1700000000*1000
  assert.equal(events[0].ts, 1700000000 * 1000);
});

test('senml: record without value is skipped', () => {
  const pack = [{ bn: 'dev:', bt: 1, n: 'x' }]; // no v/vs/vb/vd
  const events = parse(pack, { room: ROOM });
  assert.equal(events.length, 0);
});

test('senml: base-only record (no value, no n) is skipped, does not produce event', () => {
  const pack = [{ bn: 'dev:', bt: 1, bu: 'Cel' }, { n: 'temp', v: -80 }];
  const events = parse(pack, { room: ROOM });
  assert.equal(events.length, 1);
  assert.equal(events[0].data.name, 'dev:temp');
  assert.equal(events[0].data.unit, 'Cel');
});

test('senml: base-field resolution is order-independent when bn is shared across records', () => {
  const pack = [
    { bn: 'dev:', bt: 1_000, n: 'a', v: 1 },
    { n: 'b', v: 2 }, // should still use bn:"dev:" from first record
  ];
  const events = parse(pack, { room: ROOM });
  assert.equal(events.length, 2);
  assert.equal(events[1].data.name, 'dev:b');
});

test('senml: rejects non-array', () => {
  assert.throws(() => parse({ not: 'array' }, { room: ROOM }), StitchError);
  assert.throws(() => parse('string', { room: ROOM }), StitchError);
  assert.throws(() => parse(null, { room: ROOM }), StitchError);
});

test('senml: rejects empty array', () => {
  assert.throws(() => parse([], { room: ROOM }), StitchError);
});

test('senml: rejects pack > 100 records', () => {
  const big = Array.from({ length: 101 }, (_, i) => ({ bn: 'dev:', bt: 1, n: `s${i}`, v: i }));
  assert.throws(() => parse(big, { room: ROOM }), StitchError);
});

test('senml: rejects missing room', () => {
  assert.throws(() => parse([{ bn: 'dev:', bt: 1, n: 'x', v: 1 }], {}), StitchError);
  assert.throws(() => parse([{ bn: 'dev:', bt: 1, n: 'x', v: 1 }], { room: '' }), StitchError);
});

test('senml: boolean value (vb) accepted', () => {
  const events = parse([{ bn: 'dev:', bt: 1, n: 'door', vb: true }], { room: ROOM });
  assert.equal(events.length, 1);
  assert.equal(events[0].data.value, true);
});

test('senml: string value (vs) accepted', () => {
  const events = parse([{ bn: 'dev:', bt: 1, n: 'mode', vs: 'run' }], { room: ROOM });
  assert.equal(events.length, 1);
  assert.equal(events[0].data.value, 'run');
});

// ---- Property tests ----

test('property: senml.parse never throws non-StitchError on arbitrary JSON', () => {
  fc.assert(
    fc.property(fc.jsonValue(), (payload) => {
      try {
        parse(payload, { room: ROOM });
      } catch (err) {
        assert.ok(
          err instanceof StitchError,
          `Expected StitchError but got ${err?.constructor?.name}: ${err?.message}`
        );
      }
    }),
    { numRuns: 500 }
  );
});

test('property: senml.parse output always validates against RoomEvent schema', () => {
  const recordArb = fc.record({
    n: fc.string({ minLength: 1, maxLength: 20 }),
    v: fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e6, max: 1e6 }),
    t: fc.oneof(fc.constant(undefined), fc.double({ noNaN: true, noDefaultInfinity: true })),
    u: fc.oneof(fc.constant(undefined), fc.string({ maxLength: 10 })),
  });
  const packArb = fc.array(recordArb, { minLength: 1, maxLength: 10 }).map((recs) => [
    { bn: 'dev:', bt: 1_700_000_000, bu: 'Cel' },
    ...recs,
  ]);
  fc.assert(
    fc.property(packArb, (pack) => {
      const events = parse(pack, { room: ROOM });
      for (const e of events) {
        const check = validate(e);
        assert.ok(check.ok, `invalid event: ${check.errors.join('; ')}`);
      }
    }),
    { numRuns: 300 }
  );
});

test('property: base-field resolution is order-independent', () => {
  // Same data delivered with or without explicit per-record 'u' should produce same unit.
  fc.assert(
    fc.property(
      fc.double({ noNaN: true, noDefaultInfinity: true, min: -200, max: 100 }),
      (temp) => {
        const pack1 = [{ bn: 'dev:', bt: 1_700_000_000, bu: 'Cel', n: 'temp', v: temp }];
        const pack2 = [{ bn: 'dev:', bt: 1_700_000_000, bu: 'Cel' }, { n: 'temp', v: temp }];
        const e1 = parse(pack1, { room: ROOM })[0];
        const e2 = parse(pack2, { room: ROOM })[0];
        assert.equal(e1.data.name, e2.data.name);
        assert.equal(e1.data.unit, e2.data.unit);
      }
    ),
    { numRuns: 300 }
  );
});

// ---- Timestamp tests ----

test('senml: absolute bt (> 2020) uses epoch-based ts', () => {
  const bt = 1_700_000_000; // well above MIN_EPOCH_S
  const pack = [{ bn: 'dev:', bt, n: 'temp', v: -80 }];
  const events = parse(pack, { room: ROOM });
  assert.equal(events[0].ts, bt * 1000);
});

test('senml: simulated bt (< 2020) uses wall-clock ts, keeps sim_t in data', () => {
  const before = Date.now();
  const pack = [{ bn: 'urn:dev:freezer-07:', bt: 216, n: 'freezer.temp', v: -79 }];
  const events = parse(pack, { room: ROOM });
  const after = Date.now();
  assert.ok(events[0].ts >= before && events[0].ts <= after,
    `ts ${events[0].ts} should be wall-clock (${before}–${after})`);
  assert.equal(events[0].data.sim_t, 216,
    'sim_t should preserve the simulated time');
});
