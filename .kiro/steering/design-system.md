---
inclusion: fileMatch
fileMatchPattern: "public/**"
---
# Design system: "the laboratory at night"

Spooky, but calm and usable at 3 a.m. Think a Victorian lab notebook under a work lamp, not a neon rave.

- Surfaces: matte charcoal `#121417`, panels `#1a1d21`, raised `#22262b`. No gradients except a faint lamp glow at the top of the page.
- Ink: bone `#e8e2d4`, muted `#9a968c`.
- Accents: galvanic green `#8fbf8a` (alive / approved), amber `#d6a14a` (warning / pending), blood `#c0574b` (critical / denied). **No purple, no neon.**
- Stitches: sources are joined by dashed "suture" lines (`border: 1px dashed`), and each source has a small coloured tab so you can read the timeline by colour.
- Type: system UI for text, `ui-monospace` for payloads and endpoints. 14–15 px base.
- Motion: one moment only. When a human approves an action, a short lightning flash crosses the header and the line "It's alive." appears. Respect `prefers-reduced-motion`.
- Every interactive element is keyboard reachable, has a visible focus ring, and meets WCAG AA contrast.
