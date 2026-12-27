import { BOARD, NOTE_SIZE } from "../shared/protocol";
import { layout, NOTE_FONT, NOTE_WEIGHT, noteFontReady, PAPER } from "./note-paper";
import { piled, type RoomClient } from "./room-client";
import { paint } from "./shapes";

/** Downloads the board as I see it, always in full size, even from a phone. */
export async function saveImage(client: RoomClient): Promise<void> {
  await noteFontReady();
  const canvas = document.createElement("canvas");
  canvas.width = BOARD.width;
  canvas.height = BOARD.height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, BOARD.width, BOARD.height);

  for (const item of client.items) if (item.kind !== "note" && !client.hidden.has(item.seq)) paint(context, item);
  for (const drawing of client.pending) paint(context, drawing);

  for (const note of piled(client.notes)) {
    const [x, y] = note.at;
    context.save();
    context.shadowColor = "rgb(27 31 59 / 0.3)";
    context.shadowBlur = 16;
    context.shadowOffsetY = 6;
    context.fillStyle = PAPER[note.color];
    context.fillRect(x, y, NOTE_SIZE, NOTE_SIZE);
    context.restore();
    const { size, lines } = layout(note.text);
    context.font = `${NOTE_WEIGHT} ${size}px ${NOTE_FONT}`;
    context.fillStyle = "#1b1f3b";
    for (const line of lines) context.fillText(line.text, x + line.x, y + line.y);
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The browser couldn't make the image");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, "0");
  link.download = `whiteboard-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.png`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
