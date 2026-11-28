---
inclusion: always
---
# Repository structure

```
.kiro/                 Kiro specs, steering, hooks, custom agents, MCP settings (never gitignored)
src/
  event.js             RoomEvent schema, validate(), sanitize()
  stitches/
    senml.js           RFC 8428 SenML  -> signal events
    tickets.js         Jira / ServiceNow / PagerDuty webhooks -> ticket events
    mcp.js             MCP JSON-RPC 2.0 (initialize, tools/list, tools/call)
    a2a.js             A2A agent card + message/send -> agent events
  sim.js               deterministic cold-room simulator (physics of a -80 °C freezer)
  rules.js             thresholds + anomaly detection over signal events
  warden.js            prompt building, model call, JSON parsing, rule fallback
  engine.js            rooms, append(), proposals, decisions, actuation
functions/api/[[route]].js   single router for every HTTP endpoint
public/                index.html, app.js, styles.css (the room UI)
migrations/            D1 schema
fixtures/              real-world sample payloads for each stitch
test/                  unit + property-based tests
```

Naming: events use `source` in {human, agent, mcp, a2a, ticket, sensor, warden, system} and `kind` in {message, signal, anomaly, ticket, proposal, decision, action}.
