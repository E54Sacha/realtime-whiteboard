import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { CLOSE, LIMITS, PEN_COLORS, PEN_SIZES, ROOM_ID, type Person } from "../shared/protocol";
import { Board, type Pen, type Tool } from "./Board";
import { Chat } from "./Chat";
import { NoteEditor } from "./Notes";
import { RoomClient } from "./room-client";
import { saveImage } from "./save-image";

const COLOR_NAMES = ["Black", "Red", "Blue", "Green", "Orange", "Purple"];
const SIZE_NAMES = ["Thin", "Medium", "Thick"];
const NAME_KEY = "whiteboard-name";

export function Room({ id }: { id: string }) {
  const [exists, setExists] = useState<boolean | "unknown" | null>(null);
  const [name, setName] = useState(nameFromPage);

  useEffect(() => {
    if (!ROOM_ID.test(id)) return setExists(false);
    fetch(`/api/rooms/${id}`).then(
      (response) => setExists(response.ok || (response.status === 404 ? false : "unknown")),
      () => setExists("unknown"),
    );
  }, [id]);

  if (exists === null) return <main className="notice" aria-busy="true" />;
  if (exists === false) return <Gone />;
  if (exists === "unknown") return <Reload title="The board can’t be reached" text="Check your internet connection, then try again." />;
  if (name === null) return <NameForm onName={setName} />;
  return <OpenRoom id={id} name={name} />;
}

function NameForm({ onName }: { onName: (name: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    if (!name) return;
    try {
      localStorage.setItem(NAME_KEY, name);
    } catch {
      // Private browsing can refuse: the name just won't be remembered.
    }
    onName(name);
  };
  return (
    <main className="notice">
      <form className="sheet" onSubmit={submit}>
        <label htmlFor="name">Your name on the board</label>
        <input id="name" name="name" defaultValue={rememberedName()} maxLength={LIMITS.name} required autoFocus autoComplete="nickname" />
        <p>The others see it next to your cursor.</p>
        <button className="button">Join the board</button>
      </form>
    </main>
  );
}

function rememberedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

/** On the side-by-side page, each half already has its name: /r/<room id>#as=Left */
function nameFromPage(): string | null {
  return new URLSearchParams(location.hash.slice(1)).get("as")?.trim().slice(0, LIMITS.name) || null;
}

/** How the server recognises this tab after a cut or a reload. One per tab, so two tabs are two people. */
function mySecret(room: string): string {
  // The two halves of the side-by-side page share one tab's storage, but they're two people.
  const key = `whiteboard-secret-${room}${nameFromPage() ?? ""}`;
  try {
    const known = sessionStorage.getItem(key);
    if (known) return known;
    const secret = crypto.randomUUID();
    sessionStorage.setItem(key, secret);
    return secret;
  } catch {
    return crypto.randomUUID();
  }
}

function OpenRoom({ id, name }: { id: string; name: string }) {
  const [client, setClient] = useState<RoomClient | null>(null);
  useEffect(() => {
    const created = new RoomClient(id, name, mySecret(id));
    setClient(created);
    return () => created.close();
  }, [id, name]);
  return client && <Session client={client} />;
}

function Session({ client }: { client: RoomClient }) {
  const state = useSyncExternalStore(client.onState, () => client.state);
  const [pen, setPen] = useState<Pen>({ tool: "pen", color: PEN_COLORS[2], size: PEN_SIZES[1] });
  const [openNote, setOpenNote] = useState<string | null>(null);
  const closeNote = useCallback(() => setOpenNote(null), []);
  const [chatOpen, setChatOpen] = useState(false);
  const canUndo = state.status === "open" && state.canUndo;
  const lastLine = state.status === "open" ? (state.chat.at(-1)?.seq ?? 0) : 0;
  const [read, setRead] = useState<number | null>(null); // the last chat line I've seen; null: not connected yet

  useEffect(() => {
    if (state.status === "open" && (chatOpen || read === null)) setRead(lastLine);
  }, [state.status, chatOpen, read, lastLine]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const undo = (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z";
      if (!undo || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      if (canUndo) client.act({ type: "undo" });
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [client, canUndo]);

  if (state.status === "connecting") return <main className="notice" aria-busy="true"><p>Opening the board…</p></main>;
  if (state.status === "closed") return <Closed code={state.code} />;

  const unread = state.chat.filter((line) => line.seq > (read ?? lastLine) && line.by !== state.you).length;
  return (
    <main className="room" data-chat={chatOpen || undefined}>
      <header className="top">
        <People people={state.people} you={state.you} online={state.online} />
        <button className="button quiet" onClick={() => setChatOpen(!chatOpen)} aria-expanded={chatOpen}>
          Chat
          {unread > 0 && !chatOpen && <span className="unread" aria-label={`${unread} new`}>{unread}</span>}
        </button>
        <SaveButton client={client} />
        <ShareButton />
      </header>
      <div className="stage">
        <Board client={client} pen={pen} people={state.people} you={state.you} onOpenNote={setOpenNote} />
        <p className="turn">Turn your phone sideways for a bigger board.</p>
        <p className="status" role="status">
          {!state.online && <span>Reconnecting… You can keep drawing, it will be sent.</span>}
          {state.online && state.boardFull && <span>The board is full: your last change wasn’t kept. Erase something to make room.</span>}
        </p>
      </div>
      <Tray pen={pen} onPen={setPen} canUndo={canUndo} onUndo={() => client.act({ type: "undo" })} />
      {openNote && <NoteEditor key={openNote} client={client} noteId={openNote} you={state.you} onClose={closeNote} />}
      {chatOpen && (
        <Chat
          lines={state.chat}
          sending={state.sending}
          onSend={(text) => client.act({ type: "chat", text })}
          onClose={() => setChatOpen(false)}
        />
      )}
    </main>
  );
}

function People({ people, you, online }: { people: Person[]; you: string; online: boolean }) {
  return (
    <ul className="people" aria-label="People on the board" data-offline={!online || undefined}>
      {people.map((person) => (
        <li key={person.id} style={{ background: person.color }}>
          {person.name}
          {person.id === you && " (you)"}
        </li>
      ))}
    </ul>
  );
}

function SaveButton({ client }: { client: RoomClient }) {
  const save = () => saveImage(client).catch(() => window.alert("Your browser couldn’t make the image. Try a screenshot instead."));
  return (
    <button className="button quiet icon" onClick={save} title="Download the board as an image" aria-label="Download the board as an image">
      <svg viewBox="0 0 24 24"><path d="M12 4v11M7 10.500l5 5 5-5M5 20h14" /></svg>
    </button>
  );
}

function ShareButton() {
  const [label, setLabel] = useState("Copy link");
  const copy = async () => {
    const link = location.origin + location.pathname; // without the name that the side-by-side page adds
    try {
      await navigator.clipboard.writeText(link);
      setLabel("Link copied");
      setTimeout(() => setLabel("Copy link"), 2000);
    } catch {
      window.prompt("Copy this link:", link);
    }
  };
  return (
    <button className="button" onClick={copy} aria-live="polite">
      {label}
    </button>
  );
}

const TOOLS: { tool: Tool; name: string; icon: string }[] = [
  { tool: "pen", name: "Pen", icon: "M4 17c3-11 6-11 7-5s4 5 9-5" },
  { tool: "rect", name: "Rectangle", icon: "M4 6h16v12H4z" },
  { tool: "ellipse", name: "Circle", icon: "M12 4a8 8 0 100 16 8 8 0 000-16z" },
  { tool: "arrow", name: "Arrow", icon: "M5 19L19 5M9 5h10v10" },
  { tool: "note", name: "Sticky note", icon: "M5 5h14v9l-5 5H5zM19 14h-5v5" },
  { tool: "eraser", name: "Eraser", icon: "M8 20l-4-4a2 2 0 010-3l9-9a2 2 0 013 0l4 4a2 2 0 010 3l-9 9zM8.500 8.500l7 7M8 20h12" },
];

function Tray(props: { pen: Pen; onPen: (pen: Pen) => void; canUndo: boolean; onUndo: () => void }) {
  const { pen, onPen, canUndo, onUndo } = props;
  // Taking a marker while holding the eraser means "I want to draw". For a note, it chooses the paper.
  const drawing = pen.tool === "eraser" ? "pen" : pen.tool;
  return (
    <div className="tray">
      <div className="tools" role="group" aria-label="Tool">
        {TOOLS.map(({ tool, name, icon }) => (
          <button key={tool} title={name} aria-label={name} aria-pressed={pen.tool === tool} onClick={() => onPen({ ...pen, tool })}>
            <svg viewBox="0 0 24 24"><path d={icon} /></svg>
          </button>
        ))}
        <button title="Undo my last action" aria-label="Undo my last action" disabled={!canUndo} onClick={onUndo}>
          <svg viewBox="0 0 24 24"><path d="M8 4L4 8l4 4M4 8h10a6 6 0 010 12H8" /></svg>
        </button>
      </div>
      <div className="markers" role="group" aria-label="Colour">
        {PEN_COLORS.map((color, i) => (
          <button
            key={color}
            className="marker"
            style={{ color }}
            aria-label={COLOR_NAMES[i]}
            aria-pressed={pen.color === color}
            onClick={() => onPen({ ...pen, tool: drawing, color })}
          />
        ))}
      </div>
      <div className="sizes" role="group" aria-label="Line thickness">
        {PEN_SIZES.map((size, i) => (
          <button key={size} aria-label={SIZE_NAMES[i]} aria-pressed={pen.size === size} onClick={() => onPen({ ...pen, tool: drawing === "note" ? "pen" : drawing, size })}>
            <span style={{ width: 4 + size / 2, height: 4 + size / 2, background: pen.color }} />
          </button>
        ))}
      </div>
    </div>
  );
}

function Closed({ code }: { code: number }) {
  if (code === CLOSE.roomFull) {
    return <Reload title="This board is full" text={`${LIMITS.people} people are already drawing on it. Try again when someone leaves.`} />;
  }
  if (code === CLOSE.roomGone) return <Gone />;
  if (code === CLOSE.replaced) {
    return <Reload title="This board is open in another tab" text="Continue there, or reload to use it here." />;
  }
  if (code === CLOSE.tooFast) {
    return <Reload title="Disconnected" text="This page sent too many messages at once. What was already on the board is saved." />;
  }
  return <Reload title="This page is out of date" text="The site has probably been updated. Reload to come back to the board: it’s saved." />;
}

function Gone() {
  return (
    <Notice title="This board doesn’t exist" text="Its link is incomplete, or everyone left more than 24 hours ago and it was erased.">
      <a className="button" href="/">Create a new board</a>
    </Notice>
  );
}

function Reload(props: { title: string; text: string }) {
  return (
    <Notice {...props}>
      <button className="button" onClick={() => location.reload()}>Reload</button>
    </Notice>
  );
}

function Notice({ title, text, children }: { title: string; text: string; children: React.ReactNode }) {
  return (
    <main className="notice">
      <div className="sheet">
        <h1>{title}</h1>
        <p>{text}</p>
        {children}
      </div>
    </main>
  );
}
