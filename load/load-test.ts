// Simulates many people drawing at once and measures how long a change takes to reach the others.
//
//   npm run load                                                 a small try on this computer ("npm run preview" first)
//   npm run load -- https://my-site.workers.dev 10 10 30         address, rooms, people per room, seconds
//
// 100 people are for the real site only: the preview server is a single process, and messages pile up in it for seconds.
//
// All the simulated people run in this one process, so a message leaves and arrives on the same clock: the time measured
// is the whole trip, from one person up to the server and down to someone else. It includes this script's own delays.
import { setTimeout as wait } from "node:timers/promises";
import { BOARD, SEND_EVERY, type ServerMessage } from "../shared/protocol.ts";

const [base = "http://localhost:4173", rooms = "2", perRoom = "5", seconds = "10"] = process.argv.slice(2);
const [ROOMS, PER_ROOM, DURATION] = [Number(rooms), Number(perRoom), Number(seconds) * 1000];
const LINE_EVERY = 2000; // ms: each person finishes a line this often. The server saves it, unlike a cursor.

const times = { cursor: [] as number[], line: [] as number[], ping: [] as number[] };
const sent = { cursor: 0, line: 0 };
const cut: string[] = [];

async function newRoom(): Promise<string> {
  for (;;) {
    const answer = await fetch(`${base}/api/rooms`, { method: "POST" });
    if (answer.status === 201) return ((await answer.json()) as { id: string }).id;
    if (answer.status !== 429) throw new Error(`The room wasn't created: HTTP ${answer.status}`);
    console.log("  Limit on new rooms reached: waiting a minute");
    await wait(61_000);
  }
}

class Person {
  id = "";
  /** The numbers of the lines this person can see. */
  board = new Set<number>();
  /** When each of my changes left. The others in the room read it when the change reaches them. */
  sentAt = new Map<string, number>();
  private socket: WebSocket;
  private n = 0;
  private moves = 0;
  private pinged = 0;
  private timers: NodeJS.Timeout[] = [];
  private name: string;
  private room: Map<string, Person>;

  constructor(name: string, roomId: string, room: Map<string, Person>) {
    this.name = name;
    this.room = room;
    this.socket = new WebSocket(`${base.replace(/^http/, "ws")}/api/rooms/${roomId}`);
  }

  join(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.onopen = () => this.send({ type: "join", secret: crypto.randomUUID(), name: this.name });
      this.socket.onerror = () => reject(new Error(`${this.name} couldn't connect`));
      this.socket.onclose = ({ code }) => cut.push(`${this.name}: ${code}`);
      this.socket.onmessage = ({ data }) => {
        const now = performance.now();
        if (data === "pong") return void times.ping.push(now - this.pinged);
        const message = JSON.parse(data as string) as ServerMessage;
        if (message.type === "welcome") {
          this.id = message.you;
          this.room.set(this.id, this);
          resolve();
        } else if (message.type === "cursor" && message.at) {
          this.arrived("cursor", message.id, message.at.join(), now);
        } else if (message.type === "added") {
          for (const item of message.items) {
            this.board.add(item.seq);
            if (item.by !== this.id) this.arrived("line", item.by, item.id, now);
          }
        }
      };
    });
  }

  private arrived(what: "cursor" | "line", author: string, key: string, now: number) {
    const at = this.room.get(author)?.sentAt.get(key);
    if (at !== undefined) times[what].push(now - at);
  }

  private send(message: object) {
    this.socket.send(JSON.stringify(message));
  }

  start() {
    const every = (ms: number, action: () => void) => {
      // Not all at the same instant: real people aren't synchronised.
      setTimeout(() => this.timers.push(setInterval(action, ms)), Math.random() * ms);
    };
    every(SEND_EVERY, () => {
      // Each position is used only once, so it also tells which message this is.
      const at = [this.moves % BOARD.width, Math.floor(this.moves / BOARD.width)];
      this.moves++;
      sent.cursor++;
      this.sentAt.set(at.join(), performance.now());
      this.send({ type: "cursor", at });
    });
    every(LINE_EVERY, () => {
      const id = crypto.randomUUID();
      const points = Array.from({ length: 40 }, (_, i) => [100 + i * 20, 500 + Math.round(Math.sin(i / 5) * 200)]);
      sent.line++;
      this.sentAt.set(id, performance.now());
      this.send({ type: "add", n: ++this.n, drawing: { kind: "pen", id, color: "#2563eb", size: 6, points } });
    });
    every(1000, () => {
      this.pinged = performance.now();
      this.socket.send("ping");
    });
  }

  stop() {
    for (const timer of this.timers) clearInterval(timer);
  }

  leave() {
    this.socket.onclose = null;
    this.socket.close();
  }
}

console.log(`${ROOMS * PER_ROOM} people in ${ROOMS} rooms for ${DURATION / 1000} s, on ${base}`);
const people: Person[][] = [];
for (let r = 1; r <= ROOMS; r++) {
  const [id, room] = [await newRoom(), new Map<string, Person>()];
  const here = Array.from({ length: PER_ROOM }, (_, p) => new Person(`Robot ${r}.${p + 1}`, id, room));
  await Promise.all(here.map((person) => person.join()));
  people.push(here);
}

const everyone = people.flat();
for (const person of everyone) person.start();
await wait(DURATION);
for (const person of everyone) person.stop();
await wait(3000); // the last messages are still on their way

const ms = (value: number | undefined) => (value === undefined ? "-" : value.toFixed(value < 10 ? 1 : 0));
const row = (cells: string[]) => console.log(cells.map((cell, i) => (i === 0 ? cell.padEnd(30) : cell.padStart(9))).join(""));
const report = (label: string, list: number[]) => {
  const sorted = list.toSorted((a, b) => a - b);
  const at = (share: number) => ms(sorted[Math.floor(sorted.length * share)]);
  row([label, String(sorted.length), at(0.5), at(0.95), at(0.99), ms(sorted.at(-1))]);
};
console.log();
row(["Milliseconds", "received", "median", "95%", "99%", "slowest"]);
report("Cursor, person to person", times.cursor);
report("Saved line, person to person", times.line);
report("Network alone (ping, pong)", times.ping);

const lost = (what: "cursor" | "line") => sent[what] * (PER_ROOM - 1) - times[what].length;
const sameBoard = (room: Person[]) => room.every((p) => p.board.size === room[0]!.board.size && p.board.isSubsetOf(room[0]!.board));
const different = people.filter((room) => !sameBoard(room)).length;
console.log(`
Sent: ${sent.cursor} cursor positions and ${sent.line} lines. Not received: ${lost("cursor")} and ${lost("line")}.
Rooms where two people see different boards: ${different}. Connections lost: ${cut.length} ${cut.slice(0, 5).join(", ")}`);

for (const person of everyone) person.leave();
if (different || lost("line") || cut.length) process.exitCode = 1;
