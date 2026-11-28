// riff-inbox: a small inbox between your agent and your Riff board.
//
// It runs on your own Cloudflare account. Your agent (Hermes) can leave card
// requests here at any time through the MCP door, even while Chrome is closed.
// Riff picks them up through the inbox door the next time Riff Home is open.
// A request only ever becomes a card in Ideas: it never runs by itself.
//
// Two keys, two doors:
//   Riff key    reads the inbox and says what became of each request
//   Hermes key  leaves requests and asks about its own requests; it cannot read your board
//
// 0.2 (riff-connect-hermes): a third door. The riff-connect-hermes plugin in the Hermes
// gateway pairs with the same pairing code (/pair/hermes), keeps a WebSocket open (/link),
// and Riff reaches Hermes's API through /hermes/<path> (relay.js). Tool steps the plugin
// sees arrive on the socket and are kept here for Riff (/steps).
//
// 0.4 (Riff 1.1.2): one connector carries several agents. Each Hermes pairs as an agent
// with its own name, key and WebSocket; Riff reaches one at /a/<agent>/<path>. The old
// addresses (/v1/…, /hermes/<path>) go to the first agent, so every older pair keeps working.
// Tool steps and card requests remember which agent they came from.
//
// This file has no Cloudflare imports, so it runs under plain Node in the tests.
// `sql(query, ...params)` returns an array of rows.

import { RIFFS, PROTOCOL } from './riffs.js';
import { ALLOWED as RELAYED } from './relay.js';

export const VERSION = '0.4.0';
export const MAX_AGENTS = 12; // agents one connector carries (Riff's own plan counts agents, not this)
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
// "Hermes (office)" → "hermes-office"
export const slugOf = (s) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
const CODE_MS = 15 * 60000; // a one-time Hermes code works once, for 15 minutes
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const MAX_STEPS = 5000; // tool steps kept, newest first
const MAX_BODY = 16 * 1024;
const MAX_WAITING = 200; // requests no Riff has picked up yet
const KEEP_MS = 30 * 86400000;
const MAX_FAILS = 8;
const FAIL_WINDOW = 15 * 60000;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s))));
const newKey = (prefix) => `${prefix}_${hex(crypto.getRandomValues(new Uint8Array(24)))}`;
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// opts.relay: createRelay(…) from relay.js. opts.link(request): opens the plugin's WebSocket (the Durable Object does it).
export function createInbox(sql, env = {}, clock = Date.now, opts = {}) {
  sql(`CREATE TABLE IF NOT EXISTS keys (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, name TEXT, ext TEXT, cursor INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS requests (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', reason TEXT, at INTEGER NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
  sql(`CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, until INTEGER NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS steps (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, at INTEGER NOT NULL, body TEXT NOT NULL)`);
  // 0.4: agents, and which agent a key, a one-time code, a step and a request belong to.
  sql(`CREATE TABLE IF NOT EXISTS agents (slug TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL, hello TEXT)`);
  for (const [t, c] of [['keys', 'agent'], ['codes', 'agent'], ['codes', 'name'], ['steps', 'agent'], ['requests', 'agent']]) {
    try {
      sql(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT`);
    } catch {} // already there
  }

  const getMeta = (k) => {
    const row = sql(`SELECT v FROM meta WHERE k = ?`, k)[0];
    try {
      return row ? JSON.parse(row.v) : null;
    } catch {
      return null;
    }
  };
  const setMeta = (k, v) => sql(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v));

  // ---------------------------------------------------------------- 0.4: agents
  const parse = (t) => {
    try {
      return t ? JSON.parse(t) : null;
    } catch {
      return null;
    }
  };
  const agentRows = () => sql(`SELECT slug, name, at, hello FROM agents ORDER BY at, slug`);
  const firstAgent = () => agentRows()[0]?.slug || null;
  const hasAgent = (slug) => !!slug && sql(`SELECT 1 AS x FROM agents WHERE slug = ?`, slug).length > 0;
  // 0.3 → 0.4: the one Hermes this connector had becomes its first agent, named after its computer.
  if (!agentRows().length) {
    const old = sql(`SELECT name, at FROM keys WHERE kind = 'hermes' AND agent IS NULL ORDER BY at DESC LIMIT 1`)[0];
    const hello = getMeta('agent');
    if (old || hello) {
      const slug = slugOf(old?.name || hello?.host) || 'hermes';
      sql(`INSERT INTO agents (slug, name, at, hello) VALUES (?, ?, ?, ?)`, slug, String(old?.name || hello?.host || 'Hermes').slice(0, 60), old?.at || hello?.at || clock(), hello ? JSON.stringify(hello) : null);
      sql(`UPDATE keys SET agent = ? WHERE kind = 'hermes' AND agent IS NULL`, slug);
    }
  }
  // An agent name from Riff or the plugin, as a slug; null when there is none.
  const wantedSlug = (v) => {
    const s = slugOf(v);
    return SLUG.test(s) ? s : null;
  };
  function agentList() {
    const first = firstAgent();
    return agentRows().map((a) => {
      const hello = parse(a.hello) || {};
      return { slug: a.slug, name: a.name || a.slug, first: a.slug === first, connected: !!opts.relay?.connected(a.slug), plugin: hello.v || null, hermes: hello.hermes || null, host: hello.host || null, since: hello.at || null, paired: a.at };
    });
  }

  // Extensions call with their own origin; everything else (Hermes, curl) sends none.
  const cors = (request) => {
    const origin = request.headers.get('origin') || '';
    return /^(chrome|moz|safari-web)-extension:\/\//.test(origin) ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type, accept, idempotency-key, last-event-id', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', vary: 'origin' } : {};
  };
  const json = (request, data, status = 200, extra = {}) => new Response(data == null ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(request), ...extra } });
  const fail = (request, status, error) => json(request, { error }, status);

  async function bodyOf(request) {
    const text = await request.text();
    if (text.length > MAX_BODY) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  async function keyOf(request, kind) {
    const m = (request.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/i);
    if (!m) return null;
    return sql(`SELECT id, kind, cursor, agent FROM keys WHERE hash = ? AND kind = ?`, await sha(m[1]), kind)[0] || null;
  }

  const sweep = () => sql(`DELETE FROM requests WHERE at < ?`, clock() - KEEP_MS);

  // ---------------------------------------------------------------- pairing

  // 0.3: a one-time code for Hermes, so the pairing code never has to reach the Hermes computer.
  // Riff asks for it (Riff key); the plugin's riff_connect_pair spends it on /pair/hermes.
  const tidyCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  // 0.4: Riff can say which agent the code is for ({ agent, name }); the Hermes that spends it pairs as that agent.
  async function newHermesCode(request) {
    const now = clock();
    const b = (request.headers.get('content-type') || '').includes('json') ? await bodyOf(request) : null;
    const agent = isObj(b) ? wantedSlug(b.agent) : null;
    if (isObj(b) && b.agent != null && !agent) return fail(request, 400, 'An agent name needs a letter or a digit.');
    if (agent && !hasAgent(agent) && agentRows().length >= MAX_AGENTS) return fail(request, 409, `This connector already carries ${MAX_AGENTS} agents. Remove one first.`);
    sql(`DELETE FROM codes WHERE until < ?`, now);
    if (sql(`SELECT COUNT(*) AS n FROM codes`)[0].n >= 20) sql(`DELETE FROM codes WHERE hash IN (SELECT hash FROM codes ORDER BY until LIMIT 10)`);
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...bytes].map((b) => CODE_ABC[b % CODE_ABC.length]).join('');
    sql(`INSERT INTO codes (hash, until, agent, name) VALUES (?, ?, ?, ?)`, await sha(raw), now + CODE_MS, agent, agent ? str(b.name, 60) || agent : null);
    return json(request, { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, until: now + CODE_MS, ...(agent ? { agent } : {}) });
  }
  // → false, or { agent, name } (both null when the code wasn't made for one agent)
  async function spendHermesCode(code) {
    const t = tidyCode(code);
    if (t.length !== 8) return false;
    const h = await sha(t);
    const row = sql(`SELECT until, agent, name FROM codes WHERE hash = ?`, h)[0];
    if (!row) return false;
    sql(`DELETE FROM codes WHERE hash = ?`, h);
    return row.until >= clock() ? { agent: row.agent || null, name: row.name || null } : false;
  }

  // The pairing code, checked with the lock-out. → { body } or { response } (the refusal).
  // 0.3: oneTime: a one-time Hermes code is accepted too (it counts toward the lock-out like any other try).
  async function checkCode(request, { oneTime = false } = {}) {
    const code = String(env.PAIRING_CODE || '');
    if (code.length < 12) return { response: fail(request, 503, 'This Worker has no pairing code yet. Set the PAIRING_CODE secret (12 characters or more), then try again.') };
    const now = clock();
    const fails = getMeta('fails') || { n: 0, since: 0 };
    if (fails.n >= MAX_FAILS && now - fails.since < FAIL_WINDOW) return { response: fail(request, 429, 'Too many wrong codes. Wait 15 minutes and try again.') };
    const b = await bodyOf(request);
    if (!isObj(b)) return { response: fail(request, 400, 'Send JSON with the pairing code.') };
    let spent = null;
    if ((await sha(b.code)) !== (await sha(code)) && !(oneTime && (spent = await spendHermesCode(b.code)))) {
      setMeta('fails', now - fails.since < FAIL_WINDOW ? { n: fails.n + 1, since: fails.since } : { n: 1, since: now });
      return { response: fail(request, 403, 'That pairing code is not right.') };
    }
    setMeta('fails', { n: 0, since: 0 });
    return { body: b, spent: spent || null };
  }

  async function pair(request) {
    const c = await checkCode(request);
    if (c.response) return c.response;
    const b = c.body;
    const now = clock();
    // A newly paired Riff starts at the oldest request nobody has picked up yet.
    const oldest = sql(`SELECT MIN(seq) AS seq FROM requests WHERE status = 'queued'`)[0]?.seq;
    const last = sql(`SELECT MAX(seq) AS seq FROM requests`)[0]?.seq || 0;
    const riffKey = newKey('riff');
    sql(`INSERT INTO keys (kind, hash, name, ext, cursor, at) VALUES ('riff', ?, ?, ?, ?, ?)`, await sha(riffKey), str(b.name, 60), str(b.extensionId, 64), oldest ? oldest - 1 : last, now);
    const out = { protocol: PROTOCOL, riffKey };
    // The Hermes key is made once, on the first pairing. Riff can replace it later.
    if (!sql(`SELECT 1 AS x FROM keys WHERE kind = 'hermes'`).length) {
      out.hermesKey = newKey('hermes');
      sql(`INSERT INTO keys (kind, hash, at) VALUES ('hermes', ?, ?)`, await sha(out.hermesKey), now);
    }
    return json(request, out);
  }

  // 0.2: the plugin pairs itself with the same code and gets a new Hermes key.
  // 0.4: it pairs as one agent. Which one: the agent the one-time code was made for; else the
  // name the plugin says Riff gave it (0.3); else, with one agent already here, that one (the
  // same Hermes pairing again); else one named after its computer. Only that agent's old key
  // stops working, and the other agents keep theirs.
  async function pairHermes(request) {
    const c = await checkCode(request, { oneTime: true });
    if (c.response) return c.response;
    const b = c.body;
    const rows = agentRows();
    const slug = c.spent?.agent || wantedSlug(b.agent) || (rows.length === 1 ? rows[0].slug : null) || wantedSlug(b.name) || 'hermes';
    if (!hasAgent(slug) && rows.length >= MAX_AGENTS) return fail(request, 409, `This connector already carries ${MAX_AGENTS} agents. Remove one in Riff first.`);
    const name = str(c.spent?.name, 60) || str(b.agentName, 60) || str(b.agent, 60) || rows.find((r) => r.slug === slug)?.name || str(b.name, 60) || slug;
    const now = clock();
    if (hasAgent(slug)) sql(`UPDATE agents SET name = ? WHERE slug = ?`, name, slug);
    else sql(`INSERT INTO agents (slug, name, at) VALUES (?, ?, ?)`, slug, name, now);
    const hermesKey = newKey('hermes');
    sql(`DELETE FROM keys WHERE kind = 'hermes' AND agent = ?`, slug);
    // The first agent also takes over the key an older Riff made for an MCP config (one Hermes, as before).
    if (firstAgent() === slug) sql(`DELETE FROM keys WHERE kind = 'hermes' AND agent IS NULL`);
    sql(`INSERT INTO keys (kind, hash, name, agent, at) VALUES ('hermes', ?, ?, ?, ?)`, await sha(hermesKey), str(b.name, 60), slug, now);
    return json(request, { protocol: PROTOCOL, hermesKey, agent: slug, name });
  }

  // 0.4: Riff removes an agent. Its key stops working and its socket closes; nothing else changes.
  function removeAgent(request, slug) {
    if (!hasAgent(slug)) return fail(request, 404, 'No agent by that name on this connector.');
    sql(`DELETE FROM agents WHERE slug = ?`, slug);
    sql(`DELETE FROM keys WHERE kind = 'hermes' AND agent = ?`, slug);
    sql(`DELETE FROM codes WHERE agent = ?`, slug);
    opts.unlink?.(slug);
    return json(request, { ok: true, agents: agentList() });
  }

  // ---------------------------------------------------------------- the plugin's frames (hello, step)

  const one = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  // 0.4: agent: the agent whose socket the frame came on (the Durable Object knows).
  function onFrame(f, agent = firstAgent()) {
    if (f.t === 'hello') {
      const hello = { v: one(f.v, 20), hermes: one(f.hermes, 40), host: one(f.host, 60), name: one(f.name, 60), at: clock() };
      if (agent && hasAgent(agent)) sql(`UPDATE agents SET hello = ? WHERE slug = ?`, JSON.stringify(hello), agent);
      if (!agent || agent === firstAgent()) setMeta('agent', hello);
    } else if (f.t === 'step') {
      const body = { state: ['run', 'done', 'fail'].includes(f.state) ? f.state : 'done', tool: one(f.tool, 80), preview: one(f.preview, 300), result: one(f.result, 300), ms: Number(f.ms) || 0, call: one(f.call, 80) };
      sql(`INSERT INTO steps (session, at, body, agent) VALUES (?, ?, ?, ?)`, one(f.session, 120) || null, clock(), JSON.stringify(body), agent || null);
      sql(`DELETE FROM steps WHERE seq <= (SELECT MAX(seq) FROM steps) - ?`, MAX_STEPS);
    }
  }

  // Riff reads the steps the plugin saw, for one agent session or all, after a cursor.
  // 0.4: each step names its agent; ?agent= keeps one agent's steps.
  function readSteps(request, onlyAgent = null) {
    const u = new URL(request.url);
    const after = Math.max(0, Number(u.searchParams.get('after')) || 0);
    const session = str(u.searchParams.get('session') || '', 120);
    const agent = onlyAgent || wantedSlug(u.searchParams.get('agent'));
    const where = ['seq > ?'];
    const args = [after];
    if (session) where.push('session = ?') && args.push(session);
    if (agent) where.push('agent = ?') && args.push(agent);
    const rows = sql(`SELECT seq, session, at, body, agent FROM steps WHERE ${where.join(' AND ')} ORDER BY seq LIMIT 200`, ...args);
    return json(request, { steps: rows.map((r) => ({ seq: r.seq, session: r.session, at: r.at, agent: r.agent || null, ...JSON.parse(r.body) })), last: rows.at(-1)?.seq ?? after });
  }

  // 0.4: one agent's key ({ agent }; the first agent's when none is named).
  async function replaceHermesKey(request) {
    const b = (request.headers.get('content-type') || '').includes('json') ? await bodyOf(request) : null;
    const agent = (isObj(b) && wantedSlug(b.agent)) || firstAgent();
    const hermesKey = newKey('hermes');
    if (agent) sql(`DELETE FROM keys WHERE kind = 'hermes' AND (agent = ? OR agent IS NULL)`, agent);
    else sql(`DELETE FROM keys WHERE kind = 'hermes'`);
    sql(`INSERT INTO keys (kind, hash, agent, at) VALUES ('hermes', ?, ?, ?)`, await sha(hermesKey), agent, clock());
    return json(request, { hermesKey, ...(agent ? { agent } : {}) });
  }

  // ---------------------------------------------------------------- the inbox door (Riff)

  function read(request, key) {
    sweep();
    const rows = sql(`SELECT seq, id, body, at, agent FROM requests WHERE seq > ? ORDER BY seq LIMIT 50`, key.cursor);
    const names = Object.fromEntries(agentRows().map((a) => [a.slug, a.name]));
    const requests = rows.map((r) => ({ seq: r.seq, id: r.id, at: r.at, ...JSON.parse(r.body), agent: r.agent || null, agentName: (r.agent && names[r.agent]) || null }));
    const more = sql(`SELECT COUNT(*) AS n FROM requests WHERE seq > ?`, key.cursor)[0].n - requests.length;
    return json(request, { protocol: PROTOCOL, requests, more });
  }

  // Riff says what became of each request it read. Reading again before this returns the same requests.
  async function ack(request, key) {
    const b = await bodyOf(request);
    const results = Array.isArray(b?.results) ? b.results.slice(0, 100) : null;
    if (!results) return fail(request, 400, 'Send { results: [{ id, result }] }.');
    let cursor = key.cursor;
    for (const r of results) {
      const row = sql(`SELECT seq, status FROM requests WHERE id = ?`, str(r?.id, 80))[0];
      if (!row || row.seq <= key.cursor) continue;
      cursor = Math.max(cursor, row.seq);
      if (r.result === 'accepted') sql(`UPDATE requests SET status = 'accepted', reason = NULL WHERE seq = ?`, row.seq);
      else if (row.status === 'queued') sql(`UPDATE requests SET status = 'rejected', reason = ? WHERE seq = ?`, str(r.reason, 200) || 'Riff did not accept it.', row.seq);
    }
    sql(`UPDATE keys SET cursor = ? WHERE id = ?`, cursor, key.id);
    return json(request, { ok: true, cursor });
  }

  // ---------------------------------------------------------------- the MCP door (Hermes)

  const TOOLS = [
    {
      name: 'riff_list_riffs',
      description: 'Lists the riffs (ready-made card types) that can be put on the user’s Riff board, with the fields each one takes. Call this before riff_request_card.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'riff_request_card',
      description:
        'Asks for a card on the user’s Riff board. The card appears in the Ideas lane the next time the user has Riff open. It does not run: the user decides whether to make it ready and run it. Use it when the user asks you to add, queue or plan a task for their Riff board.',
      inputSchema: {
        type: 'object',
        properties: {
          riff: { type: 'string', description: 'The riff id, from riff_list_riffs (for example "search-x").' },
          title: { type: 'string', description: 'A short name for the card. Optional.' },
          inputs: { type: 'object', description: 'The riff’s fields by id, as strings (for example { "topics": "on-device AI" }).' },
          goal: { type: 'integer', description: 'How many results the card should reach. Optional; the riff has a default.' },
          why: { type: 'string', description: 'One sentence for the user on why you are asking for this card. Optional.' },
        },
        required: ['riff'],
        additionalProperties: false,
      },
    },
    {
      name: 'riff_request_status',
      description: 'Says what became of a card request you made: still waiting for Riff to open, accepted onto the board (in Ideas), or rejected with the reason. You cannot see the rest of the board.',
      inputSchema: { type: 'object', properties: { request: { type: 'string', description: 'The request id that riff_request_card returned.' } }, required: ['request'], additionalProperties: false },
    },
  ];

  const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

  function listRiffs() {
    return text(
      RIFFS.map((r) => {
        const fields = r.fields.map((f) => `    - ${f.id}${f.required ? ' (required)' : ''}: ${f.label}${f.options ? ` [${f.options.map((o) => o.value).join(' | ')}]` : ''}`).join('\n');
        return `${r.id}: ${r.name}\n  ${r.summary}\n  goal: ${r.goal.min} to ${r.goal.max} (default ${r.goal.default}) ${r.unit}\n  inputs:\n${fields}`;
      }).join('\n\n')
    );
  }

  function requestCard(a, agent = null) {
    if (!isObj(a)) return text('Send the riff id and its inputs.', true);
    const riff = RIFFS.find((r) => r.id === a.riff);
    if (!riff) return text(`There is no riff called "${str(String(a.riff ?? ''), 40)}". Call riff_list_riffs to see the riffs.`, true);
    const given = isObj(a.inputs) ? a.inputs : {};
    const inputs = {};
    for (const f of riff.fields) {
      const raw = given[f.id];
      if (f.options) {
        if (raw != null && !f.options.some((o) => o.value === raw)) return text(`"${f.id}" must be one of: ${f.options.map((o) => o.value).join(', ')}.`, true);
        if (raw != null) inputs[f.id] = raw;
      } else {
        const v = str(raw == null ? '' : String(raw), f.max || 300);
        if (f.required && !v) return text(`"${f.id}" is required for ${riff.id}: ${f.label}.`, true);
        if (v) inputs[f.id] = v;
      }
    }
    sweep();
    if (sql(`SELECT COUNT(*) AS n FROM requests WHERE status = 'queued'`)[0].n >= MAX_WAITING) return text('The inbox is full. The user needs to open Riff so it can pick up what is waiting.', true);
    const goal = Number.isInteger(a.goal) ? Math.min(riff.goal.max, Math.max(riff.goal.min, a.goal)) : riff.goal.default;
    const id = `req_${hex(crypto.getRandomValues(new Uint8Array(9)))}`;
    sql(`INSERT INTO requests (id, body, at, agent) VALUES (?, ?, ?, ?)`, id, JSON.stringify({ riff: riff.id, title: str(a.title, 120), inputs, goal, why: str(a.why, 300) }), clock(), agent);
    return text(`Queued as ${id}. The card will appear in Ideas on the user's Riff board the next time Riff Home is open. It does not run until the user makes it ready. Tell the user it is waiting there.`);
  }

  function requestStatus(a) {
    const row = sql(`SELECT status, reason FROM requests WHERE id = ?`, str(a?.request, 80))[0];
    if (!row) return text('No such request (requests are kept for 30 days).', true);
    if (row.status === 'accepted') return text('Accepted: the card is on the board, in Ideas. It runs only when the user makes it ready.');
    if (row.status === 'rejected') return text(`Rejected: ${row.reason || 'Riff did not accept it.'}`);
    return text('Waiting: Riff has not picked it up yet. It will when the user next has Riff Home open.');
  }

  function rpc(msg, agent = null) {
    if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    if (msg.id === undefined) return null; // a notification: nothing to answer
    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const p = isObj(msg.params) ? msg.params : {};
    if (msg.method === 'initialize')
      return ok({
        protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'riff-inbox', version: VERSION },
        instructions: 'An inbox for the user’s Riff board. You can ask for cards; they land in Ideas and never run until the user makes them ready. You cannot read the board.',
      });
    if (msg.method === 'ping') return ok({});
    if (msg.method === 'tools/list') return ok({ tools: TOOLS });
    if (msg.method === 'tools/call') {
      if (p.name === 'riff_list_riffs') return ok(listRiffs());
      if (p.name === 'riff_request_card') return ok(requestCard(p.arguments, agent));
      if (p.name === 'riff_request_status') return ok(requestStatus(p.arguments));
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${str(String(p.name ?? ''), 60)}` } };
    }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
  }

  async function mcp(request, agent = null) {
    const b = await bodyOf(request);
    if (b === undefined) return json(request, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    const out = Array.isArray(b) ? b.map((m) => rpc(m, agent)).filter(Boolean) : rpc(b, agent);
    if (out == null || (Array.isArray(out) && !out.length)) return json(request, null, 202);
    return json(request, out);
  }

  // ---------------------------------------------------------------- routes

  async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;
    if (method === 'OPTIONS') return json(request, null, 204);
    try {
      if (path === '/' && method === 'GET') {
        const agent = getMeta('agent');
        const first = firstAgent();
        // name stays 'riff-inbox': Riff 1.1.0 and 1.1.1 check it when pairing. It changes with Riff at the rename (M6).
        // hermes: the first agent, as Riff 1.1.1 reads it. agents (0.4): every agent, with no keys.
        return json(request, {
          name: 'riff-inbox',
          version: VERSION,
          protocol: PROTOCOL,
          paired: sql(`SELECT COUNT(*) AS n FROM keys WHERE kind = 'riff'`)[0].n > 0,
          hermes: { connected: !!opts.relay?.connected(first), plugin: agent?.v || null, since: agent?.at || null },
          agents: agentList(),
        });
      }
      if (path === '/pair' && method === 'POST') return await pair(request);
      if (path === '/pair/hermes' && method === 'POST') return await pairHermes(request);
      if (path === '/link') {
        const hk = await keyOf(request, 'hermes');
        if (!hk) return fail(request, 401, 'A valid Hermes key is needed. Send it as "Authorization: Bearer <key>".');
        if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return fail(request, 426, 'This endpoint takes a WebSocket.');
        // 0.4: the socket belongs to the key's agent. A new one replaces only that agent's old one.
        return opts.link ? opts.link(request, hk.agent || firstAgent() || 'hermes') : fail(request, 501, 'No WebSocket here.');
      }
      // 0.4: one agent: /a/<agent>/<path> (its run and session API), and /a/<agent>/steps.
      const am = path.match(/^\/a\/([a-z0-9][a-z0-9-]{0,39})(\/.*)?$/);
      if (am) {
        if (!(await keyOf(request, 'riff'))) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        const slug = am[1];
        const rest = am[2] || '/';
        if (!hasAgent(slug)) return fail(request, 404, 'No agent by that name on this connector. Add it again in Riff.');
        if (rest === '/steps' && method === 'GET') return readSteps(request, slug);
        if (!opts.relay) return fail(request, 501, 'No relay here.');
        return await opts.relay.forward(request, rest + url.search, cors(request), slug);
      }
      const gone = path.match(/^\/agents\/([a-z0-9][a-z0-9-]{0,39})$/);
      if (gone && (method === 'DELETE' || method === 'POST')) {
        if (!(await keyOf(request, 'riff'))) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        return removeAgent(request, gone[1]);
      }
      // The relay. Riff adds this Worker as a Hermes agent (its address, a Riff key), so Hermes's own
      // paths (/v1/…, /api/sessions…) are relayed from the root; /hermes/<path> works too. Both go to the first agent.
      const relayed = path === '/hermes' || path.startsWith('/hermes/') ? path.slice('/hermes'.length) || '/' : RELAYED.some((re) => re.test(path)) ? path : null;
      if (relayed != null) {
        if (!(await keyOf(request, 'riff'))) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        if (!opts.relay) return fail(request, 501, 'No relay here.');
        return await opts.relay.forward(request, relayed + url.search, cors(request), firstAgent());
      }
      if (path === '/hermes-code' && method === 'POST') {
        if (!(await keyOf(request, 'riff'))) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        return await newHermesCode(request);
      }
      if (path === '/steps' && method === 'GET') {
        if (!(await keyOf(request, 'riff'))) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        return readSteps(request);
      }
      if (path === '/mcp') {
        if (method !== 'POST') return json(request, { error: 'This endpoint takes POST only.' }, 405, { allow: 'POST' });
        const hk = await keyOf(request, 'hermes');
        if (!hk) return fail(request, 401, 'A valid Hermes key is needed. Send it as "Authorization: Bearer <key>".');
        return await mcp(request, hk.agent || null);
      }
      if (['/inbox', '/inbox/ack', '/hermes-key', '/unpair'].includes(path)) {
        const key = await keyOf(request, 'riff');
        if (!key) return fail(request, 401, 'This Worker does not know that Riff key. Pair Riff again.');
        if (path === '/inbox' && method === 'GET') return read(request, key);
        if (path === '/inbox/ack' && method === 'POST') return await ack(request, key);
        if (path === '/hermes-key' && method === 'POST') return await replaceHermesKey(request);
        if (path === '/unpair' && method === 'POST') return (sql(`DELETE FROM keys WHERE id = ?`, key.id), json(request, { ok: true }));
      }
      return fail(request, 404, 'Not found.');
    } catch (e) {
      return fail(request, 500, 'The inbox hit an error.');
    }
  }

  return { handle, onFrame };
}
