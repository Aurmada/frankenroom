// Tests for /.well-known/agent-card.json (Pages Function)
// Verifies the global card points at the "lab" room JSON-RPC endpoint.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { onRequest } from '../functions/.well-known/agent-card.json.js';

const ORIGIN = 'https://frankenroom.example.com';

function makeContext(method = 'GET') {
  return {
    request: new Request(`${ORIGIN}/.well-known/agent-card.json`, { method }),
  };
}

describe('/.well-known/agent-card.json', () => {
  test('serves the lab room card with the A2A JSON-RPC url', async () => {
    const res = await onRequest(makeContext('GET'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');

    const card = await res.json();
    assert.equal(card.protocolVersion, '0.3');
    assert.equal(card.name, 'Frankenroom');
    // The url must be the JSON-RPC endpoint of the lab room, not the REST base.
    assert.equal(card.url, `${ORIGIN}/api/rooms/lab/a2a`);
    assert.ok(Array.isArray(card.skills));
    assert.ok(card.skills.length >= 1);
  });

  test('answers OPTIONS preflight with 204 and CORS headers', async () => {
    const res = await onRequest(makeContext('OPTIONS'));
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });

  test('rejects non-GET methods with 405', async () => {
    const res = await onRequest(makeContext('POST'));
    assert.equal(res.status, 405);
  });
});
