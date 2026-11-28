// Serve the global A2A agent card at /.well-known/agent-card.json
// Points to the canonical "lab" room A2A endpoint.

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

  const url = new URL(request.url);
  const roomUrl = `${url.origin}/api/rooms/lab`;
  const card = agentCard(roomUrl);

  return new Response(JSON.stringify(card), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS,
    },
  });
}
