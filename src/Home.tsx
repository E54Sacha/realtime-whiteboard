import { useState } from "react";

export function Home() {
  const [state, setState] = useState<"idle" | "creating" | "failed">("idle");

  const create = async (page: "r" | "two") => {
    setState("creating");
    try {
      const response = await fetch("/api/rooms", { method: "POST" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { id } = (await response.json()) as { id: string };
      location.assign(`/${page}/${id}`);
    } catch {
      setState("failed");
    }
  };

  return (
    <main className="home">
      <div className="home-board">
        <h1>Draw on the same board, at the same time</h1>
        <p>Create a board and send its link. Whoever opens it draws with you, without an account.</p>
        <div className="home-action">
          <button className="button" onClick={() => create("r")} disabled={state === "creating"}>
            {state === "creating" ? "Creating the board…" : "Create a board"}
          </button>
          <Scribbles />
        </div>
        <button className="link" onClick={() => create("two")} disabled={state === "creating"}>
          Nobody around? Open it twice, side by side
        </button>
        <p role="status">{state === "failed" && "The board couldn’t be created. Check your connection and try again."}</p>
      </div>
      <div className="tray" aria-hidden>
        <div className="markers">
          {["#e5383b", "#2563eb", "#16a34a"].map((color) => (
            <span key={color} className="marker" style={{ color }} />
          ))}
        </div>
      </div>
    </main>
  );
}

const RING = "M150 0C60 -8 8 24 10 56s74 54 154 50 138-28 134-62S230 -6 116 6";
const ARROW = "M470 96C440 40 390 34 328 50M350 30L326 50L352 66";

/** What the site does, shown once: two people draw at the same time around the button. */
function Scribbles() {
  return (
    <svg className="scribbles" viewBox="0 0 520 110" aria-hidden>
      <path d={RING} pathLength="1" stroke="#2563eb" />
      <path d={ARROW} pathLength="1" stroke="#e5383b" />
    </svg>
  );
}
