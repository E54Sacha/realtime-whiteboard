import { NOTE_SIZE, type Note } from "../shared/protocol";

/** Each marker has its paper: the same colour, light enough to write on. */
export const PAPER: Record<Note["color"], string> = {
  "#1b1f3b": "#e3e6ee",
  "#e5383b": "#ffc4c6",
  "#2563eb": "#c5daff",
  "#16a34a": "#bdeccb",
  "#f59e0b": "#ffe08a",
  "#9333ea": "#e3ccff",
};

export const NOTE_FONT = '"Bricolage Grotesque Variable", system-ui, sans-serif';
export const NOTE_WEIGHT = 500;
const SIZES = [60, 52, 44, 38, 32, 28, 24];
const LINE = 1.22; // line height
const MARGIN = 36;
const WIDTH = NOTE_SIZE - 2 * MARGIN;

export type Layout = { size: number; lines: { x: number; y: number; text: string }[] };

const measure = document.createElement("canvas").getContext("2d")!;
let known = new Map<string, Layout>();

/** The biggest text that fits on the note, cut into lines. The page and the downloaded image both use it, so they show
 *  exactly the same thing, on any screen. */
export function layout(text: string): Layout {
  let found = known.get(text);
  if (!found) {
    if (known.size > 1000) known = new Map();
    known.set(text, (found = fit(text)));
  }
  return found;
}

/** The text was measured with another font while ours was loading. */
export async function noteFontReady(): Promise<void> {
  await document.fonts.load(`${NOTE_WEIGHT} 40px ${NOTE_FONT}`).catch(() => {});
  known = new Map();
}

function fit(text: string): Layout {
  for (const size of SIZES) {
    const most = Math.floor(WIDTH / (size * LINE));
    const { lines, cut } = wrap(text, size);
    const last = size === SIZES.at(-1);
    if (!last && (cut || lines.length > most)) continue;
    if (lines.length > most) lines.splice(most - 1, Infinity, `${lines[most - 1]!.trimEnd()}…`);
    return { size, lines: lines.map((line, i) => ({ x: MARGIN, y: MARGIN + size * (0.9 + i * LINE), text: line })) };
  }
  throw new Error("unreachable: the last size always fits");
}

/** `cut`: a word was too long for a line and had to be broken. */
function wrap(text: string, size: number): { lines: string[]; cut: boolean } {
  measure.font = `${NOTE_WEIGHT} ${size}px ${NOTE_FONT}`;
  const fits = (line: string) => measure.measureText(line.trimEnd()).width <= WIDTH;
  const lines: string[] = [];
  let cut = false;
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.match(/\S*\s*/g)!) {
      if (fits(line + word)) {
        line += word;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const letter of word) {
        if (!fits(line + letter)) {
          lines.push(line);
          line = "";
          cut = true;
        }
        line += letter;
      }
    }
    lines.push(line);
  }
  return { lines, cut };
}
