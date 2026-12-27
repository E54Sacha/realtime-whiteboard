import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { CLOSE, LIMITS, PEN_COLORS, PEN_SIZES, ROOM_ID, type Person } from "../shared/protocol";
import { Board, type Pen } from "./Board";
import { RoomClient } from "./room-client";

const COLOR_NAMES = ["Black", "Red", "Blue", "Green", "Orange", "Purple"];
const SIZE_NAMES = ["Thin", "Medium", "Thick"];
const NAME_KEY = "whiteboard-name";

export function Room({ id }: { id: string }) {
  const [exists, setExists] = useState<boolean | "unknown" | null>(null);
  const [name, setName] = useState<string | null>(null);

  useEffect(() => {
    if (!ROOM_ID.test(id)) return setExists(false);
    fetch(`/api/rooms/${id}`).then(
      (response) => setExists(response.ok || (response.status === 404 ? false : "unknown")),
      () => setExists("unknown"),
    );
  }, [id]);

  if (exists === null) return <main className="notice" aria-busy="true" />;
  if (exists === false) {
    return (
      <Notice title="This board doesn’t exist" text="Its link is incomplete, or everyone left more than 24 hours ago and it was erased.">
        <a className="button" href="/">Create a new board</a>
      </Notice>
    );
  }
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

function OpenRoom({ id, name }: { id: string; name: string }) {
  const [client, setClient] = useState<RoomClient | null>(null);
  useEffect(() => {
    const created = new RoomClient(id, name);
    setClient(created);
    return () => created.close();
  }, [id, name]);
  return client && <Session client={client} />;
}

function Session({ client }: { client: RoomClient }) {
  const state = useSyncExternalStore(client.onState, () => client.state);
  const [pen, setPen] = useState<Pen>({ color: PEN_COLORS[2], size: PEN_SIZES[1] });

  if (state.status === "connecting") return <main className="notice" aria-busy="true"><p>Opening the board…</p></main>;
  if (state.status === "closed") return <Closed code={state.code} />;
  return (
    <main className="room">
      <header className="top">
        <People people={state.people} you={state.you} />
        <ShareButton />
      </header>
      <div className="stage">
        <Board client={client} pen={pen} people={state.people} />
        <p className="turn">Turn your phone sideways for a bigger board.</p>
      </div>
      <Tray pen={pen} onPen={setPen} />
    </main>
  );
}

function People({ people, you }: { people: Person[]; you: string }) {
  return (
    <ul className="people" aria-label="People on the board">
      {people.map((person) => (
        <li key={person.id} style={{ background: person.color }}>
          {person.name}
          {person.id === you && " (you)"}
        </li>
      ))}
    </ul>
  );
}

function ShareButton() {
  const [label, setLabel] = useState("Copy link");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setLabel("Link copied");
      setTimeout(() => setLabel("Copy link"), 2000);
    } catch {
      window.prompt("Copy this link:", location.href);
    }
  };
  return (
    <button className="button" onClick={copy} aria-live="polite">
      {label}
    </button>
  );
}

function Tray({ pen, onPen }: { pen: Pen; onPen: (pen: Pen) => void }) {
  return (
    <div className="tray">
      <div className="markers" role="group" aria-label="Colour">
        {PEN_COLORS.map((color, i) => (
          <button
            key={color}
            className="marker"
            style={{ color }}
            aria-label={COLOR_NAMES[i]}
            aria-pressed={pen.color === color}
            onClick={() => onPen({ ...pen, color })}
          />
        ))}
      </div>
      <div className="sizes" role="group" aria-label="Line thickness">
        {PEN_SIZES.map((size, i) => (
          <button key={size} aria-label={SIZE_NAMES[i]} aria-pressed={pen.size === size} onClick={() => onPen({ ...pen, size })}>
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
  if (code === CLOSE.boardFull) {
    return (
      <Notice title="This board has no room left" text={`It holds ${LIMITS.items.toLocaleString("en")} lines. Start a new one to keep drawing.`}>
        <a className="button" href="/">Create a new board</a>
      </Notice>
    );
  }
  return <Reload title="Connection lost" text="Your finished lines are saved on the board. Reload to come back to it." />;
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
