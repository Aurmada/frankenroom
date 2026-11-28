// Concurrency: rooms.sim writes are compare-and-swap (spec frankenroom-core Req 7).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureRoom, tick, injectFaultInRoom, SCHEMA_SQL } from '../src/engine.js';

function makeDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_SQL);
  const db = {
    raw,
    hook: null, // optional async fn(sql) run before an UPDATE rooms SET sim
    all: async (sql, ...p) => raw.prepare(sql).all(...p),
    first: async (sql, ...p) => raw.prepare(sql).get(...p) ?? null,
    run: async (sql, ...p) => { raw.prepare(sql).run(...p); },
    runMeta: async (sql, ...p) => {
      if (db.hook && /^UPDATE rooms SET sim/.test(sql)) { const h = db.hook; db.hook = null; await h(sql); }
      const r = raw.prepare(sql).run(...p);
      return { changes: r.changes ?? 0 };
    },
  };
  return db;
}
const signalCount = (db, room) =>
  db.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE room = ? AND kind = 'signal'").get(room).n;
const sim = (db, room) => JSON.parse(db.raw.prepare('SELECT sim FROM rooms WHERE id = ?').get(room).sim);

describe('concurrency — compare-and-swap sim writes', () => {
  test('a fault injected between tick read and tick write survives', async () => {
    const db = makeDb();
    await ensureRoom(db, 'cas-room');
    db.raw.prepare('UPDATE rooms SET last_tick = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 5, 'cas-room');
    // The fault lands right before the tick's UPDATE (after its SELECT).
    db.hook = async () => { await injectFaultInRoom(db, 'cas-room', 'door_ajar'); };
    const r = await tick(db, 'cas-room', null);
    assert.equal(r.ticked, true);
    const s = sim(db, 'cas-room');
    assert.equal(s.fault, 'door_ajar');
    assert.equal(s.door, 1);
  });

  test('two concurrent ticks produce exactly one set of signal events', async () => {
    const db = makeDb();
    await ensureRoom(db, 'two-tabs');
    db.raw.prepare('UPDATE rooms SET last_tick = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 5, 'two-tabs');
    const before = signalCount(db, 'two-tabs');
    // Second tab's tick runs in the gap of the first tab's tick.
    let inner;
    db.hook = async () => { inner = await tick(db, 'two-tabs', null); };
    const outer = await tick(db, 'two-tabs', null);
    const ticked = [outer.ticked, inner.ticked].filter(Boolean).length;
    assert.equal(ticked, 1);
    assert.equal(signalCount(db, 'two-tabs') - before, 4); // temp, door, load, power
  });
});
