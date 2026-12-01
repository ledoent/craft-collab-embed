#!/usr/bin/env node
// The co-editing relay: a WebSocket endpoint (default path /relay) that checks each person's
// join token and puts them in their document's room (room.mjs).
//
// Standalone:   RELAY_SECRET=… DATA_DIR=./relay-data PORT=8090 node relay/server.mjs
//               (optional: RELAY_API_KEY for the HTTP API, WEBHOOK_URL + WEBHOOK_SECRET for webhooks)
// In a server:  const relay = await createRelay({ secret, dataDir, server: httpServer });
//
// The first message on a connection must be { t: "hello", token, client, haveRev?, agent?, app? }
// (`agent: true` for a program such as an MCP agent: never the autosave lease holder; `app`,
// protocol v3: the editor, 'docs' | 'sheets' | 'slides', which must be the token's).

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { APPS, fromRoomKey, roomKey } from './apps.mjs';
import { ApiError, Room } from './room.mjs';
import { createStore } from './store.mjs';
import { TokenError, verifyToken } from './token.mjs';
import { createWebhooks } from './webhook.mjs';

export const MAX_OP_BYTES = 256 * 1024;
export const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_HELLO_BYTES = 16 * 1024;
const PING_EVERY_MS = 30_000;
const API_TIMEOUT_MS = 15_000;
/** What GET /api/<app>/:doc/content can produce, per app (the editors' `document_file`), and
 * each app's default. `txt` is what the `text` endpoint answers: Craft Docs' text, Craft Sheets'
 * sheets as CSV, Craft Slides' outline. */
const FORMATS = {
  docs: {
    default: 'docx',
    types: {
      txt: 'text/plain; charset=utf-8',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      pdf: 'application/pdf',
      html: 'text/html; charset=utf-8',
      md: 'text/markdown; charset=utf-8',
      odt: 'application/vnd.oasis.opendocument.text',
      rtf: 'application/rtf',
    },
  },
  sheets: {
    default: 'xlsx',
    types: {
      txt: 'text/plain; charset=utf-8',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv: 'text/csv; charset=utf-8',
      tsv: 'text/tab-separated-values; charset=utf-8',
      json: 'application/json; charset=utf-8',
      html: 'text/html; charset=utf-8',
      pdf: 'application/pdf',
    },
  },
  slides: {
    default: 'pptx',
    types: {
      txt: 'text/plain; charset=utf-8',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      deckcraft: 'application/zip',
      pdf: 'application/pdf',
      png: 'image/png',
      rtf: 'application/rtf',
    },
  },
};
/** Messages an editor may send carrying a whole document (up to MAX_SNAPSHOT_BYTES); the rest,
 * and everything from other roles, are ops-sized. */
const LARGE = new Set(['Snapshot', 'Version', 'Exported', 'RunResult']);

/** Compare two strings in constant time (whatever their lengths). */
function sameSecret(a, b) {
  const h = (x) => createHash('sha256').update(String(x)).digest();
  return timingSafeEqual(h(a), h(b));
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_OP_BYTES) throw new ApiError(400, 'The request body is too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new ApiError(400, 'The request body must be a JSON object');
}

/**
 * @param {{secret: string, dataDir: string, server?: import('node:http').Server, port?: number, host?: string, path?: string,
 *   apiKey?: string, apiTimeoutMs?: number, webhook?: {url?: string, secret?: string}, limits?: object}} options
 * Pass `server` to share an existing HTTP server, or `port` (0 = any) to listen on its own.
 * With a shared server, pass its requests to `relay.handle(req, res)` for the HTTP API.
 * `apiKey`: the bearer key of the HTTP API under /api/ (no key: no API).
 * `webhook`: where to POST events (both `url` and `secret`, or webhooks are off).
 * `limits`: overrides of the rooms' LIMITS (room.mjs), such as `idleEvictMs`.
 * `onEvent(event)`: hear the rooms' events in-process, as `{ event, app, doc, ...detail }` with the
 * webhooks' event names (joined, left, saved, edited, commented, restored); a host that embeds the
 * relay needs no webhook round trip to itself.
 */
export async function createRelay({ secret, dataDir, server, port, host = '127.0.0.1', path = '/relay', apiKey, apiTimeoutMs = API_TIMEOUT_MS, webhook, limits, onEvent }) {
  const store = createStore(dataDir);
  const hooks = createWebhooks(webhook);
  const rooms = new Map();
  /** Rooms being removed (dropRoom): no lookup may load them until the removal is done. */
  const removing = new Map();
  let own = null;
  if (!server) {
    own = createServer((req, res) => {
      if (handle(req, res)) return;
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('WebSocket only');
    });
    await new Promise((resolve) => own.listen(port ?? 8090, host, resolve));
    server = own;
  }
  const wss = new WebSocketServer({ server, path, maxPayload: MAX_SNAPSHOT_BYTES });
  // A connection that stops answering pings (a sleeping laptop, a dropped network) is closed,
  // so its replica can reconnect and the room doesn't keep a dead member.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, PING_EVERY_MS);
  heartbeat.unref?.();

  /** The room of document `doc` of `app`, loaded from disk unless it is in memory. A room nobody
   * is in is let go after `limits.idleEvictMs` (and loaded again when next needed). */
  async function roomFor(app, doc) {
    const id = roomKey(app, doc);
    for (;;) {
      await removing.get(id);
      let entry = rooms.get(id);
      if (!entry) {
        const events =
          !hooks && !onEvent
            ? undefined
            : (type, detail) => {
                if (onEvent) {
                  try {
                    onEvent({ event: type, app, doc, ...detail });
                  } catch (e) {
                    console.error('relay onEvent:', e);
                  }
                }
                if (!hooks) return;
                if (type === 'edited') hooks.edited(doc, detail.rev, detail.name, app);
                else hooks.send(doc, type, detail, app);
              };
        const onIdle = (room) => {
          if (rooms.get(id)?.room === room) rooms.delete(id);
        };
        const room = new Room({ id, app, store, events, limits, onIdle });
        entry = { room, ready: room.load() };
        rooms.set(id, entry);
      }
      await entry.ready;
      if (!entry.room.evicted) return entry.room;
    }
  }

  /** The HTTP API. Returns false for a request that isn't under /api/ (not the relay's). A
   * request whose URL doesn't parse is answered 400 here (true): nobody can route it. */
  function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://relay');
    } catch {
      json(res, 400, { error: 'Bad request URL' });
      return true;
    }
    if (!url.pathname.startsWith('/api/')) return false;
    api(req, res, url).catch((e) => {
      if (!(e instanceof ApiError)) console.error('relay api:', e);
      if (!res.headersSent) json(res, e instanceof ApiError ? e.status : 500, { error: e instanceof ApiError ? e.message : 'Something went wrong' });
    });
    return true;
  }

  async function api(req, res, url) {
    if (!apiKey) throw new ApiError(404, 'Not found');
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), apiKey)) throw new ApiError(401, 'This needs the relay API key');
    // /api/docs/… (Craft Docs, as before v3), /api/sheets/… or /api/slides/….
    const route = /^\/api\/(docs|sheets|slides)\/([^/]+)(?:\/(content|text|commands|kick|close))?$/.exec(url.pathname);
    const app = route?.[1];
    const action = route?.[3] ?? 'info';
    const method = { info: 'GET', content: 'GET', text: 'GET', commands: 'POST', kick: 'POST', close: 'POST' }[action];
    if (!route || req.method !== method) throw new ApiError(404, 'Not found');
    let doc;
    try {
      doc = decodeURIComponent(route[2]);
    } catch {
      throw new ApiError(400, 'Bad document id');
    }
    const id = roomKey(app, doc);
    if (!rooms.has(id) && !(await store.exists(id))) throw new ApiError(404, 'No such document');
    const room = await roomFor(app, doc);
    switch (action) {
      case 'info':
        return json(res, 200, { doc, app, rev: room.rev, savedRev: room.savedRev, lastSaved: room.lastSaved, people: room.people() });
      case 'content':
      case 'text': {
        const formats = FORMATS[app].types;
        const format = action === 'text' ? 'txt' : url.searchParams.get('format') || FORMATS[app].default;
        if (!Object.hasOwn(formats, format)) throw new ApiError(400, `format must be one of ${Object.keys(formats).join(', ')}`);
        const reply = await room.ask({ t: 'Export', format }, apiTimeoutMs);
        if (!reply.ok || typeof reply.data !== 'string') throw new ApiError(422, typeof reply.error === 'string' ? reply.error : 'The editor could not export the document');
        const headers = { 'Content-Type': formats[format] };
        if (action === 'content') headers['Content-Disposition'] = `attachment; filename="${doc.replace(/[^\x20-\x7e]|["\\]/g, '_')}.${format}"`;
        res.writeHead(200, headers);
        return res.end(Buffer.from(reply.data, 'base64'));
      }
      case 'commands': {
        const body = await readJson(req);
        if (typeof body.command !== 'string' || !body.command) throw new ApiError(400, 'command must be a command id');
        if (body.params !== undefined && (typeof body.params !== 'object' || body.params === null || Array.isArray(body.params))) throw new ApiError(400, 'params must be an object');
        if (body.author !== undefined && (typeof body.author !== 'string' || !body.author || body.author.length > 200)) throw new ApiError(400, 'author must be a name');
        const reply = await room.ask({ t: 'Run', cmd: body.command, params: body.params ?? {}, author: body.author ?? 'API' }, apiTimeoutMs);
        if (reply.ok) return json(res, 200, { ok: true, result: reply.result ?? null });
        return json(res, 422, { ok: false, error: typeof reply.error === 'string' ? reply.error : 'The command failed' });
      }
      case 'kick': {
        const body = await readJson(req);
        if (typeof body.sub !== 'string' || !body.sub) throw new ApiError(400, 'sub must be a user id');
        return json(res, 200, { kicked: room.kick(body.sub) });
      }
      case 'close':
        return json(res, 200, { closed: room.closeAll() });
    }
  }

  wss.on('connection', (ws) => {
    let room = null;
    let client = null;
    let me = null;
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    const helloTimer = setTimeout(() => ws.close(4401, 'No hello'), HELLO_TIMEOUT_MS);
    const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
    const close = (code, reason) => ws.close(code, reason);

    ws.on('message', async (data, isBinary) => {
      if (isBinary) return close(1003, 'Text messages only');
      const text = data.toString();
      // Checked before parsing: nothing large before the token is checked, and only an
      // editor's messages may be document-sized.
      if (!room && text.length > MAX_HELLO_BYTES) return close(1009, 'Say hello first');
      if (room && me.role !== 'edit' && text.length > MAX_OP_BYTES) return close(1009, 'Message too large');
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return close(1007, 'Not JSON');
      }
      if (!room) {
        if (client) return; // hello is being handled
        if (msg?.t !== 'hello') return close(4401, 'Say hello first');
        if (typeof msg.client !== 'string' || !CLIENT_ID.test(msg.client)) return close(4400, 'Bad client id');
        client = msg.client;
        clearTimeout(helloTimer);
        let claims;
        try {
          claims = verifyToken(secret, msg.token);
        } catch (e) {
          return close(4401, e instanceof TokenError ? `Not allowed: ${e.code}` : 'Not allowed');
        }
        // Protocol v3: the editor says which app it is; an older one is Craft Docs.
        const app = msg.app ?? 'docs';
        if (app !== claims.app) {
          const named = (a) => APPS[a]?.name ?? `"${String(a).slice(0, 20)}"`;
          return close(4400, `This join token is for ${named(claims.app)}, not ${named(app)}`);
        }
        let r = await roomFor(claims.app, claims.doc);
        // The room was dropped (dropRoom) between the lookup and now: join its successor.
        while (r.evicted) r = await roomFor(claims.app, claims.doc);
        if (ws.readyState !== ws.OPEN) return;
        room = r;
        me = { client, sub: claims.sub, user: claims.name, role: claims.role, send, close };
        if (msg.agent === true) me.agent = true;
        room.join(me, Number.isInteger(msg.haveRev) ? msg.haveRev : undefined);
        return;
      }
      // Only an editor sends whole documents (snapshots, versions, exports, API results,
      // restores); from anyone else, a message that size is too large like any other.
      const large = me.role === 'edit' && (LARGE.has(msg?.t) || (msg?.t === 'Op' && msg.kind === 'restore'));
      if (text.length > MAX_OP_BYTES && !large) return close(1009, 'Message too large');
      room.message(client, msg);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (room && client) room.leave(client, me);
    });
  });

  return {
    wss,
    handle,
    get port() {
      return server.address()?.port;
    },
    /**
     * What the relay holds for document `doc` of `app`, or null when it has never been stored:
     * `{ rev, savedRev, lastSaved, hasSnapshot, people }`. Loads the room from disk if needed (the
     * same as the HTTP API's info, without a round trip).
     */
    async inspect(app, doc) {
      const id = roomKey(app, doc);
      await removing.get(id);
      if (!rooms.has(id) && !(await store.exists(id))) return null;
      const room = await roomFor(app, doc);
      return { rev: room.rev, savedRev: room.savedRev, lastSaved: room.lastSaved, hasSnapshot: room.snapshot !== null, people: room.people() };
    },
    /** Remove user `sub` (every connection of theirs) from a loaded room; how many connections. */
    kick(app, doc, sub) {
      return rooms.get(roomKey(app, doc))?.room.kick(sub) ?? 0;
    },
    /** Close a loaded room for everyone, refusing joins for 10 s; how many connections closed. */
    closeAll(app, doc) {
      return rooms.get(roomKey(app, doc))?.room.closeAll() ?? 0;
    },
    /**
     * Delete document `doc` of `app` from the relay: its snapshot, edits and versions. Refused
     * (false) while anyone is in the room; a later join starts a new room. Joins that arrive while
     * it is being deleted wait for it.
     */
    async dropRoom(app, doc) {
      const id = roomKey(app, doc);
      if (removing.has(id)) {
        await removing.get(id);
        return true;
      }
      const entry = rooms.get(id);
      if (entry) {
        await entry.ready;
        if (entry.room.members.size > 0) return false;
      }
      let done;
      removing.set(id, new Promise((resolve) => (done = resolve)));
      try {
        if (entry) {
          entry.room.evicted = true;
          for (const t of [entry.room.saveTimer, entry.room.freshTimer, entry.room.evictTimer]) clearTimeout(t);
          rooms.delete(id);
        }
        await store.remove(id);
        return true;
      } finally {
        removing.delete(id);
        done();
      }
    },
    /** The documents whose rooms are in memory (Craft Docs' by id, the others' as `app:doc`). */
    loadedRooms: () =>
      [...rooms.keys()].map((key) => {
        const { app, doc } = fromRoomKey(key);
        return app === 'docs' ? doc : `${app}:${doc}`;
      }),
    async close() {
      clearInterval(heartbeat);
      hooks?.close();
      for (const { room } of rooms.values()) await room.flush();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      if (own) await new Promise((resolve) => own.close(resolve));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const secret = process.env.RELAY_SECRET;
  if (!secret) {
    console.error('Set RELAY_SECRET (the secret your backend signs join tokens with).');
    process.exit(1);
  }
  const relay = await createRelay({
    secret,
    dataDir: process.env.DATA_DIR || './relay-data',
    port: Number(process.env.PORT) || 8090,
    host: process.env.HOST || '127.0.0.1',
    apiKey: process.env.RELAY_API_KEY,
    webhook: { url: process.env.WEBHOOK_URL, secret: process.env.WEBHOOK_SECRET },
  });
  console.log(`Craft Collab relay on ws://${process.env.HOST || '127.0.0.1'}:${relay.port}/relay`);
}
