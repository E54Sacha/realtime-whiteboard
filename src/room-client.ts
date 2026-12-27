import {
  CLOSE,
  LIMITS,
  NOTE_SIZE,
  type Action,
  type ChatLine,
  type ClientMessage,
  type Drawing,
  type Item,
  type Note,
  type NoteRef,
  type Person,
  type Point,
  type ServerMessage,
} from "../shared/protocol";

export type RoomState =
  | { status: "connecting" }
  | {
      status: "open";
      /** False during a cut: the board stays on the screen and we keep trying. */
      online: boolean;
      you: string;
      people: Person[];
      chat: ChatLine[];
      /** My chat messages the server hasn't confirmed yet. */
      sending: string[];
      canUndo: boolean;
      boardFull: boolean;
    }
  | { status: "closed"; code: number };

/** A note as this page shows it. `seq` is null until the server has confirmed it. */
export type ShownNote = Note & NoteRef & { seq: number | null; top: number };
export const noteKey = ({ by, id }: NoteRef) => `${by}/${id}`;
export const noteRef = ({ by, id }: NoteRef): NoteRef => ({ by, id });
/** From the one at the bottom to the one on top. */
export const piled = (notes: ShownNote[]) => [...notes].sort((a, b) => a.top - b.top || (a.seq ?? 0) - (b.seq ?? 0));

type WithoutN<T> = T extends unknown ? Omit<T, "n"> : never;
type Drag = { note: NoteRef; at: Point };

const CHECK_EVERY = 8000; // ms between two "are you still there?"
const RETRY = [500, 1000, 2000, 4000, 8000]; // ms before each new attempt, then always the last one
const MAX_BURST = 30; // actions sent at once after a cut; the server ignores someone who sends too fast
const PER_SECOND = 8; // then this many
const TYPING = 300; // ms; what's written on a note in the meantime leaves as one message
const ON_TOP = 1e15; // later than any clock: what I've just put down lies above the rest

/** The page's side of the connection: what this browser knows about the room, and how it comes back after a cut.
 *
 *  Two kinds of listeners, because they change at very different speeds:
 *  "state" (who is here, are we connected, the chat) and "board" (cursors and lines, up to 20 times per second per person). */
export class RoomClient {
  state: RoomState = { status: "connecting" };

  /** Finished items, in the server's order. A new array each time one disappears. */
  items: Item[] = [];
  /** My drawings the server hasn't confirmed yet: shown at once, so drawing never waits for the network. */
  pending: Drawing[] = [];
  /** Items I've erased that the server hasn't confirmed yet: already hidden here. A new set each time it changes. */
  hidden: ReadonlySet<number> = new Set();
  /** The notes, with everybody's latest changes. A new array each time one of them changes. */
  notes: ShownNote[] = [];
  /** The note I'm moving right now. */
  dragging: Drag | null = null;
  /** What each other person is drawing right now. */
  live = new Map<string, Drawing>();
  cursors = new Map<string, Point>();
  boardVersion = 0;

  /** Actions without an answer yet, oldest first. Nothing leaves this list until the server says it has it. */
  private outbox: Action[] = [];
  private sentUpTo = 0; // the last n sent on this connection
  private lastN = 0;
  private typedAt = 0; // when the newest "edit" was put in the outbox
  private drags = new Map<string, Drag>(); // the notes the others are moving right now
  private you = "";
  private budget = { left: MAX_BURST, at: Date.now() };

  private socket: WebSocket | null = null;
  private attempt = 0;
  private pinged = 0; // when the unanswered "ping" was sent; 0 if there's none
  private lastHeard = 0;
  private retryTimer = 0;
  private timers: number[];
  private listeners = { state: new Set<() => void>(), board: new Set<() => void>() };

  constructor(
    private room: string,
    private name: string,
    private secret: string,
  ) {
    this.timers = [window.setInterval(this.check, CHECK_EVERY), window.setInterval(this.flush, 1000 / PER_SECOND)];
    window.addEventListener("offline", this.offline);
    window.addEventListener("online", this.retryNow);
    document.addEventListener("visibilitychange", this.wakeUp);
    this.connect();
  }

  onState = (listener: () => void) => this.listen("state", listener);
  onBoard = (listener: () => void) => this.listen("board", listener);

  /** A cursor or an unfinished drawing: worth sending only now. */
  sendLive(message: Extract<ClientMessage, { type: "cursor" | "preview" | "drag" }>) {
    if (this.state.status === "open" && this.state.online) this.socket!.send(JSON.stringify(message));
  }

  /** Shows my note on its way; "move" says where it ends up. Null: I let it go. */
  drag(drag: Drag | null) {
    this.dragging = drag;
    this.predict();
    this.boardChanged();
  }

  /** Something that must happen exactly once, now or after the connection comes back. */
  act(action: WithoutN<Action>) {
    if (!this.merge(action)) {
      this.outbox.push({ ...action, n: ++this.lastN } as Action);
      if (action.type === "edit") this.typedAt = Date.now();
    }
    this.predict();
    if (action.type === "chat") this.update({ sending: this.sending() });
    else this.update({ canUndo: action.type !== "undo", boardFull: false });
    this.boardChanged();
    this.flush();
  }

  /** If the last action hasn't been sent yet and this one continues it, one message will do for both. */
  private merge(action: WithoutN<Action>): boolean {
    const last = this.outbox.at(-1);
    if (!last || last.n <= this.sentUpTo || !("gesture" in last) || !("gesture" in action)) return false;
    if (last.gesture !== action.gesture) return false;
    if (last.type === "erase" && action.type === "erase" && last.seqs.length + action.seqs.length <= LIMITS.erase) {
      last.seqs.push(...action.seqs);
    } else if (last.type === "move" && action.type === "move") last.at = action.at;
    else if (last.type === "edit" && action.type === "edit") last.text = action.text;
    else return false;
    return true;
  }

  close() {
    this.timers.forEach((timer) => clearInterval(timer));
    window.removeEventListener("offline", this.offline);
    window.removeEventListener("online", this.retryNow);
    document.removeEventListener("visibilitychange", this.wakeUp);
    this.hangUp();
  }

  // --- The connection ---

  private connect() {
    this.hangUp();
    const socket = new WebSocket(`${location.origin.replace("http", "ws")}/api/rooms/${this.room}`);
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.heard();
      socket.send(JSON.stringify({ type: "join", name: this.name, secret: this.secret } satisfies ClientMessage));
    };
    socket.onmessage = (event) => {
      this.heard();
      if (event.data !== "pong") this.receive(JSON.parse(event.data) as ServerMessage);
    };
    socket.onclose = async (event) => {
      if (event.code >= 4000) return this.stop(event.code); // the server said why: coming back wouldn't help
      this.lost();
      // A refused WebSocket doesn't say why. Ask in a way that does: the board may have been erased meanwhile.
      if (!opened) {
        const response = await fetch(`/api/rooms/${this.room}`).catch(() => null);
        if (response?.status === 404 && this.socket === null) this.stop(CLOSE.roomGone);
      }
    };
  }

  /** Forgets the current connection without waiting for its goodbye, which may never come. */
  private hangUp() {
    clearTimeout(this.retryTimer);
    if (!this.socket) return;
    this.socket.onopen = this.socket.onmessage = this.socket.onclose = null;
    this.socket.close();
    this.socket = null;
  }

  private stop(code: number) {
    this.close();
    this.live.clear();
    this.cursors.clear();
    this.state = { status: "closed", code };
    this.listeners.state.forEach((listener) => listener());
  }

  private lost() {
    this.hangUp();
    this.pinged = 0;
    this.live.clear();
    this.cursors.clear();
    this.drags.clear();
    this.predict();
    this.update({ online: false });
    this.boardChanged();
    const wait = RETRY[Math.min(this.attempt++, RETRY.length - 1)]!;
    // A bit of chance, so that everyone doesn't come back at the same instant after the server restarts.
    this.retryTimer = window.setTimeout(() => this.connect(), wait * (0.75 + Math.random() / 2));
  }

  private offline = () => {
    if (this.socket) this.lost();
  };

  private retryNow = () => {
    if (this.socket) return this.check();
    this.attempt = 0;
    this.connect();
  };

  private wakeUp = () => {
    if (document.visibilityState === "visible") this.retryNow();
  };

  private heard() {
    this.lastHeard = Date.now();
    this.pinged = 0;
  }

  /** A connection can die without telling anyone (Wi-Fi out of reach): if "ping" gets no "pong", it's dead. */
  private check = () => {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (this.pinged) {
      if (now - this.pinged >= CHECK_EVERY - 1000) this.lost();
    } else if (now - this.lastHeard >= CHECK_EVERY - 1000) {
      this.pinged = now;
      this.socket.send("ping");
    }
  };

  /** Sends the actions not sent yet on this connection, in order and not too fast. */
  private flush = () => {
    if (this.state.status !== "open" || !this.state.online) return;
    const now = Date.now();
    const left = Math.min(MAX_BURST, this.budget.left + ((now - this.budget.at) / 1000) * PER_SECOND);
    this.budget = { left, at: now };
    for (const action of this.outbox) {
      if (action.n <= this.sentUpTo) continue;
      if (this.budget.left < 1) return;
      if (action.type === "edit" && action === this.outbox.at(-1) && now - this.typedAt < TYPING) return;
      this.budget.left--;
      this.socket!.send(JSON.stringify(action));
      this.sentUpTo = action.n;
    }
  };

  // --- Messages from the server ---

  private receive(message: ServerMessage) {
    switch (message.type) {
      case "welcome": {
        this.attempt = 0;
        this.items = message.items;
        this.you = message.you;
        this.lastN = Math.max(this.lastN, message.n);
        this.answered(message.n);
        this.sentUpTo = message.n; // the rest has to be sent again
        const last = this.outbox.findLast((action) => action.type !== "chat");
        this.state = {
          status: "open",
          online: true,
          you: message.you,
          people: message.people,
          chat: message.chat,
          sending: this.sending(),
          canUndo: last ? last.type !== "undo" : message.canUndo,
          boardFull: false,
        };
        this.update({});
        this.boardChanged();
        return this.flush();
      }

      case "joined":
        return this.setPeople((people) => [...people.filter((p) => p.id !== message.person.id), message.person]);

      case "left":
        this.live.delete(message.id);
        this.cursors.delete(message.id);
        this.drags.delete(message.id);
        this.predict();
        this.setPeople((people) => people.filter((p) => p.id !== message.id));
        return this.boardChanged();

      case "cursor":
        if (message.at) this.cursors.set(message.id, message.at);
        else this.cursors.delete(message.id);
        return this.boardChanged();

      case "preview": {
        const { id, drawing } = message;
        const known = this.live.get(id);
        if (drawing.kind === "pen" && known?.kind === "pen" && known.id === drawing.id) {
          // Our own page never goes over the limit: this is someone trying to fill the others' memory.
          if (known.points.length + drawing.points.length > LIMITS.points) return;
          known.points.push(...drawing.points);
        } else this.live.set(id, drawing);
        this.cursors.set(id, drawing.kind === "pen" ? drawing.points.at(-1)! : drawing.to);
        return this.boardChanged();
      }

      case "added": {
        const newest = this.items.at(-1)?.seq ?? 0;
        if (message.items.every((item) => item.seq > newest)) this.items.push(...message.items);
        else this.items = [...this.items, ...message.items].sort((a, b) => a.seq - b.seq); // something came back
        for (const item of message.items) if (this.live.get(item.by)?.id === item.id) this.live.delete(item.by);
        this.predict();
        return this.boardChanged();
      }

      case "removed": {
        const gone = new Set(message.seqs);
        this.items = this.items.filter((item) => !gone.has(item.seq));
        this.predict();
        // If it comes back (undo), it must be where it was, not where someone was carrying it.
        for (const [id, drag] of this.drags) if (!this.has(drag.note)) this.drags.delete(id);
        return this.boardChanged();
      }

      case "drag":
        if (!this.has(message.note)) return;
        this.drags.set(message.id, { note: message.note, at: message.at });
        this.cursors.set(message.id, [message.at[0] + NOTE_SIZE / 2, message.at[1] + NOTE_SIZE / 2]);
        this.predict();
        return this.boardChanged();

      case "changed": {
        const index = this.items.findIndex((item) => item.seq === message.seq);
        if (index < 0) return;
        // In the same array: the canvas doesn't show the notes, so it has nothing to paint again.
        this.items[index] = { ...this.items[index]!, ...message.change } as Item;
        if ("at" in message.change) this.drags.delete(message.id);
        this.predict();
        return this.boardChanged();
      }

      case "chat":
        if (this.state.status !== "open") return;
        return this.update({ chat: [...this.state.chat, message.line].slice(-LIMITS.chatLines) });

      case "ack":
        this.answered(message.n);
        this.update({ sending: this.sending(), ...(message.boardFull && { boardFull: true }) });
        return this.boardChanged();
    }
  }

  /** The server has handled my actions up to n. */
  private answered(n: number) {
    this.outbox = this.outbox.filter((action) => action.n > n);
    this.predict();
  }

  /** What the unanswered actions will change, shown without waiting for the server. */
  private predict() {
    const pending: Drawing[] = [];
    const hidden = new Set<number>();
    const notes = new Map<string, ShownNote>();
    for (const item of this.items) if (item.kind === "note") notes.set(noteKey(item), item);

    let undo = () => {}; // takes back the action before, like the server will
    let gesture = "";
    for (const [i, action] of this.outbox.entries()) {
      if (action.type === "chat") continue;
      const undoBefore = undo;
      const goingOn = "gesture" in action && action.gesture === gesture;
      gesture = "gesture" in action ? action.gesture : "";

      switch (action.type) {
        case "add": {
          const { drawing } = action;
          if (drawing.kind === "note") {
            const note = { ...drawing, by: this.you, seq: null, top: ON_TOP + i };
            notes.set(noteKey(note), note);
            undo = () => notes.delete(noteKey(note));
          } else {
            pending.push(drawing);
            undo = () => pending.pop();
          }
          break;
        }
        case "erase": {
          const seqs = action.seqs.filter((seq) => !hidden.has(seq));
          seqs.forEach((seq) => hidden.add(seq));
          undo = () => {
            seqs.forEach((seq) => hidden.delete(seq));
            if (goingOn) undoBefore();
          };
          break;
        }
        case "move":
        case "edit":
        case "delete": {
          const key = noteKey(action.note);
          const note = notes.get(key);
          if (!note) break; // someone erased it
          if (action.type === "move") notes.set(key, { ...note, at: action.at, top: ON_TOP + i });
          else if (action.type === "edit") notes.set(key, { ...note, text: action.text });
          else notes.delete(key);
          if (!goingOn) undo = () => notes.set(key, note);
          break;
        }
        case "undo":
          undo();
          undo = () => {};
      }
    }

    for (const { note: ref, at } of [...this.drags.values(), ...(this.dragging ? [this.dragging] : [])]) {
      const note = notes.get(noteKey(ref));
      if (note) notes.set(noteKey(ref), { ...note, at, top: 2 * ON_TOP });
    }
    this.notes = [...notes.values()].filter((note) => note.seq === null || !hidden.has(note.seq));
    this.pending = pending;
    const same = hidden.size === this.hidden.size && [...hidden].every((seq) => this.hidden.has(seq));
    if (!same) this.hidden = hidden;
  }

  private has(ref: NoteRef): boolean {
    return this.notes.some((note) => noteKey(note) === noteKey(ref));
  }

  private sending(): string[] {
    return this.outbox.flatMap((action) => (action.type === "chat" ? [action.text] : []));
  }

  private setPeople(change: (people: Person[]) => Person[]) {
    if (this.state.status === "open") this.update({ people: change(this.state.people) });
  }

  private update(change: Partial<Extract<RoomState, { status: "open" }>>) {
    if (this.state.status !== "open") return;
    this.state = { ...this.state, ...change };
    this.listeners.state.forEach((listener) => listener());
  }

  private boardChanged() {
    this.boardVersion++;
    this.listeners.board.forEach((listener) => listener());
  }

  private listen(kind: "state" | "board", listener: () => void) {
    this.listeners[kind].add(listener);
    return () => void this.listeners[kind].delete(listener);
  }
}
