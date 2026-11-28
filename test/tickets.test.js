import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import { parse } from '../src/stitches/tickets.js';
import { validate, StitchError } from '../src/event.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOM = 'lab-01';

function fixture(name) {
  return JSON.parse(readFileSync(join(__dir, '..', 'fixtures', name), 'utf8'));
}

// ---- Unit tests: fixture-based ----

test('tickets: Jira issue-created fixture produces a valid ticket event', () => {
  const events = parse(fixture('jira-issue-created.json'), { room: ROOM });
  assert.equal(events.length, 1);
  const e = events[0];
  const check = validate(e);
  assert.ok(check.ok, check.errors.join('; '));
  assert.equal(e.source, 'ticket');
  assert.equal(e.kind, 'ticket');
  assert.equal(e.room, ROOM);
  assert.equal(e.data.system, 'jira');
  assert.equal(e.data.key, 'FRANK-42');
  assert.ok(e.data.summary.includes('Freezer-07'));
  assert.equal(e.data.priority, 'High');
  assert.equal(e.data.status, 'Open');
});

test('tickets: Jira issue-updated webhook is accepted', () => {
  const updated = { ...fixture('jira-issue-created.json'), webhookEvent: 'jira:issue_updated' };
  const events = parse(updated, { room: ROOM });
  assert.equal(events.length, 1);
  assert.ok(events[0].body.includes('updated'));
});

test('tickets: ServiceNow fixture produces a valid ticket event', () => {
  const events = parse(fixture('servicenow-incident.json'), { room: ROOM });
  assert.equal(events.length, 1);
  const e = events[0];
  const check = validate(e);
  assert.ok(check.ok, check.errors.join('; '));
  assert.equal(e.data.system, 'servicenow');
  assert.equal(e.data.key, 'INC0010042');
  assert.ok(e.data.summary.includes('freezer-07'));
  assert.equal(e.data.priority, '1');
  assert.equal(e.data.status, 'New');
});

test('tickets: PagerDuty v3 fixture produces a valid ticket event', () => {
  const events = parse(fixture('pagerduty-v3.json'), { room: ROOM });
  assert.equal(events.length, 1);
  const e = events[0];
  const check = validate(e);
  assert.ok(check.ok, check.errors.join('; '));
  assert.equal(e.data.system, 'pagerduty');
  assert.equal(e.data.key, 'Q3V7FROST07');
  assert.ok(e.data.summary.includes('compressor'));
  assert.equal(e.data.priority, 'P1');
  assert.equal(e.data.status, 'triggered');
});

test('tickets: rejects unrecognised shapes with StitchError', () => {
  assert.throws(() => parse({ foo: 'bar' }, { room: ROOM }), StitchError);
  assert.throws(() => parse([], { room: ROOM }), StitchError);
  assert.throws(() => parse(null, { room: ROOM }), StitchError);
  assert.throws(() => parse('string', { room: ROOM }), StitchError);
  assert.throws(() => parse(42, { room: ROOM }), StitchError);
  // body mentions "Supported:" shapes list in error message
  try {
    parse({ random: 1 }, { room: ROOM });
  } catch (err) {
    assert.ok(err instanceof StitchError);
    assert.ok(err.message.includes('Jira') || err.message.includes('ServiceNow') || err.message.includes('PagerDuty'),
      `Error message should mention supported shapes: ${err.message}`);
  }
});

test('tickets: rejects missing room', () => {
  assert.throws(() => parse(fixture('jira-issue-created.json'), {}), StitchError);
  assert.throws(() => parse(fixture('jira-issue-created.json'), { room: '' }), StitchError);
});

test('tickets: body is capped at 500 chars', () => {
  const bigSummary = 'x'.repeat(1000);
  const jira = {
    webhookEvent: 'jira:issue_created',
    issue: {
      key: 'F-1',
      fields: { summary: bigSummary, priority: { name: 'Low' }, status: { name: 'Open' } },
    },
  };
  const events = parse(jira, { room: ROOM });
  assert.ok(events[0].body.length <= 500);
});

// ---- Property tests ----

test('property: tickets.parse never throws non-StitchError on arbitrary JSON', () => {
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

test('property: tickets.parse output always validates against RoomEvent schema', () => {
  const jiraArb = fc.record({
    webhookEvent: fc.constantFrom('jira:issue_created', 'jira:issue_updated'),
    issue: fc.record({
      key: fc.string({ minLength: 1, maxLength: 20 }),
      self: fc.webUrl(),
      fields: fc.record({
        summary: fc.string({ maxLength: 300 }),
        priority: fc.record({ name: fc.string({ maxLength: 20 }) }),
        status: fc.record({ name: fc.string({ maxLength: 20 }) }),
      }),
    }),
  });
  const snArb = fc.record({
    number: fc.string({ minLength: 1, maxLength: 20 }),
    short_description: fc.string({ maxLength: 300 }),
    priority: fc.string({ maxLength: 5 }),
    state: fc.string({ maxLength: 20 }),
  });
  const pdArb = fc.record({
    event: fc.record({
      id: fc.string({ minLength: 1, maxLength: 20 }),
      event_type: fc
        .string({ minLength: 1, maxLength: 20 })
        .map((s) => `incident.${s}`),
      data: fc.record({
        id: fc.string({ minLength: 1, maxLength: 20 }),
        title: fc.string({ maxLength: 300 }),
        status: fc.string({ maxLength: 20 }),
        priority: fc.record({ name: fc.string({ maxLength: 10 }) }),
      }),
    }),
  });
  fc.assert(
    fc.property(fc.oneof(jiraArb, snArb, pdArb), (payload) => {
      const events = parse(payload, { room: ROOM });
      for (const e of events) {
        const check = validate(e);
        assert.ok(check.ok, `invalid event: ${check.errors.join('; ')}`);
      }
    }),
    { numRuns: 300 }
  );
});
