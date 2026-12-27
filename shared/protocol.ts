// Every message the page and the server exchange. Both sides import this file, so they can't disagree.
//
// Two kinds of messages from the page:
//  - "live" ones (cursor, preview, drag): sent to the others at once, never saved, never repeated. Losing one doesn't matter,
//    the next one replaces it.
//  - "actions" (add, erase, move, edit, delete, undo, chat): must happen exactly once, even if the connection drops at the worst moment.
//    So the page numbers them (n = 1, 2, 3…), keeps each one until the server answers "ack", and sends the unanswered
//    ones again after a reconnection. The server remembers the last n it handled and skips the ones it already knows.
import { z } from "zod";

/** The board's own units: every screen scales them, so a point is at the same place for everyone. */
export const BOARD = { width: 3200, height: 2000 };
export const LIMITS = {
  messageLength: 16 * 1024, // characters; the longest line is about 12,000
  points: 1000, // per line; the page cuts a longer one into several
  name: 24,
  note: 200, // characters per sticky note
  chat: 500, // characters per chat message
  chatLines: 200, // the older ones are forgotten
  people: 20,
  items: 5000,
  boardLength: 4_000_000, // characters for all items together: a newcomer receives them in one message
  erase: 500, // items per message
  perSecond: 30, // messages per person…
  burst: 60, // …but this many at once is fine
  ignored: 300, // someone this far over the limit is disconnected
};
/** The page sends its cursor and its line at most this often. */
export const SEND_EVERY = 50; // ms, so 20 times per second

export const PEN_COLORS = ["#1b1f3b", "#e5383b", "#2563eb", "#16a34a", "#f59e0b", "#9333ea"] as const;
export const PEN_SIZES = [6, 14, 32] as const;
/** The side of a sticky note, in board units. */
export const NOTE_SIZE = 480;

const x = z.int().min(0).max(BOARD.width);
const y = z.int().min(0).max(BOARD.height);
const point = z.tuple([x, y]);
const id = z.string().regex(/^[\w-]{8,40}$/);
const style = { id, color: z.enum(PEN_COLORS), size: z.literal([...PEN_SIZES]) };
const drawing = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pen"), ...style, points: z.array(point).min(1).max(LIMITS.points) }),
  z.object({ kind: z.enum(["rect", "ellipse", "arrow"]), ...style, from: point, to: point }),
]);

/** Where a note is: its top left corner, so that the whole note stays on the board. */
const corner = z.tuple([x.max(BOARD.width - NOTE_SIZE), y.max(BOARD.height - NOTE_SIZE)]);
const noteText = z.string().max(LIMITS.note);
const note = z.object({ kind: z.literal("note"), id, color: style.color, at: corner, text: noteText });
/** Which note: its id is chosen by its author's page, so it's unique only together with the author. That way, a note
 *  can be moved and written on before the server has even heard of it. */
const noteRef = z.object({ by: z.string().max(40), id });

export type Point = z.infer<typeof point>;
export type Drawing = z.infer<typeof drawing>;
export type Note = z.infer<typeof note>;
export type NoteRef = z.infer<typeof noteRef>;
type Saved = {
  /** The server's number: everybody draws the items in this order. */
  seq: number;
  /** Who drew it: a person's id. */
  by: string;
};
export type DrawingItem = Drawing & Saved;
/** `top`: when it was last put down (server's clock). The latest one lies on top of the others. */
export type NoteItem = Note & Saved & { top: number };
export type Item = DrawingItem | NoteItem;
/** Where a note is and what it says change separately: moving it never erases what someone else is writing on it. */
export type NoteChange = { at: Point; top: number } | { text: string };
export type Person = { id: string; name: string; color: string };
export type ChatLine = { seq: number; by: string; name: string; color: string; text: string; at: number };

const n = z.int().min(1);
const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("add"), n, drawing: z.union([drawing, note]) }),
  // One gesture of the eraser, or writing on a note, sends several messages; the same `gesture` makes them one action
  // for undo.
  z.object({ type: z.literal("erase"), n, gesture: id, seqs: z.array(z.int().min(1)).min(1).max(LIMITS.erase) }),
  z.object({ type: z.literal("move"), n, gesture: id, note: noteRef, at: corner }),
  z.object({ type: z.literal("edit"), n, gesture: id, note: noteRef, text: noteText }),
  z.object({ type: z.literal("delete"), n, note: noteRef }),
  z.object({ type: z.literal("undo"), n }), // my own last action, never someone else's
  z.object({ type: z.literal("chat"), n, text: z.string().trim().min(1).max(LIMITS.chat) }),
]);
export type Action = z.infer<typeof action>;

/** What the page may send. Anything else is refused. */
export const clientMessage = z.discriminatedUnion("type", [
  // `secret` is chosen by the page and never shown to the others: it's how someone who comes back is recognised.
  z.object({ type: z.literal("join"), secret: z.string().regex(/^[\w-]{22,40}$/), name: z.string().trim().min(1).max(LIMITS.name) }),
  z.object({ type: z.literal("cursor"), at: point.nullable() }), // null: the pointer left the board
  z.object({ type: z.literal("preview"), drawing }), // for a pen, `points` holds only the new points
  z.object({ type: z.literal("drag"), note: noteRef, at: corner }), // a note on its way: "move" says where it ends up
  action,
]);
export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | {
      type: "welcome";
      you: string;
      people: Person[]; // includes you
      items: Item[];
      chat: ChatLine[];
      n: number; // the last of your actions the server handled
      canUndo: boolean;
    }
  | { type: "joined"; person: Person } // also when someone comes back
  | { type: "left"; id: string }
  | { type: "cursor"; id: string; at: Point | null }
  | { type: "preview"; id: string; drawing: Drawing }
  | { type: "drag"; id: string; note: NoteRef; at: Point }
  | { type: "added"; items: Item[] } // new ones, or erased ones that come back with their old number
  | { type: "removed"; seqs: number[] }
  | { type: "changed"; id: string; seq: number; change: NoteChange } // `id`: who changed it
  | { type: "chat"; line: ChatLine }
  | { type: "ack"; n: number; boardFull?: true };

/** Why the server closed the connection (WebSocket codes 4000 to 4999 are free for applications).
 *  The page doesn't reconnect by itself after one of these. */
export const CLOSE = { badMessage: 4000, roomFull: 4001, roomGone: 4003, tooFast: 4004, replaced: 4005 } as const;

export const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
