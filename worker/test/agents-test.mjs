// 0.4: one connector, several agents. Pairing an agent, one socket each, /a/<agent>/…, steps and
// card requests that name their agent, removing one, and every older pair still working.
//   node --no-warnings test/agents-test.mjs
import { DatabaseSync } from 'node:sqlite';
import { createInbox, slugOf, MAX_AGENTS } from '../src/core.js';
import { createRelay } from '../src/relay.js';

let pass = 0, fail = 0;
const eq = (name, got, want) => (JSON.stringify(got) === JSON.stringify(want) ? pass++ : (fail++, console.log('FAIL', name, JSON.stringify(got), 'want', JSON.stringify(want))));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const CODE = 'a-long-pairing-code-1234';
let now = Date.parse('2026-11-28T09:00:00Z');

// A stand-in Durable Object: one socket per agent, like index.js.
function connector(db = new DatabaseSync(':memory:')) {
  const sockets = new Map(); // slug → { sent: [] }
  const unlinked = [];
  let inbox;
  const relay = createRelay({ socket: (slug) => sockets.get(slug || first()) || null, onFrame: (f, slug) => inbox.onFrame(f, slug) });
  const first = () => db.prepare('SELECT slug FROM agents ORDER BY at, slug LIMIT 1').all()[0]?.slug || null;
  inbox = createInbox((q, ...p) => db.prepare(q).all(...p), { PAIRING_CODE: CODE }, () => now, {
    relay,
    link: (request, slug) => (sockets.set(slug, { sent: [], send(s) { this.sent.push(JSON.parse(s)); } }), new Response(null, { status: 204 })),
    unlink: (slug) => (unlinked.push(slug), sockets.delete(slug)),
  });
  const req = (path, { method = 'GET', key, body, headers = {} } = {}) =>
    inbox.handle(new Request(`https://c.example.workers.dev${path}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const js = async (r) => ({ status: r.status, json: JSON.parse((await r.text()) || 'null') });
  const say = (slug, f) => relay.onMessage(JSON.stringify(f), slug);
  return { db, inbox, relay, sockets, unlinked, req, js, say };
}

eq('slugs', [slugOf('Hermes (office)'), slugOf('Sam’s Mac mini'), slugOf('  ---  '), slugOf('Café Ünïcode')], ['hermes-office', 'sam-s-mac-mini', '', 'cafe-unicode']);

// ---------------------------------------------------------------- a 0.3 connector, upgraded
{
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE keys (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, name TEXT, ext TEXT, cursor INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)`);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('hermes_old')))).map((b) => b.toString(16).padStart(2, '0')).join('');
  db.prepare(`INSERT INTO keys (kind, hash, name, at) VALUES ('hermes', ?, 'mini', 1)`).run(hash);
  db.prepare(`INSERT INTO meta (k, v) VALUES ('agent', ?)`).run(JSON.stringify({ v: '0.2.1', hermes: '0.24', host: 'mini', at: 5 }));
  const c = connector(db);
  const st = (await c.js(await c.req('/'))).json;
  eq('the one Hermes became the first agent', st.agents.map((a) => [a.slug, a.name, a.first, a.plugin]), [['mini', 'mini', true, '0.2.1']]);
  eq('its old key still links, as that agent', [(await c.req('/link', { key: 'hermes_old', headers: { upgrade: 'websocket' } })).status, [...c.sockets.keys()]], [204, ['mini']]);
}

// ---------------------------------------------------------------- a new connector with two agents
const c = connector();
const RIFF = (await c.js(await c.req('/pair', { method: 'POST', body: { code: CODE, name: 'Riff 1.1.2' } }))).json.riffKey;
// the first Hermes pairs the way 1.1.1 set it up: the plugin with a one-time code that names no agent
const code1 = (await c.js(await c.req('/hermes-code', { method: 'POST', key: RIFF }))).json;
eq('a code with no agent (Riff 1.1.1)', [typeof code1.code, 'agent' in code1], ['string', false]);
const p1 = (await c.js(await c.req('/pair/hermes', { method: 'POST', body: { code: code1.code, name: 'mini' } }))).json;
eq('the first agent is named after its computer', [p1.agent, p1.name], ['mini', 'mini']);
const K1 = p1.hermesKey;
// the second, the way 1.1.2 adds one: a code made for "Hermes (office)"
now += 60000;
const code2 = (await c.js(await c.req('/hermes-code', { method: 'POST', key: RIFF, body: { agent: 'hermes-office', name: 'Hermes (office)' } }))).json;
eq('a code for one agent', code2.agent, 'hermes-office');
const p2 = (await c.js(await c.req('/pair/hermes', { method: 'POST', body: { code: code2.code, name: 'office-pc', agent: 'Hermes (office)' } }))).json;
eq('the second pairs as that agent, with the name Riff gave', [p2.agent, p2.name], ['hermes-office', 'Hermes (office)']);
const K2 = p2.hermesKey;
eq('both keys work', [(await c.req('/mcp', { method: 'POST', key: K1, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, (await c.req('/mcp', { method: 'POST', key: K2, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status], [200, 200]);
eq('a code works once', (await c.req('/pair/hermes', { method: 'POST', body: { code: code2.code, name: 'office-pc' } })).status, 403);

// one socket each; a new connection replaces only that agent's
await c.req('/link', { key: K1, headers: { upgrade: 'websocket' } });
await c.req('/link', { key: K2, headers: { upgrade: 'websocket' } });
c.say('mini', { t: 'hello', v: '0.2.1', hermes: '0.24', host: 'mini' });
c.say('hermes-office', { t: 'hello', v: '0.3.0', hermes: '0.25', host: 'office-pc', name: 'Hermes (office)' });
let st = (await c.js(await c.req('/'))).json;
eq('status lists both, connected, with their plugins', st.agents.map((a) => [a.slug, a.name, a.first, a.connected, a.plugin, a.host]), [['mini', 'mini', true, true, '0.2.1', 'mini'], ['hermes-office', 'Hermes (office)', false, true, '0.3.0', 'office-pc']]);
eq('hermes is still the first agent, as 1.1.1 reads it', [st.hermes.connected, st.hermes.plugin], [true, '0.2.1']);

// Riff reaches each one
const pending = c.req('/a/hermes-office/v1/models', { key: RIFF });
await tick();
const toOffice = c.sockets.get('hermes-office').sent.filter((f) => f.t === 'req');
eq('/a/<agent>/… goes to that agent only', [toOffice.length, toOffice[0]?.path, c.sockets.get('mini').sent.filter((f) => f.t === 'req').length], [1, '/v1/models', 0]);
c.say('hermes-office', { t: 'head', id: toOffice[0].id, status: 200, headers: { 'content-type': 'application/json' } });
c.say('hermes-office', { t: 'data', id: toOffice[0].id, chunk: '{"data":[{"id":"hermes-agent"}]}' });
c.say('hermes-office', { t: 'end', id: toOffice[0].id });
eq('and the answer comes back', (await c.js(await pending)).json, { data: [{ id: 'hermes-agent' }] });
const old = c.req('/v1/models', { key: RIFF });
await tick();
eq('the old address goes to the first agent', [c.sockets.get('mini').sent.filter((f) => f.t === 'req').length, c.sockets.get('hermes-office').sent.filter((f) => f.t === 'req').length], [1, 1]);
const m1 = c.sockets.get('mini').sent.at(-1);
c.say('mini', { t: 'head', id: m1.id, status: 200, headers: {} });
c.say('mini', { t: 'end', id: m1.id });
await old;
eq('an agent Riff doesn’t know', (await c.req('/a/nobody/v1/models', { key: RIFF })).status, 404);
eq('/a/ needs the Riff key', (await c.req('/a/mini/v1/models', { key: K1 })).status, 401);

// a socket closing ends only its own agent's requests
const hang = c.req('/a/mini/v1/runs', { key: RIFF, method: 'POST', body: { input: 'x' } });
const hangOffice = c.req('/a/hermes-office/v1/runs', { key: RIFF, method: 'POST', body: { input: 'y' } });
await tick();
c.relay.onClose('mini');
eq('mini’s request ends', (await c.js(await hang)).status, 502);
eq('the office request is still waiting', c.relay.pendingCount(), 1);
const o = c.sockets.get('hermes-office').sent.filter((f) => f.t === 'req').at(-1);
c.say('hermes-office', { t: 'head', id: o.id, status: 202, headers: {} });
c.say('hermes-office', { t: 'end', id: o.id });
eq('and it still answers', (await hangOffice).status, 202);

// steps and card requests name their agent
c.say('mini', { t: 'step', session: 's1', state: 'done', tool: 'terminal', preview: 'ls' });
c.say('hermes-office', { t: 'step', session: 's2', state: 'run', tool: 'browser_cdp', preview: 'x.com' });
const steps = (await c.js(await c.req('/steps', { key: RIFF }))).json.steps;
eq('steps say whose they are', steps.map((s) => [s.agent, s.tool]), [['mini', 'terminal'], ['hermes-office', 'browser_cdp']]);
eq('one agent’s steps', (await c.js(await c.req('/a/hermes-office/steps', { key: RIFF }))).json.steps.map((s) => s.tool), ['browser_cdp']);
eq('or filtered by name', (await c.js(await c.req('/steps?agent=mini', { key: RIFF }))).json.steps.map((s) => s.tool), ['terminal']);
await c.req('/mcp', { method: 'POST', key: K2, body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'riff_request_card', arguments: { riff: 'search-x', inputs: { topics: 'on-device AI' } } } } });
const box = (await c.js(await c.req('/inbox', { key: RIFF }))).json.requests;
eq('a card request says which agent asked', box.map((r) => [r.riff, r.agent, r.agentName]), [['search-x', 'hermes-office', 'Hermes (office)']]);

// pairing again replaces only that agent's key
const code3 = (await c.js(await c.req('/hermes-code', { method: 'POST', key: RIFF, body: { agent: 'hermes-office', name: 'Hermes (office)' } }))).json;
const p3 = (await c.js(await c.req('/pair/hermes', { method: 'POST', body: { code: code3.code, name: 'office-pc' } }))).json;
eq('re-pairing: the same agent, a new key; the other agent keeps its key', [p3.agent, (await c.req('/mcp', { method: 'POST', key: K2, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, (await c.req('/mcp', { method: 'POST', key: K1, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status], ['hermes-office', 401, 200]);
// 1.1.1 again: a plugin pairing with a code that names no agent, from a computer called mini, while two agents exist
const code4 = (await c.js(await c.req('/hermes-code', { method: 'POST', key: RIFF }))).json;
const p4 = (await c.js(await c.req('/pair/hermes', { method: 'POST', body: { code: code4.code, name: 'mini' } }))).json;
eq('…pairs as the agent named after that computer', [p4.agent, (await c.js(await c.req('/'))).json.agents.length], ['mini', 2]);

// removing an agent
eq('remove needs the Riff key', (await c.req('/agents/hermes-office', { method: 'DELETE', key: K1 })).status, 401);
const rm = (await c.js(await c.req('/agents/hermes-office', { method: 'DELETE', key: RIFF }))).json;
eq('removed: its socket closes and it leaves the list', [rm.ok, rm.agents.map((a) => a.slug), c.unlinked], [true, ['mini'], ['hermes-office']]);
eq('its key stops working', (await c.req('/link', { key: p3.hermesKey, headers: { upgrade: 'websocket' } })).status, 401);
eq('removing twice', (await c.req('/agents/hermes-office', { method: 'DELETE', key: RIFF })).status, 404);

// a limit, so a connector can't be filled by mistake
{
  const d = connector();
  const R = (await d.js(await d.req('/pair', { method: 'POST', body: { code: CODE } }))).json.riffKey;
  for (let i = 0; i < MAX_AGENTS; i++) {
    const k = (await d.js(await d.req('/hermes-code', { method: 'POST', key: R, body: { agent: `a${i}`, name: `Agent ${i}` } }))).json;
    await d.req('/pair/hermes', { method: 'POST', body: { code: k.code, name: `pc${i}` } });
  }
  eq(`${MAX_AGENTS} agents at most`, (await d.req('/hermes-code', { method: 'POST', key: R, body: { agent: 'one-more' } })).status, 409);
  eq('a bad name is refused', (await d.req('/hermes-code', { method: 'POST', key: R, body: { agent: '!!!' } })).status, 400);
}

console.log(`agents: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
