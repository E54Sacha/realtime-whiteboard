import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CLOSE, LIMITS, type ClientMessage, type ServerMessage, type Stroke } from "../shared/protocol";

const SITE = "https://board.example";

async function newRoom(): Promise<string> {
  const response = await exports.default.fetch(`${SITE}/api/rooms`, { method: "POST" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** A visitor: a real WebSocket, and the messages it has received. */
class Visitor {
  received: ServerMessage[] = [];
  closed: number | null = null;

  private constructor(private socket: WebSocket) {
    socket.accept();
    socket.addEventListener("message", (e) => {
      this.received.push(JSON.parse(e.data as string));
    });
    socket.addEventListener("close", (e) => {
      this.closed = e.code;
    });
  }

  static async open(room: string): Promise<Visitor> {
    const response = await exports.default.fetch(`${SITE}/api/rooms/${room}`, { headers: { Upgrade: "websocket" } });
    expect(response.status).toBe(101);
    return new Visitor(response.webSocket!);
  }

  static async join(room: string, name: string): Promise<Visitor> {
    const visitor = await Visitor.open(room);
    visitor.send({ type: "join", name });
    await visitor.next("welcome");
    return visitor;
  }

  send(message: ClientMessage) {
    this.sendRaw(JSON.stringify(message));
  }
  sendRaw(text: string) {
    this.socket.send(text);
  }
  leave() {
    this.socket.close(1000, "bye");
  }

  /** The first message of this type, waiting for it if needed; it's then removed from the list. */
  async next<T extends ServerMessage["type"]>(type: T): Promise<Extract<ServerMessage, { type: T }>> {
    await expect.poll(() => this.received.some((m) => m.type === type), { message: `waiting for "${type}"` }).toBe(true);
    const index = this.received.findIndex((m) => m.type === type);
    return this.received.splice(index, 1)[0] as Extract<ServerMessage, { type: T }>;
  }
}

const stroke = (id: string): Stroke => ({ id: `stroke-${id}`, color: "#2563eb", size: 14, points: [[10, 20], [30, 40]] });

describe("a room", () => {
  it("introduces people to each other", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    const bo = await Visitor.open(room);
    bo.send({ type: "join", name: "  Bo " });

    const welcome = await bo.next("welcome");
    expect(welcome.people.map((p) => p.name)).toEqual(["Ana", "Bo"]);
    const { person } = await ana.next("joined");
    expect(person).toEqual(welcome.people[1]);
    expect(person.id).toBe(welcome.you);
    expect(welcome.people[0]!.color).not.toBe(welcome.people[1]!.color);

    bo.leave();
    expect((await ana.next("left")).id).toBe(person.id);
  });

  it("gives everyone the same items in the same order", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    ana.send({ type: "add", stroke: stroke("ana") });
    bo.send({ type: "add", stroke: stroke("bo") });

    const seenBy = async (v: Visitor) => [(await v.next("added")).item, (await v.next("added")).item];
    const [a, b] = [await seenBy(ana), await seenBy(bo)];
    expect(a).toEqual(b);
    expect(a[0]!.seq).toBeLessThan(a[1]!.seq);

    const late = await Visitor.open(room);
    late.send({ type: "join", name: "Late" });
    expect((await late.next("welcome")).items).toEqual(a);
  });

  it("shows cursors and unfinished lines to the others only, and doesn't save them", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    ana.send({ type: "cursor", at: [5, 6] });
    ana.send({ type: "preview", stroke: stroke("live") });
    expect((await bo.next("cursor")).at).toEqual([5, 6]);
    expect((await bo.next("preview")).stroke).toEqual(stroke("live"));
    expect(ana.received.map((m) => m.type)).toEqual(["joined"]);

    const late = await Visitor.open(room);
    late.send({ type: "join", name: "Late" });
    expect((await late.next("welcome")).items).toEqual([]);
  });

  it("saves an item once, even if it's sent twice", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    ana.send({ type: "add", stroke: stroke("same") });
    ana.send({ type: "add", stroke: stroke("same") });
    ana.send({ type: "add", stroke: stroke("other") });
    expect((await ana.next("added")).item.id).toBe("stroke-same");
    expect((await ana.next("added")).item.id).toBe("stroke-other");
  });

  it("remembers the board and the people after it was removed from memory", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    ana.send({ type: "add", stroke: stroke("before") });
    await bo.next("added");

    await evictDurableObject(env.ROOMS.getByName(room)); // the connections stay open

    bo.send({ type: "add", stroke: stroke("after") });
    await ana.next("added"); // "before"
    expect((await ana.next("added")).item.id).toBe("stroke-after");
    const late = await Visitor.open(room);
    late.send({ type: "join", name: "Late" });
    const welcome = await late.next("welcome");
    expect(welcome.items.map((i) => i.id)).toEqual(["stroke-before", "stroke-after"]);
    expect(welcome.people.map((p) => p.name).sort()).toEqual(["Ana", "Bo", "Late"]);
  });

  it("doesn't let someone block another person's line by copying its id", async () => {
    const room = await newRoom();
    const [ana, eve] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Eve")];
    ana.send({ type: "preview", stroke: stroke("ana") });
    const { id } = (await eve.next("preview")).stroke;
    eve.send({ type: "add", stroke: { ...stroke("eve"), id } });
    const first = (await ana.next("added")).item;
    ana.send({ type: "add", stroke: stroke("ana") });
    const second = (await ana.next("added")).item;
    expect(second.id).toBe(id);
    expect(second.by).not.toBe(first.by);
  });

  it("refuses more lines when the board is too heavy, and still opens", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    const points = Array.from({ length: LIMITS.points }, (_, i): [number, number] => [1000 + i, 1000]);
    const enough = Math.ceil(LIMITS.boardLength / JSON.stringify(points).length);
    for (let i = 0; i < enough; i++) ana.send({ type: "add", stroke: { ...stroke(`big-${i}`), points } });
    await expect.poll(() => ana.closed, { timeout: 10_000 }).toBe(CLOSE.boardFull);

    const late = await Visitor.join(room, "Late");
    late.send({ type: "cursor", at: [1, 1] });
    expect(late.closed).toBe(null);
  }, 20_000);

  it("is full at some point", async () => {
    const room = await newRoom();
    for (let i = 0; i < LIMITS.people; i++) await Visitor.join(room, `Person ${i}`);
    const extra = await Visitor.open(room);
    extra.send({ type: "join", name: "One too many" });
    await expect.poll(() => extra.closed).toBe(CLOSE.roomFull);
  });
});

describe("a bad message", () => {
  it.each([
    ["not JSON", "hello"],
    ["an unknown type", '{"type":"explode"}'],
    ["a point outside the board", '{"type":"cursor","at":[-1,5]}'],
    ["a colour that isn't in the palette", JSON.stringify({ type: "add", stroke: { ...stroke("x"), color: "url(evil)" } })],
    ["a second join", '{"type":"join","name":"Again"}'],
    ["a huge message", JSON.stringify({ type: "join", name: "x".repeat(LIMITS.messageLength) })],
  ])("%s: disconnects its sender and nobody else", async (_, text) => {
    const room = await newRoom();
    const [ana, bad] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bad")];
    bad.sendRaw(text);
    await expect.poll(() => bad.closed).toBe(CLOSE.badMessage);
    await ana.next("left");
    ana.send({ type: "add", stroke: stroke("fine") });
    expect((await ana.next("added")).item.id).toBe("stroke-fine");
  });

  it("from someone who hasn't joined is refused", async () => {
    const stranger = await Visitor.open(await newRoom());
    stranger.send({ type: "add", stroke: stroke("ghost") });
    await expect.poll(() => stranger.closed).toBe(CLOSE.badMessage);
  });
});

describe("a room's life", () => {
  const status = async (room: string) => (await exports.default.fetch(`${SITE}/api/rooms/${room}`)).status;

  it("doesn't start from a made-up address", async () => {
    expect(await status("A".repeat(22))).toBe(404);
    expect(await status("short")).toBe(404);
    expect(await status(await newRoom())).toBe(204);
  });

  it("ends 24 hours after the last person left, not before", async () => {
    const room = await newRoom();
    const stub = env.ROOMS.getByName(room);
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    bo.leave();
    await ana.next("left");
    await runDurableObjectAlarm(stub); // jumps to the end of the 24 hours
    expect(await status(room)).toBe(204); // Ana is still here
    ana.leave();
    await expect
      .poll(async () => {
        await runDurableObjectAlarm(stub);
        return status(room);
      })
      .toBe(404);
  });

  it("can't be used by another website", async () => {
    const response = await exports.default.fetch(`${SITE}/api/rooms`, { method: "POST", headers: { Origin: "https://evil.example" } });
    expect(response.status).toBe(403);
  });
});
