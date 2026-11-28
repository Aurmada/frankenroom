// Enterprise ticket webhooks (Jira Cloud, ServiceNow, PagerDuty v3) -> ticket RoomEvents.
// Pure function: (body, {room}) -> RoomEvent[]. No I/O.

import { makeEvent, StitchError } from '../event.js';

// ---------- Jira Cloud ----------
// webhookEvent: "jira:issue_created" | "jira:issue_updated"
function isJira(body) {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof body.webhookEvent === 'string' &&
    (body.webhookEvent === 'jira:issue_created' || body.webhookEvent === 'jira:issue_updated') &&
    body.issue && typeof body.issue === 'object'
  );
}

function parseJira(body, room) {
  const issue = body.issue;
  const key = issue.key ?? issue.id ?? 'UNKNOWN';
  const summary = issue.fields?.summary ?? '';
  const priority = issue.fields?.priority?.name ?? 'Unknown';
  const status = issue.fields?.status?.name ?? 'Unknown';
  const url = body.issue?.self ?? null;
  const actor = `Jira/${key}`;
  const summary60 = summary.length > 60 ? summary.slice(0, 57) + '...' : summary;
  const eventType = body.webhookEvent === 'jira:issue_created' ? 'created' : 'updated';
  return [
    makeEvent({
      room,
      source: 'ticket',
      kind: 'ticket',
      ts: Date.now(),
      actor,
      body: `[Jira ${eventType}] ${key}: ${summary60} (${priority} / ${status})`,
      data: { system: 'jira', key, summary, priority, status, url },
    }),
  ];
}

// ---------- ServiceNow ----------
function isServiceNow(body) {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof body.number === 'string' &&
    typeof body.short_description === 'string'
  );
}

function parseServiceNow(body, room) {
  const key = body.number;
  const summary = body.short_description ?? '';
  const priority = String(body.priority ?? '3');
  const status = body.state ?? body.status ?? 'Unknown';
  const url = body.url ?? null;
  const actor = `ServiceNow/${key}`;
  const summary60 = summary.length > 60 ? summary.slice(0, 57) + '...' : summary;
  return [
    makeEvent({
      room,
      source: 'ticket',
      kind: 'ticket',
      ts: Date.now(),
      actor,
      body: `[ServiceNow] ${key}: ${summary60} (priority ${priority} / ${status})`,
      data: { system: 'servicenow', key, summary, priority, status, url },
    }),
  ];
}

// ---------- PagerDuty v3 ----------
function isPagerDuty(body) {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof body.event?.event_type === 'string' &&
    body.event.event_type.startsWith('incident.')
  );
}

function parsePagerDuty(body, room) {
  const ev = body.event;
  const inc = ev.data ?? {};
  const key = inc.id ?? inc.incident_number ?? 'PD-?';
  const summary = inc.title ?? inc.summary ?? '';
  const priority = inc.priority?.name ?? 'Unknown';
  const status = inc.status ?? 'Unknown';
  const url = inc.html_url ?? null;
  const actor = `PagerDuty/${key}`;
  const summary60 = summary.length > 60 ? summary.slice(0, 57) + '...' : summary;
  return [
    makeEvent({
      room,
      source: 'ticket',
      kind: 'ticket',
      ts: Date.now(),
      actor,
      body: `[PagerDuty ${ev.event_type}] ${key}: ${summary60} (${priority} / ${status})`,
      data: { system: 'pagerduty', key, summary, priority, status, url },
    }),
  ];
}

const SUPPORTED_SHAPES = 'Jira Cloud (webhookEvent jira:issue_created|jira:issue_updated), ServiceNow (number + short_description), PagerDuty v3 (event.event_type incident.*)';

/**
 * Parse an enterprise ticket webhook payload into ticket events.
 * Autodetects the source shape; throws StitchError if unrecognised.
 */
export function parse(body, { room } = {}) {
  if (typeof room !== 'string' || room.trim() === '') {
    throw new StitchError('room is required');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new StitchError(`Unrecognised ticket payload shape; supported: ${SUPPORTED_SHAPES}`);
  }
  if (isJira(body)) return parseJira(body, room);
  if (isPagerDuty(body)) return parsePagerDuty(body, room);
  if (isServiceNow(body)) return parseServiceNow(body, room);
  throw new StitchError(`Unrecognised ticket payload shape; supported: ${SUPPORTED_SHAPES}`);
}
