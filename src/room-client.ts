import {
  CLOSE,
  LIMITS,
  type Action,
  type ChatLine,
  type ClientMessage,
  type Drawing,
  type Item,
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

type WithoutN<T> = T extends unknown ? Omit<T, "n"> : never;

const CHECK_EVERY = 8000; // ms between two "are you still there?"
const RETRY = [500, 1000, 2000, 4000, 8000]; // ms before each new attempt, then always the last one
const MAX_BURST = 30; // actions sent at once after a cut; the server ignores someone who sends too fast
const PER_SECOND = 8; // then this many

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
  /** What each other person is drawing right now. */
  live = new Map<string, Drawing>();
  cursors = new Map<string, Point>();
  boardVersion = 0;

  /** Actions without an answer yet, oldest first. Nothing leaves this list until the server says it has it. */
  private outbox: Action[] = [];
  private sentUpTo = 0; // the last n sent on this connection
  private lastN = 0;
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
  sendLive(message: Extract<ClientMessage, { type: "cursor" | "preview" }>) {
    if (this.state.status === "open" && this.state.online) this.socket!.send(JSON.stringify(message));
  }

  /** Something that must happen exactly once, now or after the connection comes back. */
  act(action: WithoutN<Action>) {
    const waiting = this.outbox.at(-1);
    if (
      action.type === "erase" &&
      waiting?.type === "erase" &&
      waiting.gesture === action.gesture &&
      waiting.n > this.sentUpTo &&
      waiting.seqs.length + action.seqs.length <= LIMITS.erase
    ) {
      waiting.seqs.push(...action.seqs); // not sent yet: one message will do for both
    } else this.outbox.push({ ...action, n: ++this.lastN } as Action);
    this.predict();
    if (action.type === "chat") this.update({ sending: this.sending() });
    else this.update({ canUndo: action.type !== "undo", boardFull: false });
    this.boardChanged();
    this.flush();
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
        return this.boardChanged();
      }

      case "removed": {
        const gone = new Set(message.seqs);
        this.items = this.items.filter((item) => !gone.has(item.seq));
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
    let pending: Drawing[] = [];
    let erased: { gesture: string; seqs: number[] }[] = [];
    let last: "add" | "erase" | null = null;
    for (const action of this.outbox) {
      if (action.type === "chat") continue;
      if (action.type === "add") pending.push(action.drawing);
      if (action.type === "erase") erased.push(action);
      if (action.type === "undo") {
        if (last === "add") pending = pending.slice(0, -1);
        if (last === "erase") {
          const { gesture } = erased.at(-1)!;
          erased = erased.filter((one) => one.gesture !== gesture);
        }
      }
      last = action.type === "undo" ? null : action.type;
    }
    this.pending = pending;
    const hidden = new Set(erased.flatMap((one) => one.seqs));
    const same = hidden.size === this.hidden.size && [...hidden].every((seq) => this.hidden.has(seq));
    if (!same) this.hidden = hidden;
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
