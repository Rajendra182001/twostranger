# TwoStrangers clone — Cloudflare Workers + Durable Objects

Anonymous 1-to-1 random text chat. Static UI served by Workers Static Assets, real-time matching
and message relay over WebSockets through a single Durable Object (Hibernation API, so idle sockets are free).
The stranger's country comes from Cloudflare's `request.cf.country`.

## Run & deploy
```bash
npm install
npx wrangler login
npm run dev        # http://localhost:8787 — open two tabs to chat with yourself
npm run deploy     # publishes to https://twostrangers-clone.<your-subdomain>.workers.dev
```
Durable Objects with SQLite storage work on the Workers Free plan.

## Structure
- `public/index.html` — landing page + chat UI (vanilla JS, no build step)
- `src/index.ts` — Worker routes `/ws` to the `Lobby` Durable Object, which pairs, relays, handles Skip/leave, and broadcasts the online count every 10 s
- `wrangler.jsonc` — assets, DO binding, migration

## Protocol (JSON over WebSocket)
Client → server: `{t:"msg",text}` · `{t:"typing"}` · `{t:"next"}`
Server → client: `{t:"waiting"}` · `{t:"matched",country}` · `{t:"msg",text}` · `{t:"typing"}` · `{t:"left"}` · `{t:"count",online}`

## Scaling notes
One Durable Object comfortably handles thousands of concurrent sockets. For tens of thousands, shard into
several lobbies (e.g. `idFromName("lobby-" + n)`) and add rate limiting / moderation before going big.

## Country detection & testing
Each person's country is read from their own connection (`request.cf.country`) at Cloudflare's edge, and the
stranger they're paired with sees it. Everyone joins one global lobby, so people from any country get matched.
Locally, both tabs come from your own connection, so they show the same country. To fake one, open
`http://localhost:8787/?cc=US` in one tab and `http://localhost:8787/?cc=JP` in another (only works on localhost).

## Visitor tracking
Every page load calls `POST /api/visit`. The lobby Durable Object keeps these counters in its storage,
so they survive restarts and redeploys:
- `visits`: total page loads
- `uniques`: unique visitors (first visit sets a 1-year `ts_v` cookie)
- `today`: page loads today (UTC)
- `chats`: conversations started (each match counts once)

Obvious bots are ignored. See the live numbers at `/api/stats`.
The landing page shows unique visitors and chats started under the button.
For deeper analytics (countries, referrers, devices), also turn on the free Cloudflare Web Analytics
in the dashboard under Analytics & Logs, then Web Analytics. It needs no code changes.
