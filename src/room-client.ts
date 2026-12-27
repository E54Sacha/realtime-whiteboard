import { LIMITS, type ClientMessage, type Item, type Person, type Point, type ServerMessage, type Stroke } from "../shared/protocol";

export type RoomState =
  | { status: "connecting" }
  | { status: "open"; you: string; people: Person[] }
  | { status: "closed"; code: number };

/** The page's side of the connection: what this browser knows about the room.
 *
 *  Two kinds of listeners, because they change at very different speeds:
 *  "state" (who is here, are we connected) and "board" (cursors and lines, up to 20 times per second per person). */
export class RoomClient {
  state: RoomState = { status: "connecting" };

  /** Finished items, in the server's order. */
  items: Item[] = [];
  /** My finished lines the server hasn't confirmed yet: shown at once, so drawing never waits for the network. */
  pending = new Map<string, Stroke>();
  /** The line each other person is drawing right now. */
  live = new Map<string, Stroke>();
  cursors = new Map<string, Point>();
  boardVersion = 0;

  private socket: WebSocket;
  private listeners = { state: new Set<() => void>(), board: new Set<() => void>() };

  constructor(room: string, name: string) {
    this.socket = new WebSocket(`${location.origin.replace("http", "ws")}/api/rooms/${room}`);
    this.socket.onopen = () => this.send({ type: "join", name });
    this.socket.onmessage = (event) => this.receive(JSON.parse(event.data) as ServerMessage);
    this.socket.onclose = (event) => {
      this.live.clear();
      this.cursors.clear();
      this.boardChanged();
      this.setState({ status: "closed", code: event.code });
    };
  }

  onState = (listener: () => void) => this.listen("state", listener);
  onBoard = (listener: () => void) => this.listen("board", listener);

  send(message: ClientMessage) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  add(stroke: Stroke) {
    this.pending.set(stroke.id, stroke);
    this.send({ type: "add", stroke });
    this.boardChanged();
  }

  close() {
    this.socket.onclose = null;
    this.socket.close();
  }

  private receive(message: ServerMessage) {
    switch (message.type) {
      case "welcome":
        this.items = message.items;
        this.setState({ status: "open", you: message.you, people: message.people });
        return this.boardChanged();

      case "joined":
        return this.setPeople((people) => [...people, message.person]);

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
        const { stroke } = message;
        const known = this.live.get(message.id);
        if (known?.id === stroke.id) {
          // Our own page never goes over the limit: this is someone trying to fill the others' memory.
          if (known.points.length + stroke.points.length > LIMITS.points) return;
          known.points.push(...stroke.points);
        } else this.live.set(message.id, stroke);
        this.cursors.set(message.id, stroke.points.at(-1)!);
        return this.boardChanged();
      }

      case "added": {
        const { item } = message;
        this.items.push(item);
        if (this.state.status === "open" && item.by === this.state.you) this.pending.delete(item.id);
        if (this.live.get(item.by)?.id === item.id) this.live.delete(item.by);
        return this.boardChanged();
      }
    }
  }

  private setPeople(change: (people: Person[]) => Person[]) {
    if (this.state.status === "open") this.setState({ ...this.state, people: change(this.state.people) });
  }

  private setState(state: RoomState) {
    this.state = state;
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
