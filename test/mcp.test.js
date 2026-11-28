// Tests for src/stitches/mcp.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import { handle } from '../src/stitches/mcp.js';

const __dir = dirname(fileURLToPath(import.meta.url));

function fixture(name) {
  return JSON.parse(readFileSync(join(__dir, '..', 'fixtures', name), 'utf8'));
}

// ---- Fake ctx ----

function makeCtx(overrides = {}) {
  return {
    async readEvents(limit) {
      return [
        { id: 1, source: 'sensor', kind: 'signal', actor: 'device', body: 'freezer.temp = -80', ts: 1700000000000, data: {} },
      ].slice(0, limit);
    },
    async postMessage({ source, actor, body }) {
      return { id: 42, source, actor, body, kind: 'message', room: 'lab-01', ts: Date.now(), data: {} };
    },
    async getDevice() {
      return { temp: -80, door: 0, load: 0.55, fault: null };
    },
    async propose({ by_source, by_actor, action, target, params, rationale }) {
      return { id: 'prop-1', by_source, by_actor, action, target, params, rationale, status: 'pending' };
    },
    ...overrides,
  };
}

// ---- initialize ----

test('mcp: initialize returns protocolVersion, capabilities, serverInfo', async () => {
  const req = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const res = await handle(req, makeCtx());
  assert.ok(res, 'response should not be null');
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 1);
  assert.ok(res.result.protocolVersion);
  assert.deepEqual(res.result.capabilities, { tools: {} });
  assert.equal(res.result.serverInfo.name, 'frankenroom');
  assert.ok(res.result.serverInfo.version);
});

test('mcp: notifications/initialized returns null (no response)', async () => {
  const req = { jsonrpc: '2.0', method: 'notifications/initialized' }; // no id = notification
  const res = await handle(req, makeCtx());
  assert.equal(res, null);
});

// ---- tools/list ----

test('mcp: tools/list returns all 4 tools', async () => {
  const req = fixture('mcp-request.json'); // tools/list
  const res = await handle(req, makeCtx());
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 1);
  const names = res.result.tools.map((t) => t.name);
  assert.ok(names.includes('read_room'));
  assert.ok(names.includes('post_message'));
  assert.ok(names.includes('get_sensor_state'));
  assert.ok(names.includes('propose_action'));
  assert.equal(names.length, 4);
});

test('mcp: each tool has name, description, inputSchema', async () => {
  const req = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
  const res = await handle(req, makeCtx());
  for (const tool of res.result.tools) {
    assert.ok(tool.name, 'tool must have name');
    assert.ok(tool.description, 'tool must have description');
    assert.ok(tool.inputSchema, 'tool must have inputSchema');
  }
});

// ---- tools/call: read_room ----

test('mcp: tools/call read_room returns content array with text', async () => {
  const req = {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'read_room', arguments: { limit: 5 } },
  };
  const res = await handle(req, makeCtx());
  assert.ok(res.result.content);
  assert.equal(res.result.content[0].type, 'text');
  assert.equal(res.result.isError, false);
  const data = JSON.parse(res.result.content[0].text);
  assert.ok(Array.isArray(data));
});

// ---- tools/call: post_message ----

test('mcp: tools/call post_message returns the new event', async () => {
  const req = fixture('mcp-tools-call-message.json');
  const res = await handle(req, makeCtx());
  assert.equal(res.id, 7);
  assert.equal(res.result.isError, false);
  const event = JSON.parse(res.result.content[0].text);
  assert.equal(event.actor, 'nightshift-agent');
});

test('mcp: tools/call post_message with missing actor returns isError=true', async () => {
  const req = {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'post_message', arguments: { body: 'oops no actor' } },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.result.isError, true);
});

test('mcp: tools/call post_message with missing body returns isError=true', async () => {
  const req = {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'post_message', arguments: { actor: 'bot' } },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.result.isError, true);
});

// ---- tools/call: get_sensor_state ----

test('mcp: tools/call get_sensor_state returns device JSON', async () => {
  const req = {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'get_sensor_state', arguments: {} },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.result.isError, false);
  const device = JSON.parse(res.result.content[0].text);
  assert.equal(device.temp, -80);
});

// ---- tools/call: propose_action ----

test('mcp: tools/call propose_action creates a pending proposal', async () => {
  const req = {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: {
      name: 'propose_action',
      arguments: { action: 'close_door', rationale: 'Door has been ajar for 90s.', actor: 'watcher-bot' },
    },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.result.isError, false);
  const proposal = JSON.parse(res.result.content[0].text);
  assert.equal(proposal.action, 'close_door');
  assert.equal(proposal.status, 'pending');
});

test('mcp: tools/call propose_action with missing action returns isError=true', async () => {
  const req = {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'propose_action', arguments: { rationale: 'just because' } },
  };
  const res = await handle(req, makeCtx());
  assert.equal(res.result.isError, true);
});

// ---- Error codes ----

test('mcp: missing jsonrpc returns -32600', async () => {
  const res = await handle({ id: 1, method: 'tools/list' }, makeCtx());
  assert.equal(res.error.code, -32600);
});

test('mcp: missing method returns -32600', async () => {
  const res = await handle({ jsonrpc: '2.0', id: 1 }, makeCtx());
  assert.equal(res.error.code, -32600);
});

test('mcp: unknown method returns -32601', async () => {
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'nonexistent' }, makeCtx());
  assert.equal(res.error.code, -32601);
});

test('mcp: unknown tool in tools/call returns -32601', async () => {
  const res = await handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hack_the_world', arguments: {} } },
    makeCtx()
  );
  assert.equal(res.error.code, -32601);
});

test('mcp: tools/call with no name returns -32602', async () => {
  const res = await handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: {} } },
    makeCtx()
  );
  assert.equal(res.error.code, -32602);
});

test('mcp: null body returns -32600', async () => {
  const res = await handle(null, makeCtx());
  assert.equal(res.error.code, -32600);
});

test('mcp: array body with single request works (batch)', async () => {
  const res = await handle(
    [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
    makeCtx()
  );
  assert.ok(Array.isArray(res));
  assert.equal(res.length, 1);
  assert.ok(res[0].result.tools);
});

test('mcp: empty batch returns -32600', async () => {
  const res = await handle([], makeCtx());
  assert.equal(res.error.code, -32600);
});

test('mcp: batch of notifications returns null', async () => {
  const res = await handle(
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }],
    makeCtx()
  );
  assert.equal(res, null);
});

// ---- Property tests ----

test('property: mcp.handle never throws on arbitrary JSON input', async () => {
  await fc.assert(
    fc.asyncProperty(fc.jsonValue(), async (payload) => {
      // Should never throw – always returns a valid JSON-RPC response or null
      try {
        await handle(payload, makeCtx());
      } catch (e) {
        assert.fail(`handle() threw: ${e?.constructor?.name}: ${e?.message}`);
      }
    }),
    { numRuns: 300 }
  );
});

test('property: mcp.handle on valid tools/call always returns content array', async () => {
  const toolNames = fc.constantFrom('read_room', 'get_sensor_state');
  await fc.assert(
    fc.asyncProperty(toolNames, async (name) => {
      const req = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } };
      const res = await handle(req, makeCtx());
      assert.ok(res.result, 'should have result');
      assert.ok(Array.isArray(res.result.content), 'content should be array');
      assert.equal(res.result.content[0].type, 'text');
      assert.equal(typeof res.result.isError, 'boolean');
    }),
    { numRuns: 20 }
  );
});
