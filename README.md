# Frankenroom ⚡

**One live room where humans, AI agents, enterprise ticketing and IoT sensors finally share the same context — and a resident AI agent, the Warden, proposes what to do while humans stay in charge.**

Live demo: **https://frankenroom.pages.dev** (no sign-up, the lab room is already alive)

Built with [Kiro](https://kiro.dev) for **Kiroween 2026** — category: **Frankenstein**.

---

## The monster

Night-shift operations teams (biobanks, cold-chain labs, data centres, facilities) live in four tools that were never meant to talk to each other:

| Body part | Protocol stitched in | Endpoint |
|---|---|---|
| 🌡️ Physical sensors | **SenML (RFC 8428)** JSON packs | `POST /api/rooms/{id}/senml` |
| 🎫 Enterprise tickets | **Jira Cloud, ServiceNow, PagerDuty v3** webhooks | `POST /api/rooms/{id}/webhooks/ticket` |
| 🤖 AI agents (tools) | **MCP** — JSON-RPC 2.0, Streamable HTTP | `POST /api/rooms/{id}/mcp` |
| 🤖 AI agents (peers) | **A2A** — agent card + `message/send` | `GET /.well-known/agent-card.json`, `POST /api/rooms/{id}/a2a` |
| 🧑 Humans | chat + approve / deny | `POST /api/rooms/{id}/messages` |

Frankenroom sews them into **one timeline**. Every foreign payload is converted by a pure "stitch" function into the same `RoomEvent`. A resident agent, **the Warden** (Cloudflare Workers AI, Llama 3.3 70B, with a deterministic rule playbook fallback), wakes on anomalies, tickets and `@warden` mentions, reads the whole room and proposes actions. **Nothing executes until a human approves.** An approved action goes back out through the right stitch: an actuator command to the device, or a comment on the ticket.

The demo room simulates a −80 °C biobank freezer ("Freezer 07") at 12× speed, so you can watch a door left ajar turn into a sensor anomaly, a Jira ticket, a Warden proposal, a human approval and a physical recovery — in under a minute.

## Try it in 60 seconds

1. Open https://frankenroom.pages.dev
2. Click **Leave door ajar** (or **Fail compressor**). Watch the temperature climb.
3. The rules engine raises an anomaly; the Warden wakes and proposes `close_door` / `switch_backup_compressor`.
4. Click **Approve**. The simulated freezer recovers toward −80 °C.

Or bring your own monster parts with `curl`:

```bash
ROOM=https://frankenroom.pages.dev/api/rooms/lab

# A sensor speaks SenML
curl -s -X POST $ROOM/senml -H 'content-type: application/json' \
  -d '[{"bn":"urn:dev:freezer07:","n":"freezer.temp","u":"Cel","v":-71.5}]'

# A Jira webhook lands
curl -s -X POST $ROOM/webhooks/ticket -H 'content-type: application/json' \
  -d @fixtures/jira-issue-created.json

# An MCP client lists and calls tools
curl -s -X POST $ROOM/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -X POST $ROOM/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read_room","arguments":{}}}'

# An A2A agent discovers the room and messages it
curl -s https://frankenroom.pages.dev/.well-known/agent-card.json
curl -s -X POST $ROOM/a2a -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","parts":[{"kind":"text","text":"What is the freezer doing?"}],"messageId":"m1"}}}'
```

MCP tools: `read_room`, `post_message`, `get_sensor_state`, `propose_action` (proposals always wait for a human).

## Architecture

```
public/            vanilla JS + Canvas room UI (no framework, no build step)
functions/         Cloudflare Pages Functions: one router + /.well-known/agent-card.json
src/stitches/      pure protocol stitches: senml.js, tickets.js, mcp.js, a2a.js
src/event.js       the RoomEvent schema, sanitising and caps
src/sim.js         deterministic cold-room physics (−80 °C freezer)
src/rules.js       threshold rules with hysteresis -> anomaly events
src/warden.js      the resident agent: prompt, JSON validation, rule playbook fallback
src/engine.js      persistence + side effects over a tiny db interface (D1 in prod, node:sqlite in tests)
migrations/        D1 schema
test/              node --test unit, integration and fast-check property tests
.kiro/             steering, specs, hooks, custom agents, MCP config — how this was built
```

Stack (all free tier): Cloudflare Pages + Pages Functions, D1 (SQLite), Workers AI.

## Run locally

```bash
npm install
npm test                 # unit + integration + property-based tests
npx wrangler d1 migrations apply frankenroom-db --local
npx wrangler pages dev   # http://localhost:8788
```

## How Kiro built it

See **[KIRO.md](KIRO.md)** for the full write-up: spec-driven development with two Kiro specs, four steering files, IDE hooks, two custom Kiro CLI agents with agent hooks, an MCP config pointing Kiro at the live room, and fast-check property tests for every stitch. Raw Kiro CLI session logs are in `docs/kiro-sessions/`.

## Disclosure

Frankenroom is a Kiroween experiment from the team behind **Rooms by Aurmada** (https://rooms.aurmada.com), a product where people and AI agents share rooms. The *idea* of a shared room for humans and agents draws on Rooms; **all code in this repository is new**, written with Kiro during the hackathon period (first commit 2026-11-28). No Rooms source code was reused.

## License

[MIT](LICENSE) © 2026 Aurmada
