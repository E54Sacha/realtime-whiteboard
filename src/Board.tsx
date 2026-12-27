import { useEffect, useRef, useSyncExternalStore } from "react";
import { BOARD, LIMITS, NOTE_SIZE, SEND_EVERY, type Drawing, type Person, type Point } from "../shared/protocol";
import { Notes, onBoard } from "./Notes";
import { noteKey, type RoomClient } from "./room-client";
import { paint, touches, touchesNote } from "./shapes";

export type Tool = Drawing["kind"] | "note" | "eraser";
export type Pen = { tool: Tool } & Pick<Drawing, "color" | "size">;

/** Points closer than this (in board units) add nothing you can see. */
const MIN_STEP = 3;
const ERASER = 11; // radius in screen pixels: the same under a finger on a small screen

/** Not in the style sheet: if it failed to load, a canvas would take the size of its pixels, get more pixels, and so on. */
const FILL = { position: "absolute", inset: 0, width: "100%", height: "100%" } as const;

/** Two canvases on top of each other: finished items below, what's being drawn above.
 *  So a moving line only redraws itself, not the thousands of items under it. */
export function Board(props: { client: RoomClient; pen: Pen; people: Person[]; you: string; onOpenNote: (key: string) => void }) {
  const { client, pen, people, you, onOpenNote } = props;
  const finished = useRef<HTMLCanvasElement>(null);
  const moving = useRef<HTMLCanvasElement>(null);
  const penRef = useRef(pen);
  useEffect(() => {
    penRef.current = pen;
  }, [pen]);

  useEffect(() => {
    const addNote = (middle: Point) => {
      const id = crypto.randomUUID();
      const at = onBoard([middle[0] - NOTE_SIZE / 2, middle[1] - NOTE_SIZE / 2]);
      client.act({ type: "add", drawing: { kind: "note", id, color: penRef.current.color, at, text: "" } });
      onOpenNote(noteKey({ by: you, id }));
    };
    return connect(client, finished.current!, moving.current!, penRef, addNote);
  }, [client, you, onOpenNote]);

  return (
    <div className="board">
      <canvas ref={finished} style={FILL} />
      <canvas
        ref={moving}
        style={FILL}
        className={pen.tool === "eraser" ? "board-input erasing" : "board-input"}
        aria-label="Whiteboard. Draw with a mouse, a finger or a pen."
      />
      <Notes client={client} onOpen={onOpenNote} through={pen.tool === "eraser"} />
      <Cursors client={client} people={people} />
    </div>
  );
}

function Cursors({ client, people }: { client: RoomClient; people: Person[] }) {
  useSyncExternalStore(client.onBoard, () => client.boardVersion);
  return people.map((person) => {
    const at = client.cursors.get(person.id);
    if (!at) return null;
    const style = {
      left: `${(at[0] / BOARD.width) * 100}%`,
      top: `${(at[1] / BOARD.height) * 100}%`,
      color: person.color,
    };
    return (
      <div key={person.id} className="cursor" style={style} aria-hidden>
        <svg viewBox="0 0 16 20" width="16" height="20">
          <path d="M1 1v15l4-4 3 7 3-1.300-3-6.700h6z" fill="currentColor" stroke="#fff" strokeWidth="1.500" />
        </svg>
        <span>{person.name}</span>
      </div>
    );
  });
}

/** Everything that happens outside React: drawing on the canvases, and turning the pointer into messages. */
function connect(
  client: RoomClient,
  finished: HTMLCanvasElement,
  moving: HTMLCanvasElement,
  pen: { current: Pen },
  addNote: (middle: Point) => void,
): () => void {
  const board = moving.parentElement!; // hears the pointer over the notes too, which cover the canvas
  const below = finished.getContext("2d")!;
  const above = moving.getContext("2d")!;

  // --- Painting ---
  let items = client.items;
  let hidden = client.hidden;
  let painted = 0; // how many of the items are already on the canvas below
  let frame = 0;

  const repaint = () => {
    frame = 0;
    if (items !== client.items || hidden !== client.hidden) {
      items = client.items; // something disappeared or came back: start again
      hidden = client.hidden;
      clear(below);
      painted = 0;
    }
    for (; painted < items.length; painted++) {
      const item = items[painted]!;
      if (item.kind !== "note" && !client.hidden.has(item.seq)) paint(below, item);
    }
    clear(above);
    for (const drawing of client.pending) paint(above, drawing);
    for (const drawing of client.live.values()) paint(above, drawing);
    if (mine) paint(above, mine);
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(repaint);
  };

  const resize = new ResizeObserver(() => {
    const scale = Math.min(window.devicePixelRatio, 2);
    for (const canvas of [finished, moving]) {
      canvas.width = Math.round(canvas.clientWidth * scale); // this also erases the canvas
      canvas.height = Math.round(canvas.clientHeight * scale);
      canvas.getContext("2d")!.setTransform(canvas.width / BOARD.width, 0, 0, canvas.height / BOARD.height, 0, 0);
    }
    painted = 0;
    cancelAnimationFrame(frame);
    repaint(); // now rather than at the next frame, or the board blinks
  });

  // --- The pointer ---
  let pointer: number | null = null; // the finger or mouse in use; the others are ignored
  let mine: Drawing | null = null;
  let sent = 0; // how much of my drawing the others already have
  let placing: Point | null = null; // where the new note goes when the pointer is released
  let erasing: { gesture: string; at: Point; seqs: number[] } | null = null;
  let cursor: Point | null = null;
  let changed = false; // since the last message about my cursor or my shape

  const position = (event: PointerEvent): Point => {
    const box = moving.getBoundingClientRect();
    const scale = (value: number, size: number, max: number) => Math.min(max, Math.max(0, Math.round((value / size) * max)));
    return [
      scale(event.clientX - box.left, box.width, BOARD.width),
      scale(event.clientY - box.top, box.height, BOARD.height),
    ];
  };
  const far = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) >= MIN_STEP;

  const start = (at: Point) => {
    const { tool, color, size } = pen.current;
    const id = crypto.randomUUID();
    sent = 0;
    if (tool === "eraser") {
      erasing = { gesture: id, at, seqs: [] };
      eraseTo(at);
    } else if (tool === "note") placing = at;
    else if (tool === "pen") mine = { id, kind: tool, color, size, points: [at] };
    else mine = { id, kind: tool, color, size, from: at, to: at };
  };

  const continueTo = (at: Point) => {
    if (erasing) return eraseTo(at);
    if (placing) placing = at;
    if (mine?.kind === "pen") {
      const last = mine.points.at(-1)!;
      if (!far(at, last)) return;
      if (mine.points.length === LIMITS.points) {
        finish();
        start(last); // a very long line continues as a second item
      }
      (mine as Extract<Drawing, { kind: "pen" }>).points.push(at);
    } else if (mine) {
      mine.to = at;
      changed = true;
    }
  };

  const eraseTo = (at: Point) => {
    const radius = (ERASER / moving.clientWidth) * BOARD.width;
    for (const item of client.items) {
      if (item.kind === "note" || client.hidden.has(item.seq) || erasing!.seqs.includes(item.seq)) continue;
      if (touches(item, erasing!.at, at, radius)) erasing!.seqs.push(item.seq);
    }
    for (const note of client.notes) {
      if (note.seq !== null && touchesNote(note, erasing!.at, at, radius)) erasing!.seqs.push(note.seq);
    }
    erasing!.at = at;
    cursor = at;
    changed = true;
    sendErased();
  };
  // Nothing to group when the eraser touches one item at a time; a long list is cut into several messages.
  const sendErased = () => {
    while (erasing?.seqs.length) {
      client.act({ type: "erase", gesture: erasing.gesture, seqs: erasing.seqs.splice(0, LIMITS.erase) });
    }
  };

  const finish = () => {
    // A click with a shape tool draws nothing.
    if (mine && (mine.kind === "pen" || far(mine.from, mine.to))) client.act({ type: "add", drawing: mine });
    if (placing) addNote(placing);
    mine = null;
    erasing = null;
    placing = null;
  };

  const down = (event: PointerEvent) => {
    if (event.target !== moving || pointer !== null || event.button !== 0) return;
    pointer = event.pointerId;
    moving.setPointerCapture(pointer); // the line goes on when the pointer leaves the board
    start(position(event));
    schedule();
  };

  const move = (event: PointerEvent) => {
    if (pointer === null) {
      cursor = position(event);
      changed = true;
    } else if (event.pointerId === pointer) {
      // The browser groups fast moves into one event; the details keep curves round.
      const details = event.getCoalescedEvents?.() ?? [];
      for (const detail of details.length ? details : [event]) continueTo(position(detail));
      schedule();
    }
  };

  const up = (event: PointerEvent) => {
    if (event.pointerId === pointer) {
      pointer = null;
      finish();
      schedule();
    }
    if (event.pointerType === "touch") leave(); // a finger that was lifted isn't anywhere
  };

  const leave = () => {
    if (pointer !== null) return;
    cursor = null;
    changed = true;
  };

  // One message at most per tick, whatever the mouse's speed.
  const timer = setInterval(() => {
    if (mine?.kind === "pen") {
      if (sent === mine.points.length) return;
      client.sendLive({ type: "preview", drawing: { ...mine, points: mine.points.slice(sent) } });
      sent = mine.points.length;
    } else if (changed) {
      if (mine) client.sendLive({ type: "preview", drawing: mine });
      else if (client.dragging) client.sendLive({ type: "drag", ...client.dragging });
      else client.sendLive({ type: "cursor", at: cursor });
      changed = false;
    }
  }, SEND_EVERY);

  resize.observe(moving);
  const stopListening = client.onBoard(schedule);
  board.addEventListener("pointerdown", down);
  board.addEventListener("pointermove", move);
  board.addEventListener("pointerup", up);
  board.addEventListener("pointercancel", up);
  board.addEventListener("pointerleave", leave);

  return () => {
    clearInterval(timer);
    cancelAnimationFrame(frame);
    resize.disconnect();
    stopListening();
    board.removeEventListener("pointerdown", down);
    board.removeEventListener("pointermove", move);
    board.removeEventListener("pointerup", up);
    board.removeEventListener("pointercancel", up);
    board.removeEventListener("pointerleave", leave);
  };
}

function clear(context: CanvasRenderingContext2D) {
  context.clearRect(0, 0, BOARD.width, BOARD.height);
}
