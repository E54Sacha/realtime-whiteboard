import { DurableObject } from "cloudflare:workers";
import { CLOSE, clientMessage, LIMITS, type Item, type Person, type ServerMessage, type Stroke } from "../shared/protocol";

const KEEP = 24 * 60 * 60 * 1000; // an empty room is erased after 24 hours
const PEOPLE_COLORS = ["#e11d48", "#0284c7", "#16a34a", "#c2410c", "#7c3aed", "#0f766e", "#a16207", "#be185d"];

/** One room. All its messages arrive here one after the other, which is what puts everyone's changes in one order.
 *
 *  When nobody does anything, Cloudflare removes this object from memory but keeps the connections open ("hibernation").
 *  So nothing important lives in a variable: items are in SQLite, and each person is attached to their connection. */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered without waking the room: lets the page notice a dead connection.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async create(): Promise<void> {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS items (
      seq    INTEGER PRIMARY KEY AUTOINCREMENT,
      id     TEXT NOT NULL,
      person TEXT NOT NULL,
      stroke TEXT NOT NULL,
      UNIQUE (person, id) -- ids are chosen by the pages: nobody can take someone else's
    )`);
    this.ctx.storage.kv.put("created", Date.now());
    await this.ctx.storage.setAlarm(Date.now() + KEEP);
  }

  /** Opens the WebSocket: the browser sends a normal HTTP request asking to "upgrade", and 101 means "yes, switching". */
  async fetch(request: Request): Promise<Response> {
    // A room exists only if it was created here: a made-up or erased address must not become a new room.
    if (!this.ctx.storage.kv.get("created")) return new Response("No such room", { status: 404 });
    // A plain request answers "does this room exist?": a browser doesn't tell the page why a WebSocket was refused.
    if (request.headers.get("Upgrade") !== "websocket") return new Response(null, { status: 204 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const message = parse(data);
    const person = whois(socket);
    if (!message || (message.type === "join") === (person !== null)) {
      return socket.close(CLOSE.badMessage, "Message refused"); // unreadable, or not joined yet, or joined twice
    }

    switch (message.type) {
      case "join":
        return this.join(socket, message.name);
      case "cursor":
        return this.send({ type: "cursor", id: person!.id, at: message.at }, socket);
      case "preview":
        return this.send({ type: "preview", id: person!.id, stroke: message.stroke }, socket);
      case "add":
        return this.add(socket, person!, message.stroke);
    }
  }

  private async join(socket: WebSocket, name: string): Promise<void> {
    const others = this.people();
    if (others.length >= LIMITS.people) return socket.close(CLOSE.roomFull, "This room is full");

    const free = PEOPLE_COLORS.find((c) => !others.some((p) => p.color === c));
    const color = free ?? PEOPLE_COLORS[others.length % PEOPLE_COLORS.length]!;
    const person: Person = { id: crypto.randomUUID(), name, color };
    socket.serializeAttachment(person);
    const items = this.items();
    socket.send(JSON.stringify({ type: "welcome", you: person.id, people: [...others, person], items } satisfies ServerMessage));
    this.send({ type: "joined", person }, socket);
    // Always keep an alarm planned: if the server restarts without telling us people left, the room still gets erased.
    await this.ctx.storage.setAlarm(Date.now() + KEEP);
  }

  private add(socket: WebSocket, person: Person, stroke: Stroke): void {
    const { sql, kv } = this.ctx.storage;
    // Kept up to date here, because counting would read the whole board again for each new line.
    const used = kv.get<{ items: number; length: number }>("used") ?? { items: 0, length: 0 };
    const text = JSON.stringify(stroke);
    if (used.items >= LIMITS.items || used.length + text.length > LIMITS.boardLength) {
      return socket.close(CLOSE.boardFull, "This board is full");
    }
    // The same item sent twice by the same person is saved once.
    const saved = sql
      .exec<{ seq: number }>(
        "INSERT INTO items (id, person, stroke) VALUES (?, ?, ?) ON CONFLICT (person, id) DO NOTHING RETURNING seq",
        stroke.id,
        person.id,
        text,
      )
      .toArray()[0];
    if (!saved) return;
    kv.put("used", { items: used.items + 1, length: used.length + text.length });
    // Everyone, the author included: that's how their page learns the item's number.
    this.send({ type: "added", item: { ...stroke, seq: saved.seq, by: person.id } });
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    const person = whois(socket);
    if (person) this.send({ type: "left", id: person.id }, socket);
    if (this.people(socket).length === 0) await this.ctx.storage.setAlarm(Date.now() + KEEP);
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

  private items(): Item[] {
    return this.ctx.storage.sql
      .exec<{ seq: number; person: string; stroke: string }>("SELECT seq, person, stroke FROM items ORDER BY seq")
      .toArray()
      .map((row) => ({ ...(JSON.parse(row.stroke) as Stroke), seq: row.seq, by: row.person }));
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

const whois = (socket: WebSocket): Person | null => socket.deserializeAttachment() as Person | null;

function parse(data: string | ArrayBuffer) {
  if (typeof data !== "string" || data.length > LIMITS.messageLength) return null;
  try {
    return clientMessage.safeParse(JSON.parse(data)).data ?? null;
  } catch {
    return null;
  }
}
