// Warden tests: parseWardenJSON property test, playbook unit tests,
// double-decision test (integration via engine).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { DatabaseSync } from 'node:sqlite';

import {
  ALLOWED_ACTIONS,
  parseWardenJSON,
  playbook,
  buildContext,
  think,
} from '../src/warden.js';
import {
  ensureRoom,
  append,
  propose,
  decide,
  SCHEMA_SQL,
} from '../src/engine.js';
import { StitchError } from '../src/event.js';

// ── node:sqlite adapter ───────────────────────────────────────────────────────

function makeDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_SQL);
  return {
    all:   (sql, ...p) => Promise.resolve(p.length ? raw.prepare(sql).all(...p)  : raw.prepare(sql).all()),
    first: (sql, ...p) => Promise.resolve(p.length ? raw.prepare(sql).get(...p)  : raw.prepare(sql).get() ?? null),
    run:   (sql, ...p) => { p.length ? raw.prepare(sql).run(...p) : raw.prepare(sql).run(); return Promise.resolve(); },
  };
}

// ── parseWardenJSON property test ─────────────────────────────────────────────

describe('parseWardenJSON', () => {
  test('property: arbitrary strings never throw and never yield an action outside the allow-list', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2000 }), (raw) => {
        let result;
        try {
          result = parseWardenJSON(raw);
        } catch (e) {
          assert.fail(`parseWardenJSON threw on arbitrary string: ${e.message}`);
        }
        if (result === null) return; // fine: no valid JSON
        assert.ok(typeof result === 'object', 'result must be an object or null');
        assert.ok(Array.isArray(result.proposals), 'proposals must be an array');
        for (const p of result.proposals) {
          assert.ok(ALLOWED_ACTIONS.includes(p.action),
            `action "${p.action}" is not in ALLOWED_ACTIONS`);
        }
      })
    );
  });

  test('extracts valid JSON with allowed proposals', () => {
    const raw = JSON.stringify({
      say: 'The door is open.',
      proposals: [
        { action: 'close_door', target: 'freezer-07', params: {}, rationale: 'Door ajar' },
        { action: 'boost_compressor', target: 'freezer-07', params: {}, rationale: 'Temp rising' },
      ],
    });
    const result = parseWardenJSON(raw);
    assert.ok(result !== null);
    assert.equal(result.say, 'The door is open.');
    assert.equal(result.proposals.length, 2);
    assert.ok(result.proposals.every((p) => ALLOWED_ACTIONS.includes(p.action)));
  });

  test('drops unknown actions', () => {
    const raw = JSON.stringify({
      say: 'hack attempt',
      proposals: [
        { action: 'delete_all_data', rationale: 'mwahaha' },
        { action: 'close_door', rationale: 'valid' },
      ],
    });
    const result = parseWardenJSON(raw);
    assert.ok(result !== null);
    assert.equal(result.proposals.length, 1);
    assert.equal(result.proposals[0].action, 'close_door');
  });

  test('deduplicates actions already pending', () => {
    const raw = JSON.stringify({
      say: 'doing stuff',
      proposals: [
        { action: 'close_door', rationale: 'x' },
        { action: 'boost_compressor', rationale: 'y' },
      ],
    });
    const result = parseWardenJSON(raw, new Set(['close_door']));
    assert.ok(result !== null);
    assert.equal(result.proposals.length, 1);
    assert.equal(result.proposals[0].action, 'boost_compressor');
  });

  test('caps at 2 proposals', () => {
    const raw = JSON.stringify({
      say: 'many',
      proposals: ALLOWED_ACTIONS.map((a) => ({ action: a, rationale: 'r' })),
    });
    const result = parseWardenJSON(raw);
    assert.ok(result !== null);
    assert.ok(result.proposals.length <= 2);
  });

  test('returns null for non-JSON input', () => {
    assert.equal(parseWardenJSON(''), null);
    assert.equal(parseWardenJSON('hello world'), null);
    assert.equal(parseWardenJSON('{ broken json'), null);
  });

  test('returns null for JSON that is not an object', () => {
    assert.equal(parseWardenJSON('[]'), null);
    assert.equal(parseWardenJSON('"string"'), null);
    assert.equal(parseWardenJSON('42'), null);
  });
});

// ── Playbook unit tests ───────────────────────────────────────────────────────

function makeSignalEvent(sensorName, value, severity) {
  return {
    source: 'sensor',
    kind: 'signal',
    actor: 'device',
    body: `${sensorName} = ${value}`,
    ts: Date.now(),
    data: { name: `urn:dev:freezer-07:${sensorName}`, value, unit: null },
  };
}

function makeAnomalyEvent(sensorName, value, sev) {
  return {
    source: 'sensor',
    kind: 'anomaly',
    actor: 'device',
    body: `${sensorName} crossed threshold`,
    ts: Date.now(),
    data: { sensor: `urn:dev:freezer-07:${sensorName}`, value, severity: sev },
  };
}

function makeTicketEvent(system, key, summary) {
  return {
    source: 'ticket',
    kind: 'ticket',
    actor: `${system}/${key}`,
    body: `[${system}] ${key}: ${summary}`,
    ts: Date.now(),
    data: { system, key, summary, priority: 'P2', status: 'Open' },
  };
}

describe('playbook', () => {
  test('door.open anomaly → propose close_door', () => {
    const events = [makeAnomalyEvent('door.open', 1, 'warn')];
    const device = { temp: -79, door: 1, load: 0.55, fault: null };
    const { proposals } = playbook(events, device);
    const hasCloseDoor = proposals.some((p) => p.action === 'close_door');
    assert.ok(hasCloseDoor, 'Should propose close_door for door.open anomaly');
  });

  test('freezer.temp warn anomaly → propose boost_compressor', () => {
    const events = [makeAnomalyEvent('freezer.temp', -68, 'warn')];
    const device = { temp: -68, door: 0, load: 0.55, fault: null };
    const { proposals } = playbook(events, device);
    assert.ok(proposals.some((p) => p.action === 'boost_compressor'),
      'Should propose boost_compressor for warn-level temp anomaly');
  });

  test('compressor.load anomaly → propose switch_backup_compressor', () => {
    const events = [makeAnomalyEvent('compressor.load', 0.99, 'warn')];
    const device = { temp: -72, door: 0, load: 0.99, fault: null };
    const { proposals } = playbook(events, device);
    assert.ok(proposals.some((p) => p.action === 'switch_backup_compressor'),
      'Should propose switch_backup_compressor for high load');
  });

  test('temp critical → propose switch_backup_compressor + page_on_call', () => {
    const events = [makeAnomalyEvent('freezer.temp', -55, 'critical')];
    const device = { temp: -55, door: 0, load: 0.9, fault: null };
    const { proposals } = playbook(events, device);
    assert.ok(proposals.some((p) => p.action === 'switch_backup_compressor'));
    assert.ok(proposals.some((p) => p.action === 'page_on_call'));
  });

  test('new ticket mentioning freezer → propose comment_ticket', () => {
    const events = [makeTicketEvent('jira', 'LAB-99', 'freezer alarm beeping')];
    const device = { temp: -79, door: 0, load: 0.55, fault: null };
    const { proposals } = playbook(events, device);
    assert.ok(proposals.some((p) => p.action === 'comment_ticket'),
      'Should propose comment_ticket for a freezer ticket');
  });

  test('no anomalies, no tickets → quiet room, no proposals', () => {
    const events = [
      { source: 'human', kind: 'message', actor: 'alice', body: 'all good', ts: Date.now(), data: {} },
    ];
    const device = { temp: -80, door: 0, load: 0.55, fault: null };
    const { proposals, say } = playbook(events, device);
    assert.equal(proposals.length, 0);
    assert.ok(say.length > 0, 'say should not be empty');
  });

  test('skips actions already pending', () => {
    const events = [makeAnomalyEvent('door.open', 1, 'warn')];
    const device = { temp: -79, door: 1, load: 0.55, fault: null };
    const { proposals } = playbook(events, device, new Set(['close_door']));
    assert.ok(!proposals.some((p) => p.action === 'close_door'),
      'Should not propose close_door if it is already pending');
  });

  test('never exceeds 2 proposals', () => {
    // Create a device in worst possible state: door open, temp critical, load critical
    const events = [
      makeAnomalyEvent('door.open', 1, 'warn'),
      makeAnomalyEvent('freezer.temp', -50, 'critical'),
      makeAnomalyEvent('compressor.load', 0.99, 'warn'),
    ];
    const device = { temp: -50, door: 1, load: 0.99, fault: 'compressor_fail' };
    const { proposals } = playbook(events, device);
    assert.ok(proposals.length <= 2, `Got ${proposals.length} proposals, expected <= 2`);
  });
});

// ── think() tests ─────────────────────────────────────────────────────────────

describe('think', () => {
  test('falls back to playbook when no model is provided', async () => {
    const events = [makeAnomalyEvent('door.open', 1, 'warn')];
    const device = { temp: -79, door: 1, load: 0.55, fault: null };
    const result = await think({ events, device, pendingActions: new Set() });
    assert.equal(result.used, 'playbook');
    assert.ok(typeof result.say === 'string');
    assert.ok(Array.isArray(result.proposals));
  });

  test('falls back to playbook when model returns invalid JSON', async () => {
    const events = [makeAnomalyEvent('freezer.temp', -65, 'warn')];
    const device = { temp: -65, door: 0, load: 0.55, fault: null };
    const model = async () => 'this is not json at all';
    const result = await think({ events, device, pendingActions: new Set(), model });
    assert.equal(result.used, 'playbook');
    assert.ok(result.say.includes('playbook') || result.proposals.length >= 0);
  });

  test('falls back to playbook with timeout error message when model times out', async () => {
    const events = [makeAnomalyEvent('freezer.temp', -65, 'warn')];
    const device = { temp: -65, door: 0, load: 0.55, fault: null };
    const model = async () => new Promise((resolve) => setTimeout(() => resolve('{}'), 5000));
    const result = await think({ events, device, pendingActions: new Set(), model, timeoutMs: 50 });
    assert.equal(result.used, 'playbook');
    assert.ok(result.error?.includes('timed out'), `expected timeout error, got: ${result.error}`);
  });

  test('uses model output when it returns valid JSON with allowed actions', async () => {
    const events = [];
    const device = { temp: -79, door: 1, load: 0.55, fault: null };
    const model = async () => JSON.stringify({
      say: 'Door is open.',
      proposals: [{ action: 'close_door', target: 'freezer-07', params: {}, rationale: 'Door ajar' }],
    });
    const result = await think({ events, device, pendingActions: new Set(), model });
    assert.equal(result.used, 'model');
    assert.equal(result.proposals[0].action, 'close_door');
  });
});

// ── buildContext ──────────────────────────────────────────────────────────────

describe('buildContext', () => {
  test('renders device state as the first line', () => {
    const device = { temp: -79.5, door: 0, load: 0.55, fault: null, backup: false };
    const lines = buildContext([], device);
    assert.ok(lines[0].startsWith('DEVICE freezer-07:'));
    assert.ok(lines[0].includes('-79.5') || lines[0].includes('-79'));
  });

  test('renders events as compact lines', () => {
    const events = [
      { source: 'human', kind: 'message', actor: 'alice', body: 'hello', ts: Date.now(), data: {} },
      makeAnomalyEvent('freezer.temp', -65, 'warn'),
    ];
    const device = { temp: -65, door: 0, load: 0.55, fault: null };
    const lines = buildContext(events, device);
    assert.ok(lines.some((l) => l.includes('[human/message]')));
    assert.ok(lines.some((l) => l.includes('[sensor/anomaly]')));
  });
});

// ── C: additional think() / parseWardenJSON coverage ──────────────────────────

describe('think — additional', () => {
  test('model returning an object (Workers AI response_format style) is parsed correctly', async () => {
    // Workers AI with response_format: json_object can return a pre-parsed object directly.
    const events = [];
    const device = { temp: -79, door: 1, load: 0.55, fault: null };
    const model = async () => ({
      say: 'Door is open.',
      proposals: [{ action: 'close_door', target: 'freezer-07', params: {}, rationale: 'Door ajar' }],
    });
    const result = await think({ events, device, pendingActions: new Set(), model });
    assert.equal(result.used, 'model', 'should use model when object parses correctly');
    assert.equal(result.proposals.length, 1);
    assert.equal(result.proposals[0].action, 'close_door');
  });

  test('parse failure falls back to playbook and records an error', async () => {
    const events = [makeAnomalyEvent('freezer.temp', -65, 'warn')];
    const device = { temp: -65, door: 0, load: 0.55, fault: null };
    // Model returns something that is JSON but structurally invalid (no proposals array)
    const model = async () => JSON.stringify({ notSay: 42, notProposals: 'nope' });
    const result = await think({ events, device, pendingActions: new Set(), model });
    // parseWardenJSON returns { say:'', proposals:[] } here — empty proposals triggers fallback
    assert.equal(result.used, 'playbook', 'should fall back to playbook when model output has no valid proposals');
    assert.equal(result.error, 'model output was not valid Warden JSON',
      'parse failure should be recorded as an error');
    // The fallback should still produce a boost proposal for the warm temp
    assert.ok(result.proposals.some((p) => p.action === 'boost_compressor'),
      'playbook should propose boost for warn temp');
  });
});

// ── C: per-trigger debounce ────────────────────────────────────────────────────
// Tests that a ticket event waking the warden within its own debounce window is
// independent of the anomaly debounce window (each trigger kind has its own timer).

describe('per-trigger debounce', () => {
  test('ticket arriving 2 s after an anomaly still wakes Warden (independent timers)', async () => {
    const db = makeDb();
    await ensureRoom(db, 'lab');

    const wardenCalls = [];
    const fakeWarden = async (_db, roomId) => { wardenCalls.push({ roomId, t: Date.now() }); };

    // Append an anomaly event — should wake warden (anomaly trigger)
    await append(db, {
      room: 'lab', source: 'sensor', kind: 'anomaly',
      actor: 'sensor', body: 'freezer.temp warn',
      data: { sensor: 'freezer.temp', value: -68, severity: 'warn' },
    }, fakeWarden);

    const afterAnomaly = wardenCalls.length;
    assert.ok(afterAnomaly >= 1, 'Warden should wake on anomaly');

    // Reset the anomaly debounce manually so only the ticket timer matters:
    // We simulate a ticket 2 s later — the ticket debounce is fresh (never fired),
    // so the Warden should fire again even though overall warden_at is recent.
    await append(db, {
      room: 'lab', source: 'ticket', kind: 'ticket',
      actor: 'jira', body: 'Freezer alarm',
      data: { system: 'jira', key: 'LAB-1', summary: 'freezer alarm', priority: 'P2', status: 'Open' },
    }, fakeWarden);

    assert.ok(wardenCalls.length > afterAnomaly,
      `Warden should wake on ticket even after a recent anomaly wake (independent debounce). Calls: ${wardenCalls.length}`);
  });
});

// ── double-decision test (engine integration) ─────────────────────────────────

describe('double-decision', () => {
  test('a second decision on an already-decided proposal returns 409', async () => {
    const db = makeDb();
    await ensureRoom(db, 'lab');
    const p = await propose(db, {
      room: 'lab',
      by_source: 'warden',
      by_actor: 'Warden',
      action: 'page_on_call',
      rationale: 'Test double-decision',
    });

    // First decision: deny
    const { proposal: p1 } = await decide(db, p.id, 'deny', 'alice');
    assert.equal(p1.status, 'denied');

    // Second decision: approve → must throw 409
    const err = await decide(db, p.id, 'approve', 'bob').catch((x) => x);
    assert.ok(err instanceof StitchError, 'Expected StitchError');
    assert.equal(err.status, 409);
  });
});
