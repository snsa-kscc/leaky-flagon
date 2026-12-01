# Handover — The Leaky Flagon

A toy project for playing with **Cloudflare Durable Objects**: a multiplayer tavern chat where every room is a Durable Object and an AI barkeep, **Grog**, remembers patrons, keeps a persistent mood, and speaks up when the room goes quiet.

_Last updated: 2026-12-01_

## Status

| Area | State |
|---|---|
| Worker + Durable Object (rooms, WebSockets, SQLite, alarms) | ✅ Built and tested locally |
| Frontend (`public/index.html`) | ✅ Built; served from static assets |
| Grog's AI replies (Workers AI) | ⚠️ Written but **never run**: needs `wrangler login` first |
| Deploy to Cloudflare | ✅ https://leaky-flagon.eklektik909.workers.dev, behind Cloudflare Access (Zero Trust team `2s2`, app "Leaky Flagon", allow policy for the owner's email only) |

## Next steps

1. Log in (opens the browser): `pnpm exec wrangler login`
2. Run locally with the real AI: `pnpm dev` → http://localhost:3000 (open two tabs with different names to see multiplayer)
3. Check that Grog's JSON replies parse well (see "Risks" below), then deploy: `pnpm run deploy` → `https://leaky-flagon.<subdomain>.workers.dev`
4. Watch logs live: `pnpm tail`

Package manager is **pnpm**. Wrangler and TypeScript are project devDependencies (`pnpm exec wrangler …`). The `esbuild` and `workerd` build scripts are approved via `allowBuilds` in `pnpm-workspace.yaml`.

**TypeScript**: the Worker is `src/index.ts`. Binding types live in the generated `worker-configuration.d.ts`; rerun `pnpm cf-typegen` after editing `wrangler.jsonc`. Typecheck with `pnpm typecheck`.

**Local dev and Access**: `env.AI` is a remote binding, and Wrangler reaches it through the workers.dev hostname, which Access protects. `pnpm dev` therefore needs an Access service token ("leaky-flagon wrangler dev", 1-year expiry, attached to the app by the "wrangler dev token" Service Auth policy) in a git-ignored `.env` as `CLOUDFLARE_ACCESS_CLIENT_ID` / `CLOUDFLARE_ACCESS_CLIENT_SECRET`. On a new machine, create a new token rather than copying the secret around.

## Architecture

```
browser ──ws──▶ Worker (src/index.ts default export)
                 │  /ws/<room>  → env.TAVERN.getByName(room).fetch()
                 │  /lobby      → env.LOBBY.getByName("lobby").fetch()
                 │  everything else → static assets from ./public
                 ▼
          Tavern Durable Object (one per room name)
            ├─ WebSocket Hibernation API (ctx.acceptWebSocket, webSocketMessage/Close/Error)
            ├─ SQLite (ctx.storage.sql): messages, patrons(visits, facts), state(mood)
            ├─ Alarm: 90 s after the last *human* message → Grog speaks unprompted
            ├─ env.AI.run(llama-3.3-70b-instruct-fp8-fast, JSON-schema output)
            └─ on join/leave: RPC lobby.report(room, head-count, ts)
                 ▼
          Lobby Durable Object (single instance, name "lobby")
            ├─ SQLite: rooms(name, here, ts); older reports never overwrite newer ones
            └─ pushes the list of non-empty rooms to every /lobby WebSocket
```

- **Lobby counts can go stale** if a room's sockets are dropped without a close event (e.g. during a deploy). The count corrects itself on that room's next join or leave.

- **Rooms**: the URL hash picks the room (`/#cellar`). Room names must match `[a-z0-9-]{1,32}`.
- **Identity**: just a name in a query param, saved in `localStorage`. There is no auth, so whoever uses a name gets that name's memories. The name "Grog" is rejected (400).
- **Grog's output** is JSON `{reply, mood, remember}`. `mood` is clamped to −5…5 and saved. `remember` is added to the last human speaker's facts (the newest 6 are kept). `parseReply()` falls back to raw text if the model returns a string instead.
- **One reply at a time** (`respond()`): while the AI call is awaited, new messages can arrive. They set `again`, and Grog replies once more at the end instead of once per message.
- **Flood guard**: messages under 800 ms apart on the same socket are ignored; text is capped at 400 chars.
- **Failure mode**: if the AI call throws, everyone sees "Grog stares blankly into the middle distance." and the chat keeps working.

Tunables are the constants at the top of `src/index.ts` (`MODEL`, `QUIET_MS`, `HISTORY`, `BACKLOG`, …).

## Verified

Run locally with the AI binding removed and two scripted WebSocket clients:
- **Rooms**: joins, the message to everyone, leaves, and the list of who's in the room all worked.
- **Memory**: visit counts and history persisted across reconnects.
- **Bad requests**: `?name=grog` → 400, no upgrade → 426, bad room name → 404, `/` → 200.
- **AI failure**: shows the "stares blankly" message and the chat continues.

Gotcha: `wrangler dev` **exits immediately** when you're not logged in, because the AI binding is always remote. To test only the Durable Object side without logging in, use a temporary config with the `"ai"` line removed: `grep -v '"ai"' wrangler.jsonc > wrangler.noai.jsonc && npx wrangler dev -c wrangler.noai.jsonc` (delete the file afterwards).

## Risks / open questions

- **Never run against the real model.** JSON-mode output shape (`result.response` as an object vs a string) is handled both ways, but the persona and prompt quality haven't been tried yet.
- **Access is the only gate.** The Worker itself does not verify the Access JWT, and display names are still free text, so anyone added to the Access policy can use any name (and its memories). Without Access, anyone with the link can chat and use up the free Workers AI quota (10k neurons a day, roughly a few hundred replies). When the quota runs out, Grog just "stares blankly". The free plan won't bill you.
- **Duplicate leave message**: if both `webSocketError` and `webSocketClose` fire for one socket, "X leaves." may show up twice. This is cosmetic.
- Every join triggers a Grog greeting, which costs one AI call.

## Ideas for later

- A second NPC who argues with Grog
- A dice or drinking game whose state lives in the Durable Object
- A lobby page listing active rooms (needs a registry, e.g. a single "directory" Durable Object)
- Simple auth or name claiming so people can't impersonate each other
