// What a host that embeds the relay in its own server needs: version access by role (or no
// versions at all), and an in-process API to inspect, drop, kick and close rooms and hear events.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createRelay } from '../server.mjs';
import { issueToken } from '../token.mjs';
import { member, op, room, tick } from './helpers.mjs';

const START = Date.parse('2026-11-30T09:00:00Z');

test('a role outside versionRoles sees no versions, gets no version document and cannot restore', async () => {
  const { r, a, done } = await room({ start: START, limits: { versionRoles: ['edit'] } });
  r.message('a', op('a', 1));
  await r.flush();
  r.message('a', { t: 'Saved', rev: 1 });
  r.message('a', { t: 'Version', rev: 1, doc: '{"v":1}' });
  await r.flush();
  await tick(20);
  const v = member('v', { role: 'view' });
  r.join(v);
  r.message('v', { t: 'Versions' });
  assert.deepEqual(v.last('VersionList'), { t: 'VersionList', versions: [] });
  r.message('v', { t: 'GetVersion', rev: 1 });
  await tick(20);
  assert.deepEqual(v.last('VersionDoc'), { t: 'VersionDoc', rev: 1, doc: null });
  // The editor still has them.
  r.message('a', { t: 'Versions' });
  assert.equal(a.last('VersionList').versions.length, 1);
  await done();
});

test('versionRoles [] keeps no versions: no VersionRequest after a save, restores refused', async () => {
  const { r, a, done } = await room({ start: START, limits: { versionRoles: [] } });
  r.message('a', op('a', 1));
  await r.flush();
  r.message('a', { t: 'Saved', rev: 1 });
  assert.equal(a.last('VersionRequest'), undefined);
  r.message('a', op('a', 2, { base: 1, kind: 'restore', cmd: 'collab.restore', params: { version: 1 } }));
  assert.equal(a.last('Refused').reason, 'That version is no longer available');
  r.message('a', { t: 'Versions' });
  assert.deepEqual(a.last('VersionList').versions, []);
  await done();
});

const SECRET = 'host-hooks-secret-0123456789';
const dir = mkdtempSync(join(tmpdir(), 'wc-hooks-'));
const events = [];
const relay = await createRelay({ secret: SECRET, dataDir: dir, port: 0, onEvent: (e) => events.push(e) });
const url = `ws://127.0.0.1:${relay.port}/relay`;
after(async () => {
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

function connect(claims, client) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const got = [];
    let closed = null;
    ws.on('message', (data) => got.push(JSON.parse(data.toString())));
    ws.on('close', (code) => (closed = code));
    ws.on('error', reject);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', token: issueToken(SECRET, { sub: 'u1', name: 'Ann', role: 'edit', ...claims }), client }));
      resolve({ ws, got, closed: () => closed, send: (m) => ws.send(JSON.stringify(m)) });
    });
  });
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await tick(10);
  }
};

test('inspect: null for an unknown document, then rev, snapshot and people', async () => {
  assert.equal(await relay.inspect('docs', 'nobody-here'), null);
  const a = await connect({ doc: 'd-inspect' }, 'ca');
  await until(() => a.got.some((m) => m.t === 'Welcome'));
  assert.deepEqual(await relay.inspect('docs', 'd-inspect'), { rev: 0, savedRev: 0, lastSaved: null, hasSnapshot: false, people: [{ client: 'ca', sub: 'u1', name: 'Ann', role: 'edit', color: 0 }] });
  a.send({ t: 'Snapshot', rev: 0, doc: '{}' });
  await until(() => events.some((e) => e.doc === 'd-inspect' && e.event === 'joined'));
  await tick(50);
  assert.equal((await relay.inspect('docs', 'd-inspect')).hasSnapshot, true);
  a.ws.close();
});

test('onEvent hears joined and left with the app and document', async () => {
  const a = await connect({ doc: 'd-events', sub: 'u9', name: 'Nine' }, 'c9');
  await until(() => events.some((e) => e.doc === 'd-events' && e.event === 'joined'));
  a.ws.close();
  await until(() => events.some((e) => e.doc === 'd-events' && e.event === 'left'));
  const joined = events.find((e) => e.doc === 'd-events' && e.event === 'joined');
  assert.deepEqual(joined, { event: 'joined', app: 'docs', doc: 'd-events', sub: 'u9', name: 'Nine', role: 'edit' });
});

test('dropRoom is refused while someone is in the room, then deletes everything', async () => {
  const a = await connect({ doc: 'd-drop' }, 'cd');
  await until(() => a.got.some((m) => m.t === 'Welcome'));
  a.send({ t: 'Snapshot', rev: 0, doc: '{"old":true}' });
  await tick(50);
  assert.equal(await relay.dropRoom('docs', 'd-drop'), false, 'someone is still here');
  a.ws.close();
  await until(() => events.some((e) => e.doc === 'd-drop' && e.event === 'left'));
  assert.equal(await relay.dropRoom('docs', 'd-drop'), true);
  assert.equal(await relay.inspect('docs', 'd-drop'), null, 'nothing left on disk');
  // The next person starts a new room and opens the document again.
  const b = await connect({ doc: 'd-drop', sub: 'u2', name: 'Bob' }, 'cb');
  await until(() => b.got.some((m) => m.t === 'Welcome'));
  assert.equal(b.got.find((m) => m.t === 'Welcome').snapshot, null);
  b.ws.close();
});

test('kick and closeAll reach a loaded room; an unknown room is 0', async () => {
  const a = await connect({ doc: 'd-kick', sub: 'k1' }, 'ck1');
  await until(() => a.got.some((m) => m.t === 'Welcome'));
  a.send({ t: 'Snapshot', rev: 0, doc: '{}' });
  const b = await connect({ doc: 'd-kick', sub: 'k2', name: 'Bea' }, 'ck2');
  await until(() => b.got.some((m) => m.t === 'Welcome'));
  assert.equal(relay.kick('docs', 'd-kick', 'k2'), 1);
  await until(() => b.closed() === 4403);
  assert.equal(relay.closeAll('docs', 'd-kick'), 1);
  await until(() => a.closed() === 4410);
  assert.equal(relay.kick('docs', 'no-such-doc', 'x'), 0);
  assert.equal(relay.closeAll('docs', 'no-such-doc'), 0);
});

test('store.remove leaves no directory behind', async () => {
  const a = await connect({ doc: 'd-files' }, 'cf');
  await until(() => a.got.some((m) => m.t === 'Welcome'));
  a.send({ t: 'Snapshot', rev: 0, doc: '{}' });
  await tick(50);
  a.ws.close();
  await until(() => events.some((e) => e.doc === 'd-files' && e.event === 'left'));
  const { createHash } = await import('node:crypto');
  const roomDir = join(dir, createHash('sha256').update('d-files').digest('hex').slice(0, 32));
  assert.equal(existsSync(roomDir), true);
  await relay.dropRoom('docs', 'd-files');
  assert.equal(existsSync(roomDir), false);
});
