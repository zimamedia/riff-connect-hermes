// The Worker: one Durable Object holds the whole connector (keys, waiting card requests,
// tool steps) in its own SQLite storage, on your Cloudflare account, and the WebSockets
// the riff-connect-hermes plugin keeps open, one per agent (0.4). See core.js and relay.js.

import { DurableObject } from 'cloudflare:workers';
import { createInbox } from './core.js';
import { createRelay } from './relay.js';

const TAG = 'hermes';
const agentTag = (slug) => `agent:${slug}`;

export class Inbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.relay = createRelay({
      // 0.4: each agent's socket carries its own tag. A socket from 0.3 (no agent tag) is the first agent's.
      socket: (slug) => (slug ? ctx.getWebSockets(agentTag(slug))[0] : null) || (slug == null || slug === this.first() ? ctx.getWebSockets(TAG).find((ws) => !this.agentOf(ws)) || null : null),
      onFrame: (f, slug) => this.inbox.onFrame(f, slug),
    });
    this.inbox = createInbox((query, ...params) => ctx.storage.sql.exec(query, ...params).toArray(), env, Date.now, {
      relay: this.relay,
      link: (request, slug) => this.link(slug),
      unlink: (slug) => this.unlink(slug),
    });
    // The plugin's keep-alive pings are answered without waking the Durable Object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  fetch(request) {
    return this.inbox.handle(request);
  }

  first() {
    try {
      return this.ctx.storage.sql.exec('SELECT slug FROM agents ORDER BY at, slug LIMIT 1').toArray()[0]?.slug || null;
    } catch {
      return null;
    }
  }

  agentOf(ws) {
    const t = this.ctx.getTags(ws).find((x) => x.startsWith('agent:'));
    return t ? t.slice(6) : null;
  }

  // One socket per agent: a new connection replaces only that agent's old one.
  link(slug) {
    const first = this.first();
    for (const old of this.ctx.getWebSockets(TAG)) {
      const a = this.agentOf(old);
      if (a === slug || (!a && (slug === first || !first))) {
        try {
          old.close(4000, 'Replaced by a newer connection.');
        } catch {}
      }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [TAG, agentTag(slug)]);
    return new Response(null, { status: 101, webSocket: client });
  }

  // An agent was removed in Riff: its socket closes.
  unlink(slug) {
    for (const ws of this.ctx.getWebSockets(agentTag(slug))) {
      try {
        ws.close(4001, 'This agent was removed in Riff.');
      } catch {}
    }
  }

  webSocketMessage(ws, message) {
    this.relay.onMessage(message, this.agentOf(ws) || this.first());
  }

  webSocketClose(ws) {
    this.relay.onClose(this.agentOf(ws) || this.first());
  }

  webSocketError(ws) {
    this.relay.onClose(this.agentOf(ws) || this.first());
  }
}

export default {
  fetch(request, env) {
    return env.INBOX.get(env.INBOX.idFromName('inbox')).fetch(request);
  },
};
