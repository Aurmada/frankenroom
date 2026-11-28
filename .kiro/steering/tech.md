---
inclusion: always
---
# Tech steering

## Stack (free tier only)
- Cloudflare Pages (static `public/`) + Pages Functions (`functions/`) for every HTTP endpoint.
- Cloudflare D1 (SQLite) for rooms, events, proposals and device state.
- Cloudflare Workers AI for the Warden (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), with a deterministic rule-based fallback so the room never stalls when the model is slow or the free quota is spent.
- Plain ES modules, no framework, no build step. Vanilla JS + Canvas in the browser.
- Node 22 built-in test runner (`node --test`) + `fast-check` for property-based tests. In-memory `node:sqlite` stands in for D1 in tests.

## Code rules
- All protocol parsing lives in `src/stitches/*.js` as **pure functions**: `(foreignPayload) -> RoomEvent[]`. No I/O inside a stitch.
- `src/engine.js` owns persistence and side effects through a tiny `db` interface (`all`, `first`, `run`) so the same code runs on D1 and `node:sqlite`.
- Every stitch must reject malformed input with a typed `StitchError` (HTTP 400), never throw a raw exception or write a partial event.
- Normalised events are capped: `body` ≤ 500 chars, `data` JSON ≤ 4 KB. Strip HTML from all inbound text.
- JSON-RPC errors follow the spec codes: -32700 parse, -32600 invalid request, -32601 method not found, -32602 invalid params.
- Every new stitch ships with a fixture in `fixtures/` and a property test proving: never throws on arbitrary JSON, output always validates against the RoomEvent schema.
- No secrets in the repo. Bindings are declared in `wrangler.toml`; nothing else is needed to run.
