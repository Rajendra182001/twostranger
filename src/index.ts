export interface Env { LOBBY: DurableObjectNamespace }

type Att = { id: string; country: string; partner: string | null; waiting: boolean; last?: string | null };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const lobby = env.LOBBY.get(env.LOBBY.idFromName("global"));
    const json = { "content-type": "application/json", "cache-control": "no-store" };

    // Called once per page load. A 1-year cookie tells new visitors apart from returning ones.
    if (url.pathname === "/api/visit" && req.method === "POST") {
      const ua = req.headers.get("user-agent") || "";
      const isBot = /bot|crawl|spider|preview|headless/i.test(ua);
      const returning = /(?:^|;\s*)ts_v=1/.test(req.headers.get("cookie") || "");
      const r = await lobby.fetch(`https://lobby/visit?bot=${+isBot}&new=${+!returning}`);
      const headers = new Headers(json);
      if (!returning && !isBot) headers.set("set-cookie", "ts_v=1; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax");
      return new Response(r.body, { headers });
    }
    // Read-only stats: { online, visits, uniques, today, chats }
    if (url.pathname === "/api/stats" || url.pathname === "/api/online") {
      return new Response((await lobby.fetch("https://lobby/stats")).body, { headers: json });
    }
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      // Each visitor's own country, from Cloudflare's edge (per connection, not per server).
      let country = ((req.cf?.country as string) || "XX").toUpperCase();
      // Local testing only: open http://localhost:8787/?cc=BR to pretend you're in Brazil.
      const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      const cc = url.searchParams.get("cc");
      if (isLocal && cc && /^[A-Za-z]{2}$/.test(cc)) country = cc.toUpperCase();
      const fwd = new URL(req.url);
      fwd.searchParams.set("country", country);
      // One global lobby, so anyone anywhere in the world can be matched with anyone else.
      return lobby.fetch(new Request(fwd, req));
    }
    return new Response("Not found", { status: 404 }); // static files are served from /public
  },
};

// One Durable Object = the matchmaking lobby. Uses the Hibernation API so idle sockets cost nothing.
export class Lobby implements DurableObject {
  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (u.pathname === "/stats") return Response.json(await this.stats());
    if (u.pathname === "/visit") {
      if (u.searchParams.get("bot") !== "1") {
        await this.bump("visits");
        await this.bump(`day:${new Date().toISOString().slice(0, 10)}`);
        if (u.searchParams.get("new") === "1") await this.bump("uniques");
      }
      return Response.json(await this.stats());
    }
    const { 0: client, 1: server } = new WebSocketPair();
    const id = crypto.randomUUID();
    const country = new URL(req.url).searchParams.get("country") || "XX";
    this.state.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, country, partner: null, waiting: false } satisfies Att);
    this.match(server);
    if (!(await this.state.storage.getAlarm())) await this.state.storage.setAlarm(Date.now() + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Counters live in the Durable Object's built-in storage, so they survive restarts and deploys.
  private async bump(key: string) {
    const n = ((await this.state.storage.get<number>(key)) ?? 0) + 1;
    await this.state.storage.put(key, n);
  }
  private async stats() {
    const day = `day:${new Date().toISOString().slice(0, 10)}`;
    const m = await this.state.storage.get<number>(["visits", "uniques", "chats", day]);
    return {
      online: this.open().length,
      visits: m.get("visits") ?? 0,
      uniques: m.get("uniques") ?? 0,
      today: m.get(day) ?? 0,
      chats: m.get("chats") ?? 0,
    };
  }

  private open() { return this.state.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN); }
  private att(ws: WebSocket) { return ws.deserializeAttachment() as Att; }
  private set(ws: WebSocket, a: Att) { ws.serializeAttachment(a); }
  private byId(id: string) { return this.state.getWebSockets(id).find((w) => w.readyState === WebSocket.OPEN); }
  private send(ws: WebSocket, o: unknown) { try { ws.send(JSON.stringify(o)); } catch {} }

  private match(ws: WebSocket) {
    const me = this.att(ws);
    // Never instantly re-pair two people who just split up.
    const other = this.open().find((w) => {
      if (w === ws) return false;
      const a = this.att(w);
      return a?.waiting && a.id !== me.last && a.last !== me.id;
    });
    const online = this.open().length;
    if (other) {
      const o = this.att(other);
      this.set(other, { ...o, waiting: false, partner: me.id });
      this.set(ws, { ...me, waiting: false, partner: o.id });
      this.state.storage.get<number>("chats").then((n) => this.state.storage.put("chats", (n ?? 0) + 1));
      this.send(ws, { t: "matched", country: o.country, online });
      this.send(other, { t: "matched", country: me.country, online });
    } else {
      this.set(ws, { ...me, waiting: true, partner: null });
      this.send(ws, { t: "waiting", online });
    }
  }

  // Ends the current chat. The stranger who was left behind is told, then put straight back in the queue.
  private unpair(ws: WebSocket) {
    const me = this.att(ws);
    if (!me) return;
    const partnerId = me.partner;
    this.set(ws, { ...me, partner: null, waiting: false, last: partnerId ?? me.last ?? null });
    if (!partnerId) return;
    const p = this.byId(partnerId);
    if (!p) return;
    this.set(p, { ...this.att(p), partner: null, waiting: false, last: me.id });
    this.send(p, { t: "left" });
    this.match(p);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    let m: any;
    try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
    const me = this.att(ws);
    const partner = me.partner ? this.byId(me.partner) : undefined;
    if (m.t === "msg" && partner) {
      const text = String(m.text ?? "").trim().slice(0, 1000);
      if (text) this.send(partner, { t: "msg", text });
    } else if (m.t === "typing" && partner) {
      this.send(partner, { t: "typing" });
    } else if (m.t === "next") {
      this.unpair(ws);
      this.match(ws);
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.unpair(ws);
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
  }
  async webSocketError(ws: WebSocket) { this.unpair(ws); }

  // Broadcast the online count every 10s instead of on every join (keeps it cheap at scale).
  async alarm() {
    const socks = this.open();
    if (!socks.length) return;
    const msg = JSON.stringify({ t: "count", online: socks.length });
    for (const w of socks) try { w.send(msg); } catch {}
    await this.state.storage.setAlarm(Date.now() + 10_000);
  }
}
