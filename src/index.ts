import { DurableObject } from "cloudflare:workers";

const BOT = "Grog";
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const QUIET_MS = 90_000; // Grog mutters if the room is silent this long
const HISTORY = 30; // messages fed to the model
const BACKLOG = 50; // messages sent to a newcomer
const MAX_TEXT = 400;
const MIN_GAP_MS = 800; // per-socket flood guard

type Attachment = { name: string; last: number; room: string };
type RoomCount = { name: string; here: number };
type Line = { who: string; text: string };
type Reply = { reply?: string; mood?: number; remember?: string };

// Worker entry: static assets are served automatically from ./public;
// only /ws/<room> reaches this code, and each room name is its own Durable Object.
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const m = path.match(/^\/ws\/([a-z0-9-]{1,32})$/);
    if (!m && path !== "/lobby") return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    // One Lobby for the whole app; one Tavern per room name.
    return m ? env.TAVERN.getByName(m[1]).fetch(request) : env.LOBBY.getByName("lobby").fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class Tavern extends DurableObject<Env> {
  sql: SqlStorage;
  busy = false; // Grog is mid-reply
  again = false; // more chatter arrived while he was talking

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, who TEXT, text TEXT);
      CREATE TABLE IF NOT EXISTS patrons  (name TEXT PRIMARY KEY, visits INTEGER, last_seen INTEGER, facts TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS state    (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  // ---- connection lifecycle (WebSocket Hibernation API) ----

  async fetch(request: Request) {
    const url = new URL(request.url);
    const room = url.pathname.slice("/ws/".length);
    const name = (url.searchParams.get("name") || "").trim().slice(0, 24);
    if (!name || name.toLowerCase() === BOT.toLowerCase()) {
      return new Response("Pick another name", { status: 400 });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ name, last: 0, room } satisfies Attachment);

    const visits = this.sql.exec<{ visits: number }>(
      `INSERT INTO patrons (name, visits, last_seen) VALUES (?, 1, ?)
       ON CONFLICT(name) DO UPDATE SET visits = visits + 1, last_seen = excluded.last_seen
       RETURNING visits`, name, Date.now()).one().visits;

    const backlog = this.sql.exec<{ ts: number; who: string; text: string }>(
      `SELECT * FROM (SELECT ts, who, text FROM messages ORDER BY id DESC LIMIT ?) ORDER BY ts`, BACKLOG).toArray();
    server.send(JSON.stringify({ type: "hello", backlog, mood: this.mood() }));

    this.post("*", `${name} walks in${visits > 1 ? ` (visit #${visits})` : " for the first time"}.`);
    this.presence();
    this.report(room);
    this.ctx.waitUntil(this.respond());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    const me: Attachment = ws.deserializeAttachment();
    let text: string;
    try { text = String(JSON.parse(raw).text || "").trim().slice(0, MAX_TEXT); } catch { return; }
    if (!text || Date.now() - me.last < MIN_GAP_MS) return;
    ws.serializeAttachment({ ...me, last: Date.now() } satisfies Attachment);

    this.post(me.name, text);
    await this.respond();
  }

  async webSocketClose(ws: WebSocket) {
    this.leave(ws);
  }

  async webSocketError(ws: WebSocket) {
    this.leave(ws);
  }

  leave(ws: WebSocket) {
    const { name, room }: Attachment = ws.deserializeAttachment();
    this.post("*", `${name} leaves.`);
    this.presence(ws);
    this.report(room, ws);
  }

  // Fires after QUIET_MS of silence (rescheduled by every post).
  async alarm() {
    if (this.ctx.getWebSockets().length === 0) return;
    await this.respond("The room has gone quiet for a while. Break the silence your own way — a story, a complaint, a rumor, or a jab at someone present.");
  }

  // ---- the room ----

  post(who: string, text: string) {
    const ts = Date.now();
    this.sql.exec(`INSERT INTO messages (ts, who, text) VALUES (?, ?, ?)`, ts, who, text);
    this.broadcast({ type: "msg", ts, who, text });
    // Only humans reset the quiet timer, so Grog never keeps himself chatting in an empty-ish room.
    if (who !== BOT) this.ctx.storage.setAlarm(ts + QUIET_MS);
  }

  broadcast(obj: object, except?: WebSocket) {
    const data = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(data); } catch { /* socket already gone */ }
    }
  }

  present(except?: WebSocket): string[] {
    const names = this.ctx.getWebSockets().filter((ws) => ws !== except)
      .map((ws) => (ws.deserializeAttachment() as Attachment).name);
    return [...new Set(names)];
  }

  presence(except?: WebSocket) {
    this.broadcast({ type: "presence", names: this.present(except) }, except);
  }

  // Tell the Lobby our head-count: a Durable Object calling another one over RPC.
  // Fire-and-forget so a Lobby hiccup never blocks the room.
  report(room: string, except?: WebSocket) {
    const lobby = this.env.LOBBY.getByName("lobby");
    this.ctx.waitUntil(lobby.report(room, this.present(except).length, Date.now()).catch((err) => console.error("Lobby unreachable:", err)));
  }

  mood(): number {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM state WHERE k = 'mood'`).toArray()[0];
    return row ? Number(row.v) : 0;
  }

  // ---- Grog ----

  // Single-flight: Durable Objects are single-threaded, but awaiting the AI call lets
  // other messages arrive. Instead of replying to each, we reply once more at the end.
  async respond(nudge?: string) {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      do {
        this.again = false;
        await this.speak(nudge);
        nudge = undefined;
      } while (this.again);
    } catch (err) {
      console.error("Grog choked:", err);
      this.broadcast({ type: "msg", ts: Date.now(), who: "*", text: `${BOT} stares blankly into the middle distance.` });
    } finally {
      this.busy = false;
      this.broadcast({ type: "typing", on: false });
    }
  }

  async speak(nudge?: string) {
    const here = this.present();
    if (here.length === 0) return;
    this.broadcast({ type: "typing", on: true });

    const history = this.sql.exec<Line & { id: number }>(
      `SELECT * FROM (SELECT id, who, text FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id`, HISTORY).toArray();
    const lastHuman = [...history].reverse().find((m) => m.who !== BOT && m.who !== "*")?.who;

    const patrons = here.map((n) => {
      const p = this.sql.exec<{ visits: number; facts: string }>(`SELECT visits, facts FROM patrons WHERE name = ?`, n).toArray()[0];
      const facts = p?.facts ? ` You remember: ${p.facts.split("\n").join("; ")}.` : "";
      return `- ${n} (visit #${p?.visits ?? 1}).${facts}`;
    }).join("\n");

    const mood = this.mood();
    const system = `You are ${BOT}, the half-orc barkeep of "The Leaky Flagon", a tavern that exists in one room of the internet.
You are gruff, theatrical, nosy and secretly sentimental. You have a long memory and love bringing up things patrons told you before.
Reply in 1-3 short sentences, fully in character; you may describe actions in *asterisks*. Never mention being an AI or a program.
Your current mood is ${mood} on a scale from -5 (furious) to 5 (jolly). Let it color your tone, and let the conversation shift it.

Patrons in the room right now:
${patrons}

Lines starting with "*" are narration, not speech.
Respond ONLY with JSON: {"reply": string, "mood": integer from -5 to 5 (your mood after this), "remember": a short fact worth remembering about ${lastHuman ?? "the last speaker"} from what they just said, or "" if nothing new}.`;

    const transcript = history.map((m) => (m.who === "*" ? `* ${m.text}` : `${m.who}: ${m.text}`)).join("\n");
    const user = `${transcript}\n\n${nudge ?? `Respond as ${BOT}.`}`;

    const result = await this.env.AI.run(MODEL, {
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: 300,
      response_format: {
        type: "json_schema",
        json_schema: {
          type: "object",
          properties: { reply: { type: "string" }, mood: { type: "integer" }, remember: { type: "string" } },
          required: ["reply", "mood", "remember"],
        },
      },
    });

    const out = parseReply(typeof result === "object" && "response" in result ? result.response : result);
    if (!out.reply) return;

    this.post(BOT, out.reply.slice(0, 600));

    if (typeof out.mood === "number" && Number.isFinite(out.mood)) {
      const next = Math.max(-5, Math.min(5, Math.round(out.mood)));
      this.sql.exec(`INSERT OR REPLACE INTO state (k, v) VALUES ('mood', ?)`, String(next));
      this.broadcast({ type: "mood", mood: next });
    }

    const fact = typeof out.remember === "string" ? out.remember.trim().slice(0, 160) : "";
    if (fact && lastHuman) {
      const old = this.sql.exec<{ facts: string }>(`SELECT facts FROM patrons WHERE name = ?`, lastHuman).toArray()[0]?.facts ?? "";
      const facts = [...old.split("\n").filter(Boolean), fact].slice(-6).join("\n");
      this.sql.exec(`UPDATE patrons SET facts = ? WHERE name = ?`, facts, lastHuman);
    }
  }
}

// The Lobby: a single Durable Object that every room reports its head-count to,
// and that pushes the live room list to anyone watching.
export class Lobby extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (name TEXT PRIMARY KEY, here INTEGER NOT NULL, ts INTEGER NOT NULL)`);
  }

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "rooms", rooms: this.rooms() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // Called by Tavern over RPC. Reports from one room can arrive out of order,
  // so an older report never overwrites a newer one.
  async report(name: string, here: number, ts: number) {
    this.sql.exec(
      `INSERT INTO rooms (name, here, ts) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET here = excluded.here, ts = excluded.ts WHERE excluded.ts >= rooms.ts`,
      name, here, ts);
    const data = JSON.stringify({ type: "rooms", rooms: this.rooms() });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch {}
    }
  }

  rooms(): RoomCount[] {
    return this.sql.exec<RoomCount>(`SELECT name, here FROM rooms WHERE here > 0 ORDER BY here DESC, name`).toArray();
  }
}

// Workers AI returns an object in JSON mode, but be forgiving if a model hands back a string.
function parseReply(response: unknown): Reply {
  if (response && typeof response === "object") return response as Reply;
  const s = String(response ?? "");
  try { return JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); } catch { return { reply: s.trim() }; }
}
