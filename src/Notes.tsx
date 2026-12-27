import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { BOARD, LIMITS, NOTE_SIZE, type Point } from "../shared/protocol";
import { layout, noteFontReady, NOTE_WEIGHT, PAPER } from "./note-paper";
import { noteKey, noteRef, piled, type RoomClient, type ShownNote } from "./room-client";

const DRAG_FROM = 5; // screen pixels: below that, it's a click
const ARROWS: Record<string, Point> = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] };

/** The closest place where the whole note is on the board. */
export function onBoard([x, y]: Point): Point {
  const keep = (value: number, max: number) => Math.min(max - NOTE_SIZE, Math.max(0, Math.round(value)));
  return [keep(x, BOARD.width), keep(y, BOARD.height)];
}

/** The notes lie over the canvas as normal page elements: the browser already knows how to focus, read and click them. */
export function Notes({ client, onOpen, through }: { client: RoomClient; onOpen: (key: string) => void; through: boolean }) {
  const notes = useSyncExternalStore(client.onBoard, () => client.notes);
  const [fontReady, setFontReady] = useState(false);
  useEffect(() => void noteFontReady().then(() => setFontReady(true)), []);

  // The elements keep their order and only their z-index changes: moving an element in the page would drop the note being
  // dragged.
  const height = new Map(piled(notes).map((note, i) => [note, i]));
  return (
    <div className="notes" data-through={through || undefined}>
      {notes.map((note) => (
        <NoteOnBoard key={noteKey(note)} client={client} note={note} z={height.get(note)!} fontReady={fontReady} onOpen={onOpen} />
      ))}
    </div>
  );
}

type NoteProps = { client: RoomClient; note: ShownNote; z: number; fontReady: boolean; onOpen: (key: string) => void };

const NoteOnBoard = memo(function NoteOnBoard({ client, note, z, onOpen }: NoteProps) {
  const key = noteKey(note);
  const held = useRef<{ pointer: number; from: Point; at: Point; moved: boolean } | null>(null);
  const dragged = useRef(false); // the browser sends a click after a drag too
  const keys = useRef(crypto.randomUUID()); // one gesture for undo, however many times the arrow keys repeat
  const { size, lines } = layout(note.text);

  // Someone erased it while I was moving it.
  useEffect(() => () => void (held.current?.moved && client.drag(null)), [client]);

  const down = (event: PointerEvent) => {
    dragged.current = false;
    if (event.button !== 0 || held.current || client.dragging) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    held.current = { pointer: event.pointerId, from: [event.clientX, event.clientY], at: note.at, moved: false };
  };
  const move = (event: PointerEvent) => {
    const start = held.current;
    if (start?.pointer !== event.pointerId) return;
    const [dx, dy] = [event.clientX - start.from[0], event.clientY - start.from[1]];
    if (!start.moved && Math.hypot(dx, dy) < DRAG_FROM) return;
    start.moved = dragged.current = true;
    const scale = BOARD.width / event.currentTarget.parentElement!.clientWidth;
    client.drag({ note: noteRef(note), at: onBoard([start.at[0] + dx * scale, start.at[1] + dy * scale]) });
  };
  const drop = (event: PointerEvent) => {
    if (held.current?.pointer !== event.pointerId) return;
    held.current = null;
    if (!client.dragging) return;
    client.act({ type: "move", gesture: crypto.randomUUID(), ...client.dragging });
    client.drag(null);
  };

  const press = (event: KeyboardEvent) => {
    const step = ARROWS[event.key];
    if (step) {
      event.preventDefault();
      client.act({ type: "move", gesture: keys.current, note: noteRef(note), at: onBoard([note.at[0] + step[0], note.at[1] + step[1]]) });
    } else if (event.key === "Delete" || event.key === "Backspace") client.act({ type: "delete", note: noteRef(note) });
  };

  return (
    <button
      className="note"
      style={{
        left: `${(note.at[0] / BOARD.width) * 100}%`,
        top: `${(note.at[1] / BOARD.height) * 100}%`,
        zIndex: z,
        background: PAPER[note.color],
      }}
      aria-label={note.text ? `Note: ${note.text}` : "Empty note"}
      aria-description="Enter to write, arrow keys to move, Delete to remove"
      onClick={() => dragged.current || onOpen(key)}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={drop}
      onPointerCancel={drop}
      onKeyDown={press}
      onFocus={() => (keys.current = crypto.randomUUID())}
    >
      <svg viewBox={`0 0 ${NOTE_SIZE} ${NOTE_SIZE}`} fontSize={size} fontWeight={NOTE_WEIGHT} aria-hidden>
        {lines.map((line, i) => (
          <text key={i} x={line.x} y={line.y}>{line.text}</text>
        ))}
      </svg>
    </button>
  );
});

/** The note, big enough to write on: where it lies on a computer, at the top of the screen on a phone. */
export function NoteEditor(props: { client: RoomClient; noteId: string; you: string; onClose: () => void }) {
  const { client, noteId, you, onClose } = props;
  const notes = useSyncExternalStore(client.onBoard, () => client.notes);
  const note = notes.find((one) => noteKey(one) === noteId);
  const dialog = useRef<HTMLDialogElement>(null);
  const [gesture] = useState(() => crypto.randomUUID());
  const wrote = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || !note) return;
    const board = document.querySelector(".board")!.getBoundingClientRect();
    element.style.setProperty("--x", `${board.left + (note.at[0] / BOARD.width) * board.width}px`);
    element.style.setProperty("--y", `${board.top + (note.at[1] / BOARD.height) * board.height}px`);
    element.showModal();
    const text = element.querySelector("textarea")!;
    text.setSelectionRange(text.value.length, text.value.length);
    return () => element.close();
    // Only when it opens: if someone moves the note meanwhile, the editor stays where I'm writing.
  }, []);

  // Someone erased it while I was writing.
  useEffect(() => {
    if (!note) onClose();
  }, [note, onClose]);
  if (!note) return null;

  const remove = () => {
    client.act({ type: "delete", note: noteRef(note) });
    onClose();
  };
  // An empty note says nothing: it goes, unless someone else has just put it there and is about to write.
  const finish = () => (!note.text.trim() && (note.by === you || wrote.current) ? remove() : onClose());

  return (
    <dialog
      ref={dialog}
      className="note-editor"
      style={{ background: PAPER[note.color] }}
      aria-label="Write on the note"
      onCancel={(event) => {
        event.preventDefault(); // Escape
        finish();
      }}
      onPointerDown={(event) => event.target === dialog.current && finish()}
    >
      <div>
        <textarea
          value={note.text}
          maxLength={LIMITS.note}
          placeholder="Write something"
          aria-label="Text of the note"
          autoFocus
          onChange={(event) => {
            wrote.current = true;
            client.act({ type: "edit", gesture, note: noteRef(note), text: event.target.value });
          }}
          onKeyDown={(event) => event.key === "Enter" && (event.ctrlKey || event.metaKey) && finish()}
        />
        <button className="button" onClick={finish}>Done</button>
        <button className="button plain" onClick={remove}>Delete note</button>
      </div>
    </dialog>
  );
}
