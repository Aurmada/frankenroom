// A2A stitch: agent card + message/send -> agent events.
// Pure protocol handling; side effects injected via ctx.
// ctx: { readEvents(limit), postMessage({source,actor,body}), getDevice(), propose({...}), roomUrl }

import { StitchError } from '../event.js';

const PROTOCOL_VERSION = '0.3';

// ---------- Agent card ----------
/**
 * Build the A2A AgentCard for the given room.
 * @param {string} roomUrl  - Full URL of the room REST base (e.g. https://frankenroom.pages.dev/api/rooms/lab)
 * @returns {object}
 */
export function agentCard(roomUrl) {
  // The A2A url must be the JSON-RPC endpoint (message/send target)
  const a2aUrl = `${roomUrl}/a2a`;
  return {
    protocolVersion: PROTOCOL_VERSION,
    name: 'Frankenroom',
    description:
      'A live shared room stitching humans, AI agents (MCP, A2A), enterprise tickets and IoT sensors. ' +
      'Frankenroom — a Rooms by Aurmada experiment.',
    url: a2aUrl,
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
    },
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    skills: [
      {
        id: 'read_room',
        name: 'Read Room',
        description: 'Read the last N events from the shared room timeline.',
        tags: ['room', 'events', 'read'],
        examples: ['What is happening in the room?', 'Show me the last 10 events.'],
      },
      {
        id: 'post_message',
        name: 'Post Message',
        description: 'Post a message into the room as an A2A agent.',
        tags: ['room', 'message', 'write'],
        examples: ['Post: Inspection complete.'],
      },
      {
        id: 'propose_action',
        name: 'Propose Action',
        description: 'Propose a device command or ticket action for a human to approve.',
        tags: ['room', 'proposal', 'action'],
        examples: ['Propose closing the freezer door.'],
      },
    ],
  };
}

// ---------- JSON-RPC helpers ----------
function okTask(id, task) {
  return { jsonrpc: '2.0', id: id ?? null, result: task };
}

function errRpc(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

const E_PARSE   = -32700;
const E_INVALID = -32600;
const E_METHOD  = -32601;
const E_PARAMS  = -32602;

// ---------- message/send ----------
async function handleMessageSend(id, params, ctx) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return errRpc(id, E_PARAMS, 'Invalid params: params must be an object');
  }

  // Extract text parts from the A2A message
  const message = params.message ?? params;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const textParts = parts
    .filter((p) => p && p.kind === 'text' && typeof p.text === 'string')
    .map((p) => p.text);

  if (textParts.length === 0) {
    return errRpc(id, E_PARAMS, 'Invalid params: message must contain at least one text part');
  }

  const body = textParts.join('\n');
  const actor = typeof message.role === 'string' ? message.role : 'a2a-agent';
  const contextId = params.contextId ?? params.context_id ?? null;
  const taskId = params.id ?? `a2a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Post message into the room
  await ctx.postMessage({ source: 'a2a', actor, body });

  // Build a summary of current room state
  const events = await ctx.readEvents(10);
  const device = await ctx.getDevice();

  const summary = buildSummary(events, device);

  const task = {
    id: taskId,
    contextId: contextId ?? taskId,
    kind: 'task',
    status: {
      state: 'completed',
      message: {
        role: 'agent',
        parts: [{ kind: 'text', text: summary }],
      },
    },
    artifacts: [
      {
        artifactId: `${taskId}-summary`,
        name: 'room-summary',
        parts: [{ kind: 'text', text: summary }],
      },
    ],
  };

  return okTask(id, task);
}

function buildSummary(events, device) {
  const lines = [];
  if (device) {
    lines.push(
      `Device state: temp=${device.temp !== undefined ? device.temp.toFixed(2) + ' °C' : 'unknown'}, ` +
      `door=${device.door ? 'open' : 'closed'}, ` +
      `load=${device.load !== undefined ? (device.load * 100).toFixed(0) + '%' : 'unknown'}, ` +
      `fault=${device.fault ?? 'none'}.`
    );
  }
  if (Array.isArray(events) && events.length > 0) {
    lines.push(`Last ${events.length} events:`);
    for (const e of events.slice(-5)) {
      lines.push(`  [${e.source}/${e.kind}] ${e.actor}: ${e.body}`);
    }
  } else {
    lines.push('No recent events.');
  }
  return lines.join('\n');
}

/**
 * Handle an A2A JSON-RPC request.
 * Supported method: message/send
 *
 * @param {unknown} body  - Parsed JSON body.
 * @param {object}  ctx   - Side-effect context.
 * @returns {Promise<object>} JSON-RPC response object.
 */
export async function handle(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errRpc(null, E_INVALID, 'Invalid Request');
  }
  if (body.jsonrpc !== '2.0') {
    return errRpc(body.id ?? null, E_INVALID, 'Invalid Request: jsonrpc must be "2.0"');
  }
  if (typeof body.method !== 'string') {
    return errRpc(body.id ?? null, E_INVALID, 'Invalid Request: method must be a string');
  }

  const id = body.id ?? null;
  const method = body.method;
  const params = body.params ?? {};

  switch (method) {
    case 'message/send':
      return handleMessageSend(id, params, ctx);

    default:
      return errRpc(id, E_METHOD, `Method not found: ${method}`);
  }
}
