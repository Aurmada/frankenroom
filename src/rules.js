// Threshold-based anomaly detection with hysteresis over signal events.
// Pure functions – no I/O.
// Alarms state is kept in rooms.sim.alarms (a plain object keyed by sensor name).

import { makeEvent } from './event.js';

// ---------- Thresholds ----------
// Each rule: { sensor, test(value) -> severity|null, clearTest(value) -> boolean, kind }
const RULES = [
  {
    // freezer.temp warn: > -70 °C
    sensor: 'freezer.temp',
    severity: 'warn',
    test:      (v) => typeof v === 'number' && v > -70 && v <= -60,
    clearTest: (v) => typeof v === 'number' && v <= -72, // 2 °C hysteresis band
  },
  {
    // freezer.temp critical: > -60 °C
    sensor: 'freezer.temp',
    severity: 'critical',
    test:      (v) => typeof v === 'number' && v > -60,
    clearTest: (v) => typeof v === 'number' && v <= -62, // 2 °C hysteresis band
  },
  {
    // door.open warn: value == 1
    sensor: 'door.open',
    severity: 'warn',
    test:      (v) => v === 1 || v === true,
    clearTest: (v) => v === 0 || v === false,
  },
  {
    // compressor.load warn: >= 0.98
    sensor: 'compressor.load',
    severity: 'warn',
    test:      (v) => typeof v === 'number' && v >= 0.98,
    clearTest: (v) => typeof v === 'number' && v < 0.95, // 3% hysteresis band
  },
];

/**
 * Process an array of signal events and return anomaly events where thresholds
 * are crossed, respecting hysteresis (never two consecutive anomalies for the
 * same sensor+severity without a recovery event between them).
 *
 * @param {object[]} signalEvents - RoomEvent[] with kind:'signal'
 * @param {object}   alarms       - mutable alarm state { [sensor:severity]: 'active'|'clear' }
 * @param {string}   room
 * @returns {object[]} anomaly RoomEvent[]
 */
export function detectAnomalies(signalEvents, alarms, room) {
  const anomalies = [];

  for (const event of signalEvents) {
    if (event.kind !== 'signal') continue;
    const { name, value } = event.data ?? {};
    if (name === undefined || value === undefined) continue;

    for (const rule of RULES) {
      // Only look at rules for this sensor name.
      // The sensor name in data.name may be fully qualified (e.g. 'urn:dev:freezer-07:freezer.temp').
      // Match if the name ends with the rule sensor.
      if (!name.endsWith(rule.sensor)) continue;

      const alarmKey = `${name}:${rule.severity}`;
      const isActive = alarms[alarmKey] === 'active';

      if (!isActive && rule.test(value)) {
        // Threshold crossed → emit anomaly, mark alarm active.
        alarms[alarmKey] = 'active';
        anomalies.push(
          makeEvent({
            room,
            source: 'sensor',
            kind: 'anomaly',
            ts: event.ts,
            actor: event.actor ?? 'sensor',
            body: `${name} crossed ${rule.severity} threshold (value: ${formatValue(value)})`,
            data: {
              sensor: name,
              value,
              severity: rule.severity,
              threshold: rule.sensor,
            },
          })
        );
      } else if (isActive && rule.clearTest(value)) {
        // Returned to normal → mark alarm cleared (no event, just hysteresis state).
        alarms[alarmKey] = 'clear';
      }
    }
  }

  return anomalies;
}

function formatValue(v) {
  if (typeof v === 'number') return v.toFixed(2);
  return String(v);
}
