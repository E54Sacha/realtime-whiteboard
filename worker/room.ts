import { DurableObject } from "cloudflare:workers";
import {
  CLOSE,
  clientMessage,
  LIMITS,
  type Action,
  type ChatLine,
  type Drawing,
  type Item,
  type Note,
  type NoteItem,
  type NoteRef,
  type Person,
  type ServerMessage,
} from "../shared/protocol";

const KEEP = 24 * 60 * 60 * 1000; // an empty room is erased after 24 hours
const REMEMBERED = 200; // people who left and would be recognised if they came back
const PEOPLE_COLORS = ["#e11d48", "#0284c7", "#16a34a", "#c2410c", "#7c3aed", "#0f766e", "#a16207", "#be185d"];

/** What someone asks to change on a note. */
type Wish = { at: Note["at"] } | { text: string };
/** What "undo" would undo for one person. */
type Last =
  | { type: "add"; seq: number }
  | { type: "erase"; gesture: string; seqs: number[] }
  | { type: "change"; gesture: string; seq: number; before: Wish; after: Wish }
  | null;
type ItemRow = { seq: number; person: string; stroke: string };

/** One room. All its messages arrive here one after the other, which is what puts everyone's changes in one order.
 *
 *  When nobody does anything, Cloudflare removes this object from memory but keeps the connections open ("hibernation").
 *  So nothing important lives in a variable: the board is in SQLite, and each person is attached to their connection. */
export class Room extends DurableObject<Env> {
  /** Messages each connection may still send right now. Forgetting it is harmless: a sleeping room had no flood. */
  private allowance = new WeakMap<WebSocket, { left: number; at: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered without waking the room: lets the page notice a dead connection.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (this.exists()) this.prepareTables();
  }

  async create(): Promise<void> {
    this.ctx.storage.kv.put("created", Date.now());
    this.prepareTables();
    await this.ctx.storage.setAlarm(Date.now() + KEEP);
  }

  private exists(): boolean {
    return this.ctx.storage.kv.get("created") !== undefined;
  }

  private prepareTables(): void {
    const { sql, kv } = this.ctx.storage;
    if (kv.get("tables") === 2) return;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS items (
        seq    INTEGER PRIMARY KEY AUTOINCREMENT,
        id     TEXT NOT NULL,
        person TEXT NOT NULL,
        stroke TEXT NOT NULL,
        UNIQUE (person, id) -- ids are chosen by the pages: nobody can take someone else's
      );
      -- 1: erased, but the person who erased it can still undo that.
      ALTER TABLE items ADD COLUMN gone INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE people (
        secret TEXT PRIMARY KEY,
        id     TEXT NOT NULL UNIQUE,
        color  TEXT NOT NULL,
        seen   INTEGER NOT NULL,
        n      INTEGER NOT NULL DEFAULT 0,     -- the last action handled
        last   TEXT    NOT NULL DEFAULT 'null' -- what "undo" would undo (JSON)
      );
      CREATE TABLE chat (
        seq  INTEGER PRIMARY KEY AUTOINCREMENT,
        line TEXT NOT NULL
      );
    `);
    kv.put("tables", 2);
  }

  /** Opens the WebSocket: the browser sends a normal HTTP request asking to "upgrade", and 101 means "yes, switching". */
  async fetch(request: Request): Promise<Response> {
    // A room exists only if it was created here: a made-up or erased address must not become a new room.
    if (!this.exists()) return new Response("No such room", { status: 404 });
    // A plain request answers "does this room exist?": a browser doesn't tell the page why a WebSocket was refused.
    if (request.headers.get("Upgrade") !== "websocket") return new Response(null, { status: 204 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (!this.allowed(socket)) return;
    const message = parse(data);
    const person = whois(socket);
    if (!message || (message.type === "join") === (person !== null)) {
      return socket.close(CLOSE.badMessage, "Message refused"); // unreadable, or not joined yet, or joined twice
    }

    switch (message.type) {
      case "join":
        return this.join(socket, message.secret, message.name);
      case "cursor":
        return this.send({ type: "cursor", id: person!.id, at: message.at }, socket);
      case "preview":
        return this.send({ type: "preview", id: person!.id, drawing: message.drawing }, socket);
      case "drag":
        return this.send({ type: "drag", id: person!.id, note: message.note, at: message.at }, socket);
      default:
        return this.act(socket, person!.id, message);
    }
  }

  /** At most LIMITS.perSecond messages on average. The ones over it are ignored, then their sender is disconnected. */
  private allowed(socket: WebSocket): boolean {
    const now = Date.now();
    const { left, at } = this.allowance.get(socket) ?? { left: LIMITS.burst, at: now };
    const updated = Math.min(LIMITS.burst, left + ((now - at) / 1000) * LIMITS.perSecond) - 1;
    this.allowance.set(socket, { left: updated, at: now });
    if (updated < -LIMITS.ignored && socket.readyState === WebSocket.OPEN) socket.close(CLOSE.tooFast, "Too many messages");
    return updated >= 0;
  }

  // --- People ---

  private async join(socket: WebSocket, secret: string, name: string): Promise<void> {
    const { sql } = this.ctx.storage;
    const known = sql.exec<{ id: string; color: string }>("SELECT id, color FROM people WHERE secret = ?", secret).toArray()[0];
    const others = this.people().filter((p) => p.id !== known?.id);
    if (others.length >= LIMITS.people) return socket.close(CLOSE.roomFull, "This room is full");

    const free = PEOPLE_COLORS.find((c) => !others.some((p) => p.color === c));
    const color = known?.color ?? free ?? PEOPLE_COLORS[others.length % PEOPLE_COLORS.length]!;
    const person: Person = { id: known?.id ?? crypto.randomUUID(), name, color };

    // Someone who comes back after a cut: their old connection may still look open from here.
    for (const old of this.sockets()) if (whois(old)!.id === person.id) old.close(CLOSE.replaced, "Opened again elsewhere");
    socket.serializeAttachment(person);

    sql.exec(
      "INSERT INTO people (secret, id, color, seen) VALUES (?, ?, ?, ?) ON CONFLICT (secret) DO UPDATE SET seen = excluded.seen",
      secret,
      person.id,
      color,
      Date.now(),
    );
    sql.exec(
      `DELETE FROM people WHERE id IN (
         SELECT id FROM people WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY seen DESC LIMIT -1 OFFSET ?)`,
      JSON.stringify(this.people().map((p) => p.id)),
      REMEMBERED,
    );

    const { n, last } = this.memory(person.id);
    reply(socket, {
      type: "welcome",
      you: person.id,
      people: [...others, person],
      items: this.items(),
      chat: this.chat(),
      n,
      canUndo: last !== null,
    });
    this.send({ type: "joined", person }, socket);
    // Always keep an alarm planned: if the server restarts without telling us people left, the room still gets erased.
    await this.ctx.storage.setAlarm(Date.now() + KEEP);
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    const person = whois(socket);
    const still = this.people(socket);
    if (person && !still.some((p) => p.id === person.id)) this.send({ type: "left", id: person.id }, socket);
    if (still.length === 0 && this.exists()) await this.ctx.storage.setAlarm(Date.now() + KEEP);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.webSocketClose(socket);
  }

  /** Nobody came back for 24 hours: erase everything. */
  async alarm(): Promise<void> {
    if (this.people().length > 0) return this.ctx.storage.setAlarm(Date.now() + KEEP);
    // Someone may have connected without joining: there's no room left for them.
    for (const socket of this.ctx.getWebSockets()) socket.close(CLOSE.roomGone, "This room was erased");
    await this.ctx.storage.deleteAll();
  }

  // --- Actions: each one happens exactly once ---

  private act(socket: WebSocket, person: string, action: Action): void {
    const { n, last } = this.memory(person);
    let boardFull = false;
    // A smaller number is an action sent again because our answer got lost: only the answer is missing.
    if (action.n > n) {
      let next = last;
      switch (action.type) {
        case "add": {
          const seq = this.add(person, action.drawing);
          boardFull = seq === "full";
          if (typeof seq === "number") next = { type: "add", seq };
          break;
        }
        case "erase":
          next = this.erase(action.gesture, action.seqs, last);
          break;
        case "delete":
          next = this.erase(crypto.randomUUID(), this.find(action.note).map((note) => note.seq), last);
          break;
        case "move":
        case "edit": {
          const wish = action.type === "move" ? { at: action.at } : { text: action.text };
          const changed = this.change(person, action.note, action.gesture, wish, last);
          boardFull = changed === "full";
          if (changed !== "full") next = changed;
          break;
        }
        case "undo":
          this.undo(person, last);
          next = null;
          break;
        case "chat":
          this.say(whois(socket)!, action.text);
      }
      // What was erased before can't come back any more.
      if (last?.type === "erase" && next !== last && !(next?.type === "erase" && next.gesture === last.gesture)) {
        this.forget("gone = 1 AND seq IN (SELECT value FROM json_each(?))", JSON.stringify(last.seqs));
      }
      this.ctx.storage.sql.exec("UPDATE people SET n = ?, last = ? WHERE id = ?", action.n, JSON.stringify(next), person);
    }
    reply(socket, { type: "ack", n: action.n, ...(boardFull && { boardFull }) });
  }

  private memory(person: string): { n: number; last: Last } {
    const row = this.ctx.storage.sql.exec<{ n: number; last: string }>("SELECT n, last FROM people WHERE id = ?", person).one();
    return { n: row.n, last: JSON.parse(row.last) as Last };
  }

  private add(person: string, drawing: Drawing | Note): number | "full" | "known" {
    const added = drawing.kind === "note" ? { ...drawing, top: Date.now() } : drawing;
    const text = JSON.stringify(added);
    const full = () => {
      const { items, length } = this.used();
      return items >= LIMITS.items || length + text.length > LIMITS.boardLength;
    };
    if (full()) this.forget("gone = 1"); // erased items make room before we refuse a new one
    if (full()) return "full";

    const saved = this.ctx.storage.sql
      .exec<{ seq: number; length: number }>(
        `INSERT INTO items (id, person, stroke) VALUES (?, ?, ?) ON CONFLICT (person, id) DO NOTHING
         RETURNING seq, length(stroke) AS length`,
        drawing.id,
        person,
        text,
      )
      .toArray()[0];
    if (!saved) return "known";
    this.use(1, saved.length);
    // Everyone, the author included: that's how their page learns the item's number.
    this.send({ type: "added", items: [{ ...added, seq: saved.seq, by: person } as Item] });
    return saved.seq;
  }

  /** Hides the items; they're really deleted once this person does something else. */
  private erase(gesture: string, seqs: number[], last: Last): Last {
    const erased = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "UPDATE items SET gone = 1 WHERE gone = 0 AND seq IN (SELECT value FROM json_each(?)) RETURNING seq",
        JSON.stringify(seqs),
      )
      .toArray()
      .map((row) => row.seq);
    if (erased.length === 0) return last; // someone else was faster
    this.send({ type: "removed", seqs: erased });
    const before = last?.type === "erase" && last.gesture === gesture ? last.seqs : [];
    return { type: "erase", gesture, seqs: [...before, ...erased] };
  }

  /** The note, unless it was erased. In a list, so that "no such note" needs no special case. */
  private find({ by, id }: NoteRef): NoteItem[] {
    return this.ctx.storage.sql
      .exec<ItemRow>("SELECT seq, person, stroke FROM items WHERE person = ? AND id = ? AND gone = 0", by, id)
      .toArray()
      .map(toItem)
      .filter((item) => item.kind === "note");
  }

  /** Moves a note or changes its text. The last change to arrive wins, for everyone: they all receive it from here. */
  private change(person: string, ref: NoteRef, gesture: string, wish: Wish, last: Last): Last | "full" {
    const [note] = this.find(ref);
    if (!note) return last; // someone erased it in the meantime
    if (!this.write(person, note, wish)) return "full";
    // Going on with the same text or the same move: undo goes back to where it began, unless someone else changed the
    // note in between, because undo must not take away what they did.
    const goingOn = last?.type === "change" && last.gesture === gesture && last.seq === note.seq && holds(note, last.after);
    const before = goingOn ? last.before : "at" in wish ? { at: note.at } : { text: note.text };
    return { type: "change", gesture, seq: note.seq, before, after: wish };
  }

  private write(person: string, { seq, by, ...note }: NoteItem, wish: Wish): boolean {
    const change = "at" in wish ? { ...wish, top: Date.now() } : wish;
    const [before, after] = [JSON.stringify(note), JSON.stringify({ ...note, ...change })];
    if (after.length > before.length && this.used().length + after.length - before.length > LIMITS.boardLength) return false;
    const { sql } = this.ctx.storage;
    const length = () => sql.exec<{ length: number }>("SELECT length(stroke) AS length FROM items WHERE seq = ?", seq).one().length;
    const old = length();
    sql.exec("UPDATE items SET stroke = ? WHERE seq = ?", after, seq);
    this.use(0, length() - old);
    this.send({ type: "changed", id: person, seq, change });
    return true;
  }

  private undo(person: string, last: Last): void {
    if (last?.type === "add") {
      this.forget("seq = ?", last.seq);
      this.send({ type: "removed", seqs: [last.seq] });
    } else if (last?.type === "erase") {
      const rows = this.ctx.storage.sql
        .exec<ItemRow>(
          "UPDATE items SET gone = 0 WHERE gone = 1 AND seq IN (SELECT value FROM json_each(?)) RETURNING seq, person, stroke",
          JSON.stringify(last.seqs),
        )
        .toArray();
      if (rows.length > 0) this.send({ type: "added", items: rows.map(toItem) });
    } else if (last?.type === "change") {
      const [note] = this.items(last.seq);
      if (note?.kind === "note" && holds(note, last.after)) this.write(person, note, last.before);
    }
  }

  /** Deletes items for good. */
  private forget(where: string, ...values: (string | number)[]): void {
    const rows = this.ctx.storage.sql
      .exec<{ length: number }>(`DELETE FROM items WHERE ${where} RETURNING length(stroke) AS length`, ...values)
      .toArray();
    this.use(-rows.length, -rows.reduce((total, row) => total + row.length, 0));
  }

  private use(items: number, length: number): void {
    const used = this.used();
    this.ctx.storage.kv.put("used", { items: used.items + items, length: used.length + length });
  }

  /** The board's size, kept up to date because counting would read the whole board again for each new line. */
  private used(): { items: number; length: number } {
    return this.ctx.storage.kv.get<{ items: number; length: number }>("used") ?? { items: 0, length: 0 };
  }

  private say(person: Person, text: string): void {
    const { sql } = this.ctx.storage;
    const line = { by: person.id, name: person.name, color: person.color, text, at: Date.now() };
    const { seq } = sql.exec<{ seq: number }>("INSERT INTO chat (line) VALUES (?) RETURNING seq", JSON.stringify(line)).one();
    sql.exec("DELETE FROM chat WHERE seq <= ?", seq - LIMITS.chatLines);
    this.send({ type: "chat", line: { seq, ...line } });
  }

  // --- Reading and sending ---

  /** The whole board, or one item of it. */
  private items(seq: number | null = null): Item[] {
    return this.ctx.storage.sql
      .exec<ItemRow>("SELECT seq, person, stroke FROM items WHERE gone = 0 AND (?1 IS NULL OR seq = ?1) ORDER BY seq", seq)
      .toArray()
      .map(toItem);
  }

  private chat(): ChatLine[] {
    return this.ctx.storage.sql
      .exec<{ seq: number; line: string }>("SELECT seq, line FROM chat ORDER BY seq")
      .toArray()
      .map(({ seq, line }) => ({ seq, ...(JSON.parse(line) as Omit<ChatLine, "seq">) }));
  }

  private people(except?: WebSocket): Person[] {
    return this.sockets(except).map((s) => whois(s)!);
  }

  /** The open connections of the people who have joined. */
  private sockets(except?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets().filter((s) => s !== except && s.readyState === WebSocket.OPEN && whois(s) !== null);
  }

  private send(message: ServerMessage, except?: WebSocket): void {
    const text = JSON.stringify(message);
    for (const socket of this.sockets(except)) socket.send(text);
  }
}

const reply = (socket: WebSocket, message: ServerMessage) => socket.send(JSON.stringify(message));
const whois = (socket: WebSocket): Person | null => socket.deserializeAttachment() as Person | null;

/** Does the note still have this text, or this place? */
const holds = (note: Note, wish: Wish) =>
  "at" in wish ? note.at[0] === wish.at[0] && note.at[1] === wish.at[1] : note.text === wish.text;

function toItem({ seq, person, stroke }: ItemRow): Item {
  // The first boards had only pen lines, saved without a `kind`.
  return { kind: "pen", ...(JSON.parse(stroke) as object), seq, by: person } as Item;
}

function parse(data: string | ArrayBuffer) {
  if (typeof data !== "string" || data.length > LIMITS.messageLength) return null;
  try {
    return clientMessage.safeParse(JSON.parse(data)).data ?? null;
  } catch {
    return null;
  }
}
