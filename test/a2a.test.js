// Tests for src/stitches/a2a.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import { handle, agentCard } from '../src/stitches/a2a.js';

const __dir = dirname(fileURLToPath(import.meta.url));

function fixture(name) {
  return JSON.parse(readFileSync(join(__dir, '..', 'fixtures', name), 'utf8'));
}

function makeCtx(overrides = {}) {
  return {
    async readEvents(limit) {
      return [
        { id: 1, source: 'sensor', kind: 'signal', actor: 'device', body: 'freezer.temp = -79.2', data: {} },
        { id: 2, source: 'human',  kind: 'message', actor: 'kay',   body: 'checking the freezer', data: {} },
      ].slice(0, limit);
    },
    async postMessage({ source, actor, body }) {
      return { id: 99, source, actor, body, kind: 'message', ts: Date.now(), data: {} };
    },
    async getDevice() {
      return { temp: -79.2, door: 0, load: 0.55, fault: null };
    },
    async propose() {
      return { id: 'p1', status: 'pending' };
    },
    roomUrl: 'https://example.com/api/rooms/lab-01/a2a',
    ...overrides,
  };
}

// ---- agent card ----

test('a2a: agentCard returns 0.3 fields', () => {
  const card = agentCard('https://example.com/api/rooms/lab-01/a2a');
  assert.equal(card.protocolVersion, '0.3');
  assert.equal(card.name, 'Frankenroom');
  assert.ok(card.description);
  assert.equal(card.url, 'https://example.com/api/rooms/lab-01/a2a');
  assert.equal(card.preferredTransport, 'JSONRPC');
  assert.ok(card.version);
  assert.ok(card.capabilities);
  assert.ok(Array.isArray(card.defaultInputModes));
  assert.ok(Array.isArray(card.defaultOutputModes));
  assert.ok(Array.isArray(card.skills));
  assert.ok(card.skills.length >= 1);
});

test('a2a: agentCard never names individuals or other companies', () => {
  const card = agentCard('https://example.com');
  const s = JSON.stringify(card);
  assert.ok(!/Atlassian|ServiceNow, Inc|jira/i.test(s.replace(/jira/gi, '')));
});

// ---- message/send ----

test('a2a: message/send returns a completed Task with summary', async () => {
  const req = fixture('a2a-message-send.json');
  const res = await handle(req, makeCtx());
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 'task-001');
  const task = res.result;
  assert.equal(task.kind, 'task');
  assert.equal(task.status.state, 'completed');
  assert.ok(task.status.message.parts[0].text.length > 0);
  assert.ok(Array.isArray(task.artifacts));
  assert.ok(task.artifacts.length >= 1);
});

test('a2a: message/send posts the text into the room', async () => {
  const req = fixture('a2a-message-send.json');
  let posted = null;
  const ctx = makeCtx({
    async postMessage(m) {
      posted = m;
      return { id: 1, ...m };
    },
  });
  await handle(req, ctx);
  assert.ok(posted);
  assert.equal(posted.source, 'a2a');
  assert.equal(posted.body, 'What is the current freezer-07 status?');
});

test('a2a: message/send with no text parts returns -32602', async () => {
  const req = {
    jsonrpc: '2.0', id: 1, method: 'message/send',
    params: { message: { role: 'bot', parts: [{ kind: 'file', data: 'x' }] } },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.error.code, -32602);
});

test('a2a: message/send with non-object params returns -32602', async () => {
  const req = { jsonrpc: '2.0', id: 1, method: 'message/send', params: 'nope' };
  const res = await handle(req, makeCtx());
  assert.equal(res.error.code, -32602);
});

// ---- error handling ----

test('a2a: unknown method returns -32601', async () => {
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'message/get' }, makeCtx());
  assert.equal(res.error.code, -32601);
});

test('a2a: missing jsonrpc returns -32600', async () => {
  const res = await handle({ id: 1, method: 'message/send' }, makeCtx());
  assert.equal(res.error.code, -32600);
});

test('a2a: null body returns -32600', async () => {
  const res = await handle(null, makeCtx());
  assert.equal(res.error.code, -32600);
});

test('a2a: array body returns -32600', async () => {
  const res = await handle([{ jsonrpc: '2.0', id: 1, method: 'message/send' }], makeCtx());
  assert.equal(res.error.code, -32600);
});

// ---- Property tests ----

test('property: a2a.handle never throws on arbitrary JSON input', async () => {
  await fc.assert(
    fc.asyncProperty(fc.jsonValue(), async (payload) => {
      try {
        await handle(payload, makeCtx());
      } catch (e) {
        assert.fail(`handle() threw: ${e?.constructor?.name}: ${e?.message}`);
      }
    }),
    { numRuns: 300 }
  );
});

test('property: a2a.handle on valid message/send always returns completed task', async () => {
  const textArb = fc.string({ minLength: 1, maxLength: 200 });
  await fc.assert(
    fc.asyncProperty(textArb, async (text) => {
      const req = {
        jsonrpc: '2.0', id: 't',
        method: 'message/send',
        params: {
          message: { role: 'agent', parts: [{ kind: 'text', text }] },
        },
      };
      const res = await handle(req, makeCtx());
      assert.ok(res.result, 'should have result');
      assert.equal(res.result.kind, 'task');
      assert.equal(res.result.status.state, 'completed');
      assert.ok(res.result.status.message.parts[0].text.length > 0);
    }),
    { numRuns: 100 }
  );
});
