// Every message the page and the server exchange. Both sides import this file, so they can't disagree.
//
// Two kinds of drawing messages:
//  - "preview": the line while it's being drawn. Sent to the others at once, never saved.
//  - "add": the finished item. The server saves it, numbers it, and sends it to everyone as "added".
// Someone who misses a preview only misses the animation: the finished item always arrives.
import { z } from "zod";

/** The board's own units: every screen scales them, so a point is at the same place for everyone. */
export const BOARD = { width: 3200, height: 2000 };
export const LIMITS = {
  messageLength: 16 * 1024, // characters; the longest stroke is about 12,000
  points: 1000, // per stroke; the page cuts a longer line into several strokes
  name: 24,
  people: 20,
  items: 5000,
  boardLength: 4_000_000, // characters for all items together: a newcomer receives them in one message
};
/** The page sends its cursor and its line at most this often. */
export const SEND_EVERY = 50; // ms, so 20 times per second

export const PEN_COLORS = ["#1b1f3b", "#e5383b", "#2563eb", "#16a34a", "#f59e0b", "#9333ea"] as const;
export const PEN_SIZES = [6, 14, 32] as const;

const x = z.int().min(0).max(BOARD.width);
const y = z.int().min(0).max(BOARD.height);
const point = z.tuple([x, y]);
const itemId = z.string().regex(/^[\w-]{8,40}$/);
const stroke = z.object({
  id: itemId,
  color: z.enum(PEN_COLORS),
  size: z.literal([...PEN_SIZES]),
  points: z.array(point).min(1).max(LIMITS.points),
});

export type Point = z.infer<typeof point>;
export type Stroke = z.infer<typeof stroke>;
export type Item = Stroke & {
  /** The server's number: everybody draws the items in this order. */
  seq: number;
  /** Who drew it: a person's id. */
  by: string;
};
export type Person = { id: string; name: string; color: string };

/** What the page may send. Anything else is refused. */
export const clientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("join"), name: z.string().trim().min(1).max(LIMITS.name) }),
  z.object({ type: z.literal("cursor"), at: point.nullable() }), // null: the pointer left the board
  z.object({ type: z.literal("preview"), stroke }), // `points` holds only the new points
  z.object({ type: z.literal("add"), stroke }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | { type: "welcome"; you: string; people: Person[]; items: Item[] } // people includes you
  | { type: "joined"; person: Person }
  | { type: "left"; id: string }
  | { type: "cursor"; id: string; at: Point | null }
  | { type: "preview"; id: string; stroke: Stroke }
  | { type: "added"; item: Item };

/** Why the server closed the connection (WebSocket codes 4000 to 4999 are free for applications). */
export const CLOSE = { badMessage: 4000, roomFull: 4001, boardFull: 4002, roomGone: 4003 } as const;

export const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
