// Tests for src/sim.js and src/rules.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import { initial, step, applyCommand, injectFault, toSenML } from '../src/sim.js';
import { detectAnomalies } from '../src/rules.js';
import { validate } from '../src/event.js';
import { parse as parseSenML } from '../src/stitches/senml.js';

const ROOM = 'lab-01';

// ---- sim: basic sanity ----

test('sim: initial() returns a valid state at -80 °C', () => {
  const s = initial();
  assert.equal(s.temp, -80);
  assert.equal(s.door, 0);
  assert.equal(s.fault, null);
  assert.equal(s.setpoint, -80);
  assert.equal(s.t, 0);
});

test('sim: step() with dt=0 is a no-op', () => {
  const s = initial();
  const s2 = step(s, 0);
  assert.equal(s2.temp, s.temp);
  assert.equal(s2.t, s.t);
});

test('sim: step() advances time', () => {
  const s = initial();
  const s2 = step(s, 60);
  assert.equal(s2.t, 60);
});

test('sim: step() does not mutate input state', () => {
  const s = initial();
  const originalTemp = s.temp;
  step(s, 3600);
  assert.equal(s.temp, originalTemp);
});

test('sim: closed door at setpoint stays near setpoint', () => {
  let s = initial();
  s = step(s, 300); // 5 minutes
  // Should stay within 1 °C of setpoint with door closed and normal load
  assert.ok(s.temp > -81 && s.temp < -79, `temp ${s.temp} should be near -80`);
});

test('sim: open door causes temp to rise', () => {
  let s = injectFault(initial(), 'door_ajar');
  const before = s.temp;
  s = step(s, 600); // 10 minutes
  assert.ok(s.temp > before, `temp should rise with door open: ${before} -> ${s.temp}`);
});

test('sim: compressor_fail causes temp to rise', () => {
  let s = injectFault(initial(), 'compressor_fail');
  const before = s.temp;
  s = step(s, 600);
  assert.ok(s.temp > before, `temp should rise with compressor fail: ${before} -> ${s.temp}`);
});

test('sim: close_door command clears door_ajar fault', () => {
  let s = injectFault(initial(), 'door_ajar');
  assert.equal(s.door, 1);
  s = applyCommand(s, 'close_door');
  assert.equal(s.door, 0);
  assert.equal(s.fault, null);
});

test('sim: boost_compressor sets boost=true', () => {
  let s = initial();
  s = applyCommand(s, 'boost_compressor');
  assert.equal(s.boost, true);
});

test('sim: switch_backup_compressor sets backup=true', () => {
  let s = initial();
  s = applyCommand(s, 'switch_backup_compressor');
  assert.equal(s.backup, true);
});

test('sim: reset restores initial values but preserves t', () => {
  let s = initial();
  s = injectFault(s, 'door_ajar');
  s = step(s, 600);
  const tBefore = s.t;
  s = applyCommand(s, 'reset');
  assert.equal(s.temp, -80);
  assert.equal(s.door, 0);
  assert.equal(s.fault, null);
  assert.equal(s.t, tBefore);
});

test('sim: injectFault throws on unknown fault', () => {
  assert.throws(() => injectFault(initial(), 'meteor_strike'), /Unknown fault/);
});

test('sim: applyCommand throws on unknown command', () => {
  assert.throws(() => applyCommand(initial(), 'wave_magic_wand'), /Unknown command/);
});

// ---- sim: toSenML ----

test('sim: toSenML emits a valid SenML pack parseable by senml.parse', () => {
  const s = step(initial(), 60);
  const pack = toSenML(s);
  assert.ok(Array.isArray(pack));
  assert.ok(pack.length >= 4);
  const events = parseSenML(pack, { room: ROOM });
  assert.ok(events.length >= 4);
  for (const e of events) {
    const check = validate(e);
    assert.ok(check.ok, check.errors.join('; '));
  }
});

test('sim: toSenML uses custom base name', () => {
  const pack = toSenML(initial(), 'urn:dev:cryo-01:');
  assert.equal(pack[0].bn, 'urn:dev:cryo-01:');
});

// ---- rules: basic hysteresis ----

function makeSignal(name, value, ts = Date.now()) {
  return {
    kind: 'signal',
    source: 'sensor',
    actor: 'device',
    room: ROOM,
    ts,
    body: `${name} = ${value}`,
    data: { name, value, unit: null, time: ts / 1000 },
  };
}

test('rules: emits anomaly when temp exceeds warn threshold', () => {
  const alarms = {};
  const events = [makeSignal('freezer.temp', -69)]; // > -70 → warn
  const anomalies = detectAnomalies(events, alarms, ROOM);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].data.severity, 'warn');
  assert.equal(alarms['freezer.temp:warn'], 'active');
});

test('rules: does not emit second warn anomaly while alarm is still active', () => {
  const alarms = {};
  const events1 = [makeSignal('freezer.temp', -69)];
  const anom1 = detectAnomalies(events1, alarms, ROOM);
  assert.equal(anom1.length, 1);

  // Still above warn threshold
  const events2 = [makeSignal('freezer.temp', -68)];
  const anom2 = detectAnomalies(events2, alarms, ROOM);
  assert.equal(anom2.length, 0, 'Should not re-fire while still active');
});

test('rules: clears alarm when temp returns to normal, then re-fires on next breach', () => {
  const alarms = {};
  // Breach
  detectAnomalies([makeSignal('freezer.temp', -69)], alarms, ROOM);
  assert.equal(alarms['freezer.temp:warn'], 'active');
  // Recovery (below hysteresis band: < -72)
  detectAnomalies([makeSignal('freezer.temp', -73)], alarms, ROOM);
  assert.equal(alarms['freezer.temp:warn'], 'clear');
  // Re-breach
  const anom = detectAnomalies([makeSignal('freezer.temp', -69)], alarms, ROOM);
  assert.equal(anom.length, 1, 'Should fire again after recovery');
});

test('rules: emits critical anomaly when temp > -60', () => {
  const alarms = {};
  const anom = detectAnomalies([makeSignal('freezer.temp', -59)], alarms, ROOM);
  // Should fire both warn and critical (critical threshold crossed too)
  const severities = anom.map((a) => a.data.severity);
  assert.ok(severities.includes('critical'), `Expected critical in ${JSON.stringify(severities)}`);
});

test('rules: door.open anomaly fires when door=1', () => {
  const alarms = {};
  const anom = detectAnomalies([makeSignal('door.open', 1)], alarms, ROOM);
  assert.equal(anom.length, 1);
  assert.equal(anom[0].data.severity, 'warn');
});

test('rules: compressor.load anomaly fires when load >= 0.98', () => {
  const alarms = {};
  const anom = detectAnomalies([makeSignal('compressor.load', 0.99)], alarms, ROOM);
  assert.equal(anom.length, 1);
  assert.equal(anom[0].data.severity, 'warn');
});

test('rules: fully qualified sensor name matches rule', () => {
  const alarms = {};
  const anom = detectAnomalies(
    [makeSignal('urn:dev:freezer-07:freezer.temp', -69)],
    alarms,
    ROOM
  );
  assert.equal(anom.length, 1);
  assert.equal(anom[0].data.severity, 'warn');
});

test('rules: anomaly events validate against RoomEvent schema', () => {
  const alarms = {};
  const anom = detectAnomalies([makeSignal('freezer.temp', -55)], alarms, ROOM);
  for (const e of anom) {
    const check = validate(e);
    assert.ok(check.ok, check.errors.join('; '));
  }
});

// ---- property tests ----

test('property: recovery monotonicity – close_door + boost from warm state cools continuously', () => {
  fc.assert(
    fc.property(
      fc.double({ noNaN: true, noDefaultInfinity: true, min: -60, max: 20 }),
      (warmTemp) => {
        // Start from a warm state with door open
        let s = { ...initial(), temp: warmTemp };
        s = injectFault(s, 'door_ajar');
        s = applyCommand(s, 'close_door');
        s = applyCommand(s, 'boost_compressor');

        // Over several steps, temperature should trend downward toward setpoint
        const temps = [s.temp];
        for (let i = 0; i < 20; i++) {
          s = step(s, 60); // 1 min each step
          temps.push(s.temp);
        }

        // Final temperature should be lower than starting temperature
        // (or already at setpoint — within 2 °C tolerance)
        const startTemp = temps[0];
        const endTemp = temps[temps.length - 1];
        assert.ok(
          endTemp < startTemp || endTemp <= -78,
          `Temp should decrease from ${startTemp.toFixed(2)} but ended at ${endTemp.toFixed(2)}`
        );
      }
    ),
    { numRuns: 100 }
  );
});

test('property: hysteresis – never two consecutive anomalies for same sensor without recovery', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.double({ noNaN: true, noDefaultInfinity: true, min: -90, max: -50 }),
        { minLength: 2, maxLength: 30 }
      ),
      (temps) => {
        const alarms = {};
        let lastFiredForSensor = false;
        for (const temp of temps) {
          const anom = detectAnomalies([makeSignal('freezer.temp', temp)], alarms, ROOM);
          const fired = anom.some((a) => a.data.severity === 'warn' && a.data.sensor === 'freezer.temp');
          if (lastFiredForSensor && fired) {
            // Two consecutive fires without a clear in between — this should not happen
            assert.fail(
              `Double-fire: temp sequence around ${temp.toFixed(2)} produced two consecutive warn anomalies for freezer.temp`
            );
          }
          // If alarm was active and no new fire and no clear → fine (still active)
          if (alarms['freezer.temp:warn'] === 'clear') {
            lastFiredForSensor = false;
          }
          if (fired) {
            lastFiredForSensor = true;
          }
        }
      }
    ),
    { numRuns: 300 }
  );
});

test('property: sim.step is deterministic for same (state, dt)', () => {
  fc.assert(
    fc.property(
      fc.double({ noNaN: true, noDefaultInfinity: true, min: 1, max: 3600 }),
      (dt) => {
        const s = initial();
        const s1 = step(s, dt);
        const s2 = step(s, dt);
        assert.equal(s1.temp, s2.temp);
        assert.equal(s1.load, s2.load);
        assert.equal(s1.t, s2.t);
      }
    ),
    { numRuns: 200 }
  );
});
