import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CLOSE, LIMITS, type Action, type ClientMessage, type Drawing, type Note, type NoteItem, type NoteRef, type ServerMessage } from "../shared/protocol";

const SITE = "https://board.example";

const createRoom = (ip: string = crypto.randomUUID()) =>
  exports.default.fetch(`${SITE}/api/rooms`, { method: "POST", headers: { "CF-Connecting-IP": ip } });

async function newRoom(): Promise<string> {
  const response = await createRoom();
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

type Welcome = Extract<ServerMessage, { type: "welcome" }>;
type WithoutN<T> = T extends unknown ? Omit<T, "n"> : never;

/** A visitor: a real WebSocket, and the messages it has received. */
class Visitor {
  received: ServerMessage[] = [];
  closed: number | null = null;
  welcome!: Welcome;
  n = 0;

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
    const response = await exports.default.fetch(`${SITE}/api/rooms/${room}`, {
      headers: { Upgrade: "websocket", "CF-Connecting-IP": crypto.randomUUID() },
    });
    expect(response.status).toBe(101);
    return new Visitor(response.webSocket!);
  }

  static async join(room: string, name: string, secret: string = crypto.randomUUID()): Promise<Visitor> {
    const visitor = await Visitor.open(room);
    visitor.send({ type: "join", name, secret });
    visitor.welcome = await visitor.next("welcome");
    visitor.n = visitor.welcome.n;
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

  /** Sends an action and waits until the server has handled it. */
  async act(action: WithoutN<Action>) {
    const n = ++this.n;
    this.send({ ...action, n } as Action);
    const ack = await this.next("ack");
    expect(ack.n).toBe(n);
    return ack;
  }
  async draw(name: string): Promise<number> {
    await this.act({ type: "add", drawing: line(name) });
    const mine = this.received.findLast((m) => m.type === "added")!;
    return mine.items[0]!.seq;
  }

  /** The first message of this type, waiting for it if needed; it's then removed from the list. */
  async next<T extends ServerMessage["type"]>(type: T): Promise<Extract<ServerMessage, { type: T }>> {
    await expect.poll(() => this.received.some((m) => m.type === type), { message: `waiting for "${type}"` }).toBe(true);
    const index = this.received.findIndex((m) => m.type === type);
    return this.received.splice(index, 1)[0] as Extract<ServerMessage, { type: T }>;
  }
}

const line = (name: string): Drawing => ({
  id: `drawing-${name}`,
  kind: "pen",
  color: "#2563eb",
  size: 14,
  points: [[10, 20], [30, 40]],
});

/** What a newcomer would see. */
async function board(room: string): Promise<string[]> {
  const visitor = await Visitor.join(room, "Newcomer");
  visitor.leave();
  return visitor.welcome.items.map((item) => item.id.replace("drawing-", ""));
}

describe("a room", () => {
  it("introduces people to each other", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    const { people, you } = (await Visitor.join(room, "  Bo ")).welcome;
    expect(people.map((p) => p.name)).toEqual(["Ana", "Bo"]);
    expect(people[0]!.color).not.toBe(people[1]!.color);
    expect((await ana.next("joined")).person).toEqual(people[1]);
    expect(people[1]!.id).toBe(you);
  });

  it("says when someone leaves", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    bo.leave();
    expect((await ana.next("left")).id).toBe(bo.welcome.you);
  });

  it("gives everyone the same items in the same order", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    ana.send({ type: "add", n: 1, drawing: line("ana") });
    bo.send({ type: "add", n: 1, drawing: { id: "drawing-bo", kind: "arrow", color: "#e5383b", size: 6, from: [0, 0], to: [9, 9] } });

    const seenBy = async (v: Visitor) => [...(await v.next("added")).items, ...(await v.next("added")).items];
    const [a, b] = [await seenBy(ana), await seenBy(bo)];
    expect(a).toEqual(b);
    expect(a[0]!.seq).toBeLessThan(a[1]!.seq);
    expect((await Visitor.join(room, "Late")).welcome.items).toEqual(a);
  });

  it("shows cursors and unfinished drawings to the others only, and doesn't save them", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    ana.send({ type: "cursor", at: [5, 6] });
    ana.send({ type: "preview", drawing: line("live") });
    expect((await bo.next("cursor")).at).toEqual([5, 6]);
    expect((await bo.next("preview")).drawing).toEqual(line("live"));
    expect(ana.received.map((m) => m.type)).toEqual(["joined"]);
    expect(await board(room)).toEqual([]);
  });

  it("remembers the board and the people after it was removed from memory", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    await ana.draw("before");
    await evictDurableObject(env.ROOMS.getByName(room)); // the connections stay open
    await bo.draw("after");

    const { welcome } = await Visitor.join(room, "Late");
    expect(welcome.items.map((i) => i.id)).toEqual(["drawing-before", "drawing-after"]);
    expect(welcome.people.map((p) => p.name).sort()).toEqual(["Ana", "Bo", "Late"]);
    await ana.act({ type: "undo" });
    expect(await board(room)).toEqual(["after"]);
  });

  it("doesn't let someone block another person's line by copying its id", async () => {
    const room = await newRoom();
    const [ana, eve] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Eve")];
    await eve.draw("same");
    await ana.draw("same");
    expect(await board(room)).toEqual(["same", "same"]);
  });

  it("is full at some point", async () => {
    const room = await newRoom();
    for (let i = 0; i < LIMITS.people; i++) await Visitor.join(room, `Person ${i}`);
    const extra = await Visitor.open(room);
    extra.send({ type: "join", name: "One too many", secret: crypto.randomUUID() });
    await expect.poll(() => extra.closed).toBe(CLOSE.roomFull);
  });
});

describe("the eraser and undo", () => {
  it("anyone can erase anything, and only the person who erased can bring it back, in its old place", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    const [one, two] = [await ana.draw("1"), await ana.draw("2")];
    await bo.draw("3");
    // Two messages of one gesture.
    await bo.act({ type: "erase", gesture: "gesture-1", seqs: [one] });
    await bo.act({ type: "erase", gesture: "gesture-1", seqs: [two] });
    expect(await board(room)).toEqual(["3"]);

    await bo.act({ type: "undo" });
    expect(await board(room)).toEqual(["1", "2", "3"]);
  });

  it("undoes my last action even if someone else acted since, and never theirs", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    await ana.draw("ana1");
    await ana.draw("ana2");
    await bo.draw("bo");
    await ana.act({ type: "undo" });
    expect(await board(room)).toEqual(["ana1", "bo"]);
    await ana.act({ type: "undo" }); // one step only
    expect(await board(room)).toEqual(["ana1", "bo"]);
  });

  it("survives two people erasing the same thing", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    const seq = await ana.draw("target");
    await ana.act({ type: "erase", gesture: "gesture-a", seqs: [seq] });
    await bo.act({ type: "erase", gesture: "gesture-b", seqs: [seq] });
    await bo.act({ type: "undo" }); // Bo erased nothing: there's nothing to bring back
    expect(await board(room)).toEqual([]);
    await ana.act({ type: "undo" });
    expect(await board(room)).toEqual(["target"]);
  });

  it("says when the board is full, and erasing makes room again", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    const seq = await ana.draw("old");
    await runInDurableObject(env.ROOMS.getByName(room), (_, { storage }) => {
      storage.kv.put("used", { items: LIMITS.items, length: 1000 });
    });
    expect((await ana.act({ type: "add", drawing: line("refused") })).boardFull).toBe(true);
    await ana.act({ type: "erase", gesture: "gesture-1", seqs: [seq] });
    expect((await ana.act({ type: "add", drawing: line("fits") })).boardFull).toBe(undefined);
    expect(await board(room)).toEqual(["fits"]);
  });
});

describe("a sticky note", () => {
  const paper = (name: string, text = ""): Note => ({ id: `drawing-${name}`, kind: "note", color: "#f59e0b", at: [100, 100], text });
  const ref = (author: Visitor, name: string): NoteRef => ({ by: author.welcome.you, id: `drawing-${name}` });

  async function twoPeople(text = "") {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    await ana.act({ type: "add", drawing: paper("plan", text) });
    const note = ref(ana, "plan");
    /** Where the note is and what it says, for a newcomer; and checks that both people were told the same. */
    const now = async () => {
      const late = await Visitor.join(room, "Late");
      late.leave();
      await expect.poll(() => [ana, bo].map((v) => v.received.filter((m) => m.type === "left").length)).toEqual([++visits, visits]);
      const [saved] = late.welcome.items as NoteItem[];
      for (const { received } of [ana, bo]) {
        let seen: NoteItem | undefined;
        for (const m of received) {
          if (m.type === "added") seen = m.items[0] as NoteItem;
          if (m.type === "changed") seen = { ...seen!, ...m.change };
          if (m.type === "removed") seen = undefined;
        }
        expect(seen).toEqual(saved);
      }
      return saved && { at: saved.at, text: saved.text };
    };
    let visits = 0;
    return { room, ana, bo, note, now };
  }

  it("changed by two people at the same moment ends up the same for everyone, and the last change wins", async () => {
    const { ana, bo, note, now } = await twoPeople();
    for (let i = 0; i < 10; i++) {
      ana.send({ type: "edit", n: 2 + i, gesture: "ana-writes", note, text: `Ana ${i}` });
      bo.send({ type: "edit", n: 1 + i, gesture: "bo-writes", note, text: `Bo ${i}` });
    }
    await expect.poll(() => bo.received.filter((m) => m.type === "ack").length).toBe(10);
    await expect.poll(() => ana.received.filter((m) => m.type === "ack").length).toBe(10);
    const last = bo.received.findLast((m) => m.type === "changed")!;
    expect(last.change).toEqual({ text: (await now())!.text });
  });

  it("can be moved by one person while another writes on it", async () => {
    const { ana, bo, note, now } = await twoPeople();
    ana.send({ type: "edit", n: 2, gesture: "ana-writes", note, text: "Buy" });
    bo.send({ type: "drag", note, at: [300, 200] });
    bo.send({ type: "move", n: 1, gesture: "bo-moves", note, at: [900, 400] });
    ana.send({ type: "edit", n: 3, gesture: "ana-writes", note, text: "Buy milk" });
    expect((await ana.next("drag")).at).toEqual([300, 200]);
    await bo.next("ack");
    await ana.next("ack");
    await ana.next("ack");
    expect(await now()).toEqual({ at: [900, 400], text: "Buy milk" });
  });

  it("goes on top of the others when it's put down", async () => {
    const { room, ana, bo, note } = await twoPeople();
    await bo.act({ type: "add", drawing: paper("over") });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ana.act({ type: "move", gesture: "ana-moves", note, at: [120, 120] });
    const [plan, over] = (await Visitor.join(room, "Late")).welcome.items as NoteItem[];
    expect(plan!.top).toBeGreaterThan(over!.top);
  });

  it("goes back in one undo to what it said before I wrote", async () => {
    const { ana, bo, note, now } = await twoPeople("before");
    for (const text of ["a", "af", "aft", "after"]) await bo.act({ type: "edit", gesture: "bo-writes", note, text });
    await bo.act({ type: "undo" });
    expect(await now()).toEqual({ at: [100, 100], text: "before" });
    await ana.act({ type: "move", gesture: "ana-moves", note, at: [500, 500] });
    await ana.act({ type: "undo" });
    expect(await now()).toEqual({ at: [100, 100], text: "before" });
  });

  it("isn't taken back by undo when someone else has changed it since", async () => {
    const { ana, bo, note, now } = await twoPeople("before");
    await ana.act({ type: "edit", gesture: "ana-writes", note, text: "Ana" });
    await bo.act({ type: "edit", gesture: "bo-writes", note, text: "Ana and Bo" });
    await ana.act({ type: "undo" });
    expect((await now())!.text).toBe("Ana and Bo");
    // Ana's first text, then Bo's, then Ana goes on: her undo stops at what Bo wrote.
    await ana.act({ type: "edit", gesture: "ana-again", note, text: "1" });
    await bo.act({ type: "edit", gesture: "bo-again", note, text: "1 2" });
    await ana.act({ type: "edit", gesture: "ana-again", note, text: "1 2 3" });
    await ana.act({ type: "undo" });
    expect((await now())!.text).toBe("1 2");
  });

  it("can be deleted by anyone, brought back by them, and changing a deleted one does nothing", async () => {
    const { ana, bo, note, now } = await twoPeople("important");
    await bo.act({ type: "delete", note });
    await ana.act({ type: "edit", gesture: "ana-writes", note, text: "too late" });
    expect(await now()).toBe(undefined);
    await bo.act({ type: "undo" });
    expect((await now())!.text).toBe("important");
  });

  it("keeps the count of the board's size right, whatever is written on it", async () => {
    const { room, ana, bo, note } = await twoPeople("😀 é \n \u0000");
    await bo.act({ type: "edit", gesture: "bo-writes", note, text: "😀".repeat(100) });
    await ana.act({ type: "move", gesture: "ana-moves", note, at: [1, 1] });
    await bo.act({ type: "undo" });
    await runInDurableObject(env.ROOMS.getByName(room), (_, { storage }) => {
      const real = storage.sql.exec("SELECT count(*) AS items, sum(length(stroke)) AS length FROM items").one();
      expect(storage.kv.get("used")).toEqual(real);
      storage.kv.put("used", { items: 1, length: LIMITS.boardLength });
    });
    expect((await bo.act({ type: "edit", gesture: "bo-writes-more", note, text: "x".repeat(200) })).boardFull).toBe(true);
  });
});

describe("the chat", () => {
  it("reaches everyone, and newcomers see what was said", async () => {
    const room = await newRoom();
    const [ana, bo] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bo")];
    await ana.act({ type: "chat", text: " hello <b>all</b> " });
    const { line } = await bo.next("chat");
    expect(line).toMatchObject({ name: "Ana", text: "hello <b>all</b>", by: ana.welcome.you });
    expect((await Visitor.join(room, "Late")).welcome.chat).toEqual([line]);
  });
});

describe("someone who comes back after a cut", () => {
  it("is the same person, replaces their old connection, and can still undo", async () => {
    const room = await newRoom();
    const secret = crypto.randomUUID();
    const bo = await Visitor.join(room, "Bo");
    const before = await Visitor.join(room, "Ana", secret);
    await before.draw("mine");
    const after = await Visitor.join(room, "Ana", secret); // the old connection wasn't closed

    await expect.poll(() => before.closed).toBe(CLOSE.replaced);
    expect(after.welcome).toMatchObject({ you: before.welcome.you, n: 1, canUndo: true });
    expect(after.welcome.people).toHaveLength(2);
    await after.act({ type: "undo" });
    expect(bo.received.map((m) => m.type)).not.toContain("left");
    expect(await board(room)).toEqual([]);
  });

  it("can send everything again without anything happening twice", async () => {
    const room = await newRoom();
    const secret = crypto.randomUUID();
    const before = await Visitor.join(room, "Ana", secret);
    await before.act({ type: "chat", text: "once" });
    await before.draw("kept");
    await before.draw("undone");
    await before.act({ type: "undo" });

    // The answers got lost: the page sends its last three actions again, then a new one.
    const after = await Visitor.join(room, "Ana", secret);
    after.send({ type: "chat", n: 1, text: "once" });
    after.send({ type: "add", n: 3, drawing: line("undone") });
    after.send({ type: "undo", n: 4 });
    after.send({ type: "chat", n: 5, text: "new" });
    for (const n of [1, 3, 4, 5]) expect((await after.next("ack")).n).toBe(n);

    expect(await board(room)).toEqual(["kept"]);
    expect((await Visitor.join(room, "Late")).welcome.chat.map((c) => c.text)).toEqual(["once", "new"]);
  });

  it("isn't someone who only knows their public id", async () => {
    const room = await newRoom();
    const ana = await Visitor.join(room, "Ana");
    const eve = await Visitor.join(room, "Ana", ana.welcome.you);
    expect(eve.welcome.you).not.toBe(ana.welcome.you);
  });
});

describe("a bad message", () => {
  it.each([
    ["not JSON", "hello"],
    ["an unknown type", '{"type":"explode"}'],
    ["a point outside the board", '{"type":"cursor","at":[-1,5]}'],
    ["a note partly outside the board", '{"type":"add","n":1,"drawing":{"id":"note-0001","kind":"note","color":"#e5383b","at":[3000,0],"text":""}}'],
    ["a text too long for a note", JSON.stringify({ type: "edit", n: 1, gesture: "gesture-1", note: { by: "x", id: "note-0001" }, text: "x".repeat(LIMITS.note + 1) })],
    ["a colour that isn't in the palette", JSON.stringify({ type: "add", n: 1, drawing: { ...line("x"), color: "url(evil)" } })],
    ["a second join", JSON.stringify({ type: "join", name: "Again", secret: crypto.randomUUID() })],
    ["a huge message", JSON.stringify({ type: "chat", n: 1, text: "x".repeat(LIMITS.messageLength) })],
  ])("%s: disconnects its sender and nobody else", async (_, text) => {
    const room = await newRoom();
    const [ana, bad] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Bad")];
    bad.sendRaw(text);
    await expect.poll(() => bad.closed).toBe(CLOSE.badMessage);
    await ana.next("left");
    await ana.draw("fine");
    expect(await board(room)).toEqual(["fine"]);
  });

  it("from someone who hasn't joined is refused", async () => {
    const stranger = await Visitor.open(await newRoom());
    stranger.send({ type: "add", n: 1, drawing: line("ghost") });
    await expect.poll(() => stranger.closed).toBe(CLOSE.badMessage);
  });
});

describe("someone who sends too much", () => {
  it("is ignored for a moment, then can go on", async () => {
    const room = await newRoom();
    const [ana, fast] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Fast")];
    for (let i = 0; i < LIMITS.burst + 60; i++) fast.send({ type: "cursor", at: [i, i] });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const seen = ana.received.filter((m) => m.type === "cursor").length;
    expect(seen).toBeGreaterThan(LIMITS.burst - 5);
    expect(seen).toBeLessThan(LIMITS.burst + 30);
    expect(fast.closed).toBe(null);
    await fast.draw("calm");
  });

  it("is disconnected if it goes on, and nobody else is", async () => {
    const room = await newRoom();
    const [ana, flood] = [await Visitor.join(room, "Ana"), await Visitor.join(room, "Flood")];
    for (let i = 0; i < 1000; i++) flood.send({ type: "cursor", at: [i, i] });
    await expect.poll(() => flood.closed, { timeout: 5000 }).toBe(CLOSE.tooFast);
    await ana.draw("fine");
  });

  it("can't create rooms without end, but someone else still can", async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await createRoom("203.0.113.7")).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(201));
    expect(statuses.at(-1)).toBe(429);
    expect((await createRoom("203.0.113.8")).status).toBe(201);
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

  it("goes on for boards made with the first version of the site", async () => {
    const room = await newRoom();
    const stub = env.ROOMS.getByName(room);
    await runInDurableObject(stub, (_, { storage }) => {
      storage.sql.exec("DROP TABLE items; DROP TABLE people; DROP TABLE chat");
      storage.kv.delete("tables");
      storage.sql.exec(`CREATE TABLE items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, person TEXT NOT NULL,
        stroke TEXT NOT NULL, UNIQUE (person, id))`);
      const { kind: _kind, ...stroke } = line("old");
      storage.sql.exec("INSERT INTO items (id, person, stroke) VALUES (?, 'someone', ?)", stroke.id, JSON.stringify(stroke));
    });
    await evictDurableObject(stub);
    expect((await Visitor.join(room, "Ana")).welcome.items).toMatchObject([{ ...line("old"), by: "someone" }]);
  });

  it("can't be used by another website", async () => {
    const response = await exports.default.fetch(`${SITE}/api/rooms`, { method: "POST", headers: { Origin: "https://evil.example" } });
    expect(response.status).toBe(403);
  });
});
