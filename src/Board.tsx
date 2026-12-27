import { useEffect, useRef, useSyncExternalStore } from "react";
import { BOARD, LIMITS, SEND_EVERY, type Person, type Point, type Stroke } from "../shared/protocol";
import type { RoomClient } from "./room-client";

export type Pen = Pick<Stroke, "color" | "size">;

/** Points closer than this (in board units) add nothing you can see. */
const MIN_STEP = 3;

/** Two canvases on top of each other: finished items below, lines being drawn above.
 *  So a moving line only redraws itself, not the thousands of items under it. */
export function Board({ client, pen, people }: { client: RoomClient; pen: Pen; people: Person[] }) {
  const finished = useRef<HTMLCanvasElement>(null);
  const moving = useRef<HTMLCanvasElement>(null);
  const penRef = useRef(pen);
  useEffect(() => {
    penRef.current = pen;
  }, [pen]);

  useEffect(() => connect(client, finished.current!, moving.current!, penRef), [client]);

  return (
    <div className="board">
      <canvas ref={finished} />
      <canvas ref={moving} className="board-input" aria-label="Whiteboard. Draw with a mouse, a finger or a pen." />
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
): () => void {
  const below = finished.getContext("2d")!;
  const above = moving.getContext("2d")!;

  // --- Drawing ---
  let drawn = 0; // how many of client.items are already on the canvas below
  let items = client.items;
  let frame = 0;

  const repaint = () => {
    frame = 0;
    if (items !== client.items) {
      items = client.items; // a new list: start again
      clear(below);
      drawn = 0;
    }
    while (drawn < items.length) paint(below, items[drawn++]!);

    clear(above);
    for (const stroke of client.pending.values()) paint(above, stroke);
    for (const stroke of client.live.values()) paint(above, stroke);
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
    drawn = 0;
    cancelAnimationFrame(frame);
    repaint(); // now rather than at the next frame, or the board blinks
  });

  // --- The pointer ---
  let mine: Stroke | null = null;
  let pointer: number | null = null; // the finger or mouse that is drawing; the others are ignored
  let sent = 0; // how many points of my line the others already have
  let cursor: Point | null = null;
  let cursorChanged = false;

  const position = (event: PointerEvent): Point => {
    const box = moving.getBoundingClientRect();
    const scale = (value: number, size: number, max: number) => Math.min(max, Math.max(0, Math.round((value / size) * max)));
    return [
      scale(event.clientX - box.left, box.width, BOARD.width),
      scale(event.clientY - box.top, box.height, BOARD.height),
    ];
  };

  const start = (at: Point) => {
    mine = { id: crypto.randomUUID(), ...pen.current, points: [at] };
    sent = 0;
  };
  const finish = () => {
    if (mine) client.add(mine);
    mine = null;
  };

  const down = (event: PointerEvent) => {
    if (pointer !== null || event.button !== 0) return;
    pointer = event.pointerId;
    moving.setPointerCapture(pointer); // the line goes on when the pointer leaves the board
    start(position(event));
    schedule();
  };

  const move = (event: PointerEvent) => {
    if (pointer === null) {
      cursor = position(event);
      cursorChanged = true;
      return;
    }
    if (event.pointerId !== pointer || !mine) return;
    // The browser groups fast moves into one event; the details keep curves round.
    const details = event.getCoalescedEvents?.() ?? [];
    for (const detail of details.length ? details : [event]) {
      const at = position(detail);
      const last: Point = mine.points.at(-1)!;
      if (Math.hypot(at[0] - last[0], at[1] - last[1]) < MIN_STEP) continue;
      if (mine.points.length === LIMITS.points) {
        finish();
        start(last); // a very long line continues as a second item
      }
      mine.points.push(at);
    }
    schedule();
  };

  const up = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    pointer = null;
    finish();
    if (event.pointerType === "touch") leave(); // a finger that was lifted isn't anywhere
  };

  const leave = () => {
    if (pointer !== null) return;
    cursor = null;
    cursorChanged = true;
  };

  // One message at most per tick, whatever the mouse's speed.
  const timer = setInterval(() => {
    if (mine) {
      if (sent === mine.points.length) return;
      client.send({ type: "preview", stroke: { ...mine, points: mine.points.slice(sent) } });
      sent = mine.points.length;
    } else if (cursorChanged) {
      client.send({ type: "cursor", at: cursor });
      cursorChanged = false;
    }
  }, SEND_EVERY);

  resize.observe(moving);
  const stopListening = client.onBoard(schedule);
  moving.addEventListener("pointerdown", down);
  moving.addEventListener("pointermove", move);
  moving.addEventListener("pointerup", up);
  moving.addEventListener("pointercancel", up);
  moving.addEventListener("pointerleave", leave);

  return () => {
    clearInterval(timer);
    cancelAnimationFrame(frame);
    resize.disconnect();
    stopListening();
    moving.removeEventListener("pointerdown", down);
    moving.removeEventListener("pointermove", move);
    moving.removeEventListener("pointerup", up);
    moving.removeEventListener("pointercancel", up);
    moving.removeEventListener("pointerleave", leave);
  };
}

function clear(context: CanvasRenderingContext2D) {
  context.clearRect(0, 0, BOARD.width, BOARD.height);
}

function paint(context: CanvasRenderingContext2D, { color, size, points }: Stroke) {
  const first = points[0]!;
  context.strokeStyle = color;
  context.lineWidth = size;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  context.moveTo(...first);
  // Each point bends the line towards the middle of the next segment, which hides the corners.
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i]!;
    const [nextX, nextY] = points[i + 1]!;
    context.quadraticCurveTo(x, y, (x + nextX) / 2, (y + nextY) / 2);
  }
  context.lineTo(...points.at(-1)!); // with a single point, this makes a dot
  context.stroke();
}
