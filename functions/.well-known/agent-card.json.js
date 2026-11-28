// Serve the global A2A agent card at /.well-known/agent-card.json
// Points to the default "lab" room JSON-RPC endpoint.
// Per-room cards are served from /api/rooms/:id/a2a/agent-card.json.

import { agentCard } from '../../src/stitches/a2a.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
  }

  const url = new URL(request.url);
  const roomUrl = `${url.origin}/api/rooms/lab`;
  const card = agentCard(roomUrl);

  return new Response(JSON.stringify(card, null, 2), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}
