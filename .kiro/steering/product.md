---
inclusion: always
---
# Product: Frankenroom

Frankenroom is one live room where five things that were never meant to talk to each other share a single context:

1. **Humans** typing in the room.
2. **AI agents** joining over **MCP** (JSON-RPC 2.0 tools) and **A2A** (agent card + `message/send`).
3. **Enterprise systems** pushing **ticket webhooks** (Jira Cloud, ServiceNow, PagerDuty v3 shapes).
4. **Physical signals**: IoT sensor streams in **SenML (RFC 8428)**.
5. A resident AI agent, **the Warden**, that reads all of the above and proposes actions.

The Warden never acts alone. Every action it proposes waits for a human to approve or deny it in the room. An approved action goes back out through the right stitch: an actuator command to the device, an outbound ticket comment to the enterprise system.

## Who it is for
Operations teams on the night shift: cold-chain and biobank labs, facilities, data centres, field service. Today they juggle a sensor dashboard, a ticketing tool, a chat app and now AI agents, and nobody sees the whole picture at 3 a.m.

## Product rules
- One room, one timeline. Every source becomes the same `RoomEvent`; nothing gets its own silo.
- Humans approve. No agent, internal or external, may execute an action without a human decision recorded in the room.
- Every stitch is a real, documented protocol a judge can call with `curl`. No fake buttons.
- Demo must work with zero setup: open the URL, the lab room is alive.
- Brand: "Frankenroom — a Rooms by Aurmada experiment". Contact team@aurmada.com. Never name individuals or other companies in the product.
