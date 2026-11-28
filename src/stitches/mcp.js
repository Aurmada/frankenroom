// MCP JSON-RPC 2.0 stitch (2025-06-18 protocol).
// Pure protocol handling; side effects are injected via ctx.
// ctx: { readEvents(limit), postMessage({source,actor,body}), getDevice(), propose({...}) }

import { StitchError } from '../event.js';

const PROTOCOL_VERSION = '2025-06-18';

const SERVER_INFO = { name: 'frankenroom', version: '1.0.0' };

// ---------- Tool definitions ----------
const TOOLS = [
  {
    name: 'read_room',
    description: 'Read recent events from the Frankenroom timeline.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max events to return (default 20, max 50).' },
      },
      required: [],
    },
  },
  {
    name: 'post_message',
    description: 'Post a message into the room as an MCP agent.',
    inputSchema: {
      type: 'object',
      properties: {
        actor: { type: 'string', description: 'Agent identity (display name).' },
        body:  { type: 'string', description: 'Message text.' },
      },
      required: ['actor', 'body'],
    },
  },
  {
    name: 'get_sensor_state',
    description: 'Get the current device/sensor state for the room.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'propose_action',
    description: 'Propose an action for a human to approve. The action is NOT executed immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        action:    { type: 'string', description: 'One of: close_door, boost_compressor, switch_backup_compressor, comment_ticket, page_on_call.' },
        target:    { type: 'string', description: 'Target device or ticket identifier.' },
        params:    { type: 'object', description: 'Action parameters.' },
        rationale: { type: 'string', description: 'Why this action is proposed.' },
        actor:     { type: 'string', description: 'Proposing agent identity.' },
      },
      required: ['action', 'rationale'],
    },
  },
];

// ---------- JSON-RPC error codes ----------
const E_PARSE    = -32700;
const E_INVALID  = -32600;
const E_METHOD   = -32601;
const E_PARAMS   = -32602;

function ok(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function err(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

// ---------- Single-request handler ----------
async function handleOne(req, ctx) {
  // Basic JSON-RPC validation
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return err(null, E_INVALID, 'Invalid Request');
  }
  if (req.jsonrpc !== '2.0') {
    return err(req.id ?? null, E_INVALID, 'Invalid Request: jsonrpc must be "2.0"');
  }
  if (typeof req.method !== 'string') {
    return err(req.id ?? null, E_INVALID, 'Invalid Request: method must be a string');
  }

  const id = req.id ?? null;
  const method = req.method;
  const params = req.params ?? {};

  // Notifications (no id) return null (no response)
  const isNotification = req.id === undefined;

  switch (method) {
    case 'initialize': {
      const result = {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
      return isNotification ? null : ok(id, result);
    }

    case 'notifications/initialized': {
      // Notification – no response
      return null;
    }

    case 'tools/list': {
      const result = { tools: TOOLS };
      return isNotification ? null : ok(id, result);
    }

    case 'tools/call': {
      if (typeof params.name !== 'string') {
        return err(id, E_PARAMS, 'Invalid params: name is required');
      }
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) {
        return err(id, E_METHOD, `Method not found: tool ${JSON.stringify(params.name)} does not exist`);
      }
      const args = params.arguments ?? {};
      try {
        const text = await callTool(params.name, args, ctx);
        return isNotification ? null : ok(id, { content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return isNotification ? null : ok(id, { content: [{ type: 'text', text: msg }], isError: true });
      }
    }

    default:
      return err(id, E_METHOD, `Method not found: ${method}`);
  }
}

// ---------- Tool implementations (via ctx) ----------
async function callTool(name, args, ctx) {
  switch (name) {
    case 'read_room': {
      const limit = Math.min(50, Math.max(1, typeof args.limit === 'number' ? args.limit : 20));
      const events = await ctx.readEvents(limit);
      return JSON.stringify(events, null, 2);
    }

    case 'post_message': {
      if (typeof args.actor !== 'string' || !args.actor.trim()) {
        throw new StitchError('actor is required');
      }
      if (typeof args.body !== 'string' || !args.body.trim()) {
        throw new StitchError('body is required');
      }
      const event = await ctx.postMessage({ source: 'mcp', actor: args.actor, body: args.body });
      return JSON.stringify(event, null, 2);
    }

    case 'get_sensor_state': {
      const device = await ctx.getDevice();
      return JSON.stringify(device, null, 2);
    }

    case 'propose_action': {
      if (typeof args.action !== 'string' || !args.action.trim()) {
        throw new StitchError('action is required');
      }
      if (typeof args.rationale !== 'string' || !args.rationale.trim()) {
        throw new StitchError('rationale is required');
      }
      const proposal = await ctx.propose({
        by_source: 'mcp',
        by_actor:  args.actor ?? 'mcp-agent',
        action:    args.action,
        target:    args.target ?? null,
        params:    args.params ?? {},
        rationale: args.rationale,
      });
      return JSON.stringify(proposal, null, 2);
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Handle a parsed MCP request (object or array – batch supported).
 * Returns a JSON-serialisable response object/array, or null for pure notifications.
 *
 * @param {unknown} body   - Parsed JSON body from the HTTP request.
 * @param {object}  ctx    - Side-effect context (readEvents, postMessage, getDevice, propose).
 * @returns {Promise<object|object[]|null>}
 */
export async function handle(body, ctx) {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return err(null, E_INVALID, 'Invalid Request: empty batch');
    }
    // Batch: process all, filter out nulls (notifications), return array
    const results = await Promise.all(body.map((req) => handleOne(req, ctx)));
    const responses = results.filter((r) => r !== null);
    return responses.length === 0 ? null : responses;
  }
  return handleOne(body, ctx);
}
