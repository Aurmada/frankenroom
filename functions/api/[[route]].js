// Cloudflare Pages Functions single router for all Frankenroom HTTP endpoints.
// export async function onRequest(context) { const { request, env, params } = context; }

import {
  ensureRoom,
  getRoom,
  getEvents,
  append,
  propose,
  getPendingProposals,
  getProposal,
  decide,
  tick,
  injectFaultInRoom,
  getCounts,
  deviceSummary,
  SCHEMA_SQL,
} from '../../src/engine.js';
import { StitchError } from '../../src/event.js';
import { parse as parseSenML } from '../../src/stitches/senml.js';
import { parse as parseTicket } from '../../src/stitches/tickets.js';
import { handle as handleMCP } from '../../src/stitches/mcp.js';
import { handle as handleA2A, agentCard } from '../../src/stitches/a2a.js';
import { think, ALLOWED_ACTIONS } from '../../src/warden.js';

// ── D1 → {all, first, run} adapter ───────────────────────────────────────────

function wrapD1(D1) {
  return {
    all: async (sql, ...params) => {
      const stmt = D1.prepare(sql);
      const bound = params.length ? stmt.bind(...params) : stmt;
      const result = await bound.all();
      return result.results ?? [];
    },
    first: async (sql, ...params) => {
      const stmt = D1.prepare(sql);
      const bound = params.length ? stmt.bind(...params) : stmt;
      return await bound.first() ?? null;
    },
    run: async (sql, ...params) => {
      const stmt = D1.prepare(sql);
      const bound = params.length ? stmt.bind(...params) : stmt;
      await bound.run();
    },
    runMeta: async (sql, ...params) => {
      const stmt = D1.prepare(sql);
      const bound = params.length ? stmt.bind(...params) : stmt;
      const result = await bound.run();
      return { changes: result.meta?.changes ?? 0 };
    },
  };
}

// ── Warden integration ────────────────────────────────────────────────────────

function makeWardenThink(env) {
  return async (db, roomId) => {
    // Read last 30 events and device state
    const allEvents = await db.all(
      'SELECT * FROM events WHERE room = ? ORDER BY id DESC LIMIT 30',
      roomId,
    );
    const events = allEvents.reverse().map(rowToEvent);

    const roomRow = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
    let sim = {};
    try { sim = JSON.parse(roomRow?.sim ?? '{}'); } catch {}
    const device = deviceSummary(sim);

    // Collect pending action names to avoid duplicates
    const pendingRows = await db.all(
      "SELECT action FROM proposals WHERE room = ? AND status = 'pending'",
      roomId,
    );
    const pendingActions = new Set(pendingRows.map((r) => r.action));

    // Build model adapter for Workers AI
    let modelFn = null;
    if (env?.AI) {
      modelFn = async (messages) => {
        const result = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
          messages,
          max_tokens: 300,
          response_format: { type: 'json_object' },
        });
        // Workers AI with response_format: json_object may return:
        //   - result.response as a pre-parsed object (most common)
        //   - result.response as a string
        //   - result.choices[0].message.content as a string (OpenAI-compat format)
        // parseWardenJSON accepts an object directly, so pass it through without coercing.
        if (result?.response !== undefined && result.response !== null) {
          return result.response; // may be object or string — both handled by parseWardenJSON
        }
        const content = result?.choices?.[0]?.message?.content;
        if (content !== undefined && content !== null) return content;
        // Last resort: stringify the whole result
        return JSON.stringify(result) ?? '';
      };
    }

    const { say, proposals, used, error } = await think({
      events,
      device,
      pendingActions,
      model: modelFn,
    });

    // Post the Warden's say as a warden/message event
    if (say) {
      await appendRaw(db, {
        room: roomId,
        source: 'warden',
        kind: 'message',
        actor: 'Warden',
        body: say,
        data: { used, error: error ?? null },
      });
    }

    // Store proposals
    for (const p of proposals) {
      await propose(db, {
        room: roomId,
        by_source: 'warden',
        by_actor: 'Warden',
        action: p.action,
        target: p.target ?? null,
        params: p.params ?? {},
        rationale: p.rationale,
      });
    }
  };
}

// Raw insert helper (needed inside makeWardenThink before the event loops back)
async function appendRaw(db, { room, source, kind, actor, body, data, ts }) {
  const { makeEvent } = await import('../../src/event.js');
  const event = makeEvent({ room, source, kind, actor, body, data, ts });
  const dataStr = typeof event.data === 'string'
    ? event.data
    : JSON.stringify(event.data);
  await db.run(
    'INSERT INTO events (room, ts, source, kind, actor, body, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    event.room, event.ts, event.source, event.kind, event.actor, event.body, dataStr,
  );
}

function rowToEvent(row) {
  if (!row) return null;
  let data;
  try { data = JSON.parse(row.data); } catch { data = {}; }
  return { id: row.id, room: row.room, ts: row.ts, source: row.source, kind: row.kind, actor: row.actor, body: row.body, data };
}

// ── CORS helpers ──────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function err(message, status = 400) {
  return json({ error: message }, status);
}

// ── Request body ──────────────────────────────────────────────────────────────

async function parseBody(request) {
  try {
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  } catch {
    throw new StitchError('Invalid JSON body', 400);
  }
}

// ── Main router ───────────────────────────────────────────────────────────────

export async function onRequest(context) {
  const { request, env } = context;

  // OPTIONS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const db = wrapD1(env.DB);

  try {
    // ── POST /api/rooms ─────────────────────────────────────────────────────
    if (path === '/api/rooms' && method === 'POST') {
      const body = await parseBody(request);
      const roomId = body.id ?? 'lab';
      const name = body.name ?? roomId;
      const room = await ensureRoom(db, roomId, name);
      const sim = JSON.parse(room.sim ?? '{}');
      return json({ ok: true, room: { id: room.id, name: room.name, created_at: room.created_at, device: deviceSummary(sim) } }, 201);
    }

    // ── GET /api/rooms/:id ──────────────────────────────────────────────────
    const roomMatch = path.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch && method === 'GET') {
      const roomId = roomMatch[1];
      const room = await ensureRoom(db, roomId);
      const sim = JSON.parse(room.sim ?? '{}');
      return json({ id: room.id, name: room.name, created_at: room.created_at, device: deviceSummary(sim) });
    }

    // ── GET /api/rooms/:id/events?after=N ───────────────────────────────────
    const eventsMatch = path.match(/^\/api\/rooms\/([^/]+)\/events$/);
    if (eventsMatch && method === 'GET') {
      const roomId = eventsMatch[1];
      await ensureRoom(db, roomId);
      const afterId = parseInt(url.searchParams.get('after') ?? '0', 10) || 0;
      const events = await getEvents(db, roomId, afterId);
      const pending = await getPendingProposals(db, roomId);
      const counts = await getCounts(db, roomId);
      const roomRow = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
      let sim = {};
      try { sim = JSON.parse(roomRow?.sim ?? '{}'); } catch {}
      const device = deviceSummary(sim);
      return json({ events, pending, device, counts });
    }

    // ── POST /api/rooms/:id/messages ────────────────────────────────────────
    const msgMatch = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
    if (msgMatch && method === 'POST') {
      const roomId = msgMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      if (!body.body || typeof body.body !== 'string') {
        return err('body is required');
      }
      const event = await append(db, {
        room:   roomId,
        source: 'human',
        kind:   'message',
        actor:  body.actor ?? 'operator',
        body:   body.body,
      }, makeWardenThink(env));
      return json({ ok: true, event });
    }

    // ── POST /api/rooms/:id/tick ────────────────────────────────────────────
    const tickMatch = path.match(/^\/api\/rooms\/([^/]+)\/tick$/);
    if (tickMatch && method === 'POST') {
      const roomId = tickMatch[1];
      await ensureRoom(db, roomId);
      const result = await tick(db, roomId, makeWardenThink(env));
      return json({ ok: true, ...result });
    }

    // ── POST /api/rooms/:id/fault ───────────────────────────────────────────
    const faultMatch = path.match(/^\/api\/rooms\/([^/]+)\/fault$/);
    if (faultMatch && method === 'POST') {
      const roomId = faultMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const faultName = body.fault;
      if (!['door_ajar', 'compressor_fail', 'clear'].includes(faultName)) {
        return err('fault must be door_ajar | compressor_fail | clear');
      }
      const device = await injectFaultInRoom(db, roomId, faultName);
      return json({ ok: true, device });
    }

    // ── POST /api/rooms/:id/senml ───────────────────────────────────────────
    const senmlMatch = path.match(/^\/api\/rooms\/([^/]+)\/senml$/);
    if (senmlMatch && method === 'POST') {
      const roomId = senmlMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const events = parseSenML(body, { room: roomId });
      for (const ev of events) {
        await append(db, ev, makeWardenThink(env));
      }
      return json({ ok: true, accepted: events.length });
    }

    // ── POST /api/rooms/:id/webhooks/ticket ─────────────────────────────────
    const ticketMatch = path.match(/^\/api\/rooms\/([^/]+)\/webhooks\/ticket$/);
    if (ticketMatch && method === 'POST') {
      const roomId = ticketMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const events = parseTicket(body, { room: roomId });
      let lastEvent = null;
      for (const ev of events) {
        lastEvent = await append(db, ev, makeWardenThink(env));
      }
      return json({ ok: true, event: lastEvent });
    }

    // ── POST /api/rooms/:id/mcp ─────────────────────────────────────────────
    const mcpMatch = path.match(/^\/api\/rooms\/([^/]+)\/mcp$/);
    if (mcpMatch && method === 'POST') {
      const roomId = mcpMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const wardenThink = makeWardenThink(env);
      const ctx = makeMcpCtx(db, roomId, wardenThink);
      const result = await handleMCP(body, ctx);
      if (result === null) return new Response(null, { status: 204, headers: CORS_HEADERS });
      return json(result);
    }

    // ── POST /api/rooms/:id/a2a ─────────────────────────────────────────────
    const a2aMatch = path.match(/^\/api\/rooms\/([^/]+)\/a2a$/);
    if (a2aMatch && method === 'POST') {
      const roomId = a2aMatch[1];
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const wardenThink = makeWardenThink(env);
      const ctx = makeA2ACtx(db, roomId, url, wardenThink);
      const result = await handleA2A(body, ctx);
      return json(result);
    }

    // ── GET /api/rooms/:id/a2a/agent-card.json ──────────────────────────────
    const a2aCardMatch = path.match(/^\/api\/rooms\/([^/]+)\/a2a\/agent-card\.json$/);
    if (a2aCardMatch && method === 'GET') {
      const roomId = a2aCardMatch[1];
      // The card's url must be the JSON-RPC endpoint itself.
      const card = agentCard(`${url.origin}/api/rooms/${roomId}/a2a`);
      return json(card);
    }

    // ── POST /api/rooms/:id/proposals/:pid/decision ─────────────────────────
    const decisionMatch = path.match(/^\/api\/rooms\/([^/]+)\/proposals\/([^/]+)\/decision$/);
    if (decisionMatch && method === 'POST') {
      const [, roomId, proposalId] = decisionMatch;
      await ensureRoom(db, roomId);
      const body = await parseBody(request);
      const { decision, by } = body;
      if (!['approve', 'deny'].includes(decision)) {
        return err('decision must be "approve" or "deny"');
      }
      const result = await decide(db, proposalId, decision, by ?? 'operator', makeWardenThink(env));
      return json({ ok: true, ...result });
    }

    return err('Not found', 404);

  } catch (e) {
    if (e instanceof StitchError) {
      return err(e.message, e.status);
    }
    console.error('[router] unhandled error', e);
    return err('Internal server error', 500);
  }
}

// ── MCP context factory ───────────────────────────────────────────────────────

function makeMcpCtx(db, roomId, wardenThink) {
  return {
    readEvents: async (limit = 20) => {
      const rows = await db.all(
        'SELECT * FROM events WHERE room = ? ORDER BY id DESC LIMIT ?',
        roomId, limit,
      );
      return rows.reverse().map(rowToEvent);
    },
    postMessage: async ({ source, actor, body }) => {
      return append(db, { room: roomId, source: source ?? 'mcp', kind: 'message', actor, body }, wardenThink);
    },
    getDevice: async () => {
      const row = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
      let sim = {};
      try { sim = JSON.parse(row?.sim ?? '{}'); } catch {}
      return deviceSummary(sim);
    },
    propose: async (p) => propose(db, { room: roomId, ...p }),
  };
}

// ── A2A context factory ───────────────────────────────────────────────────────

function makeA2ACtx(db, roomId, url, wardenThink) {
  return {
    readEvents: async (limit = 10) => {
      const rows = await db.all(
        'SELECT * FROM events WHERE room = ? ORDER BY id DESC LIMIT ?',
        roomId, limit,
      );
      return rows.reverse().map(rowToEvent);
    },
    postMessage: async ({ source, actor, body }) => {
      return append(db, { room: roomId, source: source ?? 'a2a', kind: 'message', actor, body }, wardenThink);
    },
    getDevice: async () => {
      const row = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
      let sim = {};
      try { sim = JSON.parse(row?.sim ?? '{}'); } catch {}
      return deviceSummary(sim);
    },
    propose: async (p) => propose(db, { room: roomId, ...p }),
    roomUrl: `${url.origin}/api/rooms/${roomId}`,
  };
}
