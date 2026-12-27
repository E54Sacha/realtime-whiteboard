import { NOTE_SIZE, type Drawing, type Note, type Point } from "../shared/protocol";

export function paint(context: CanvasRenderingContext2D, drawing: Drawing) {
  context.strokeStyle = drawing.color;
  context.lineWidth = drawing.size;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  if (drawing.kind === "pen") {
    const { points } = drawing;
    context.moveTo(...points[0]!);
    // Each point bends the line towards the middle of the next segment, which hides the corners.
    for (let i = 1; i < points.length - 1; i++) {
      const [x, y] = points[i]!;
      const [nextX, nextY] = points[i + 1]!;
      context.quadraticCurveTo(x, y, (x + nextX) / 2, (y + nextY) / 2);
    }
    context.lineTo(...points.at(-1)!); // with a single point, this makes a dot
  } else {
    for (const [first, ...rest] of outline(drawing)) {
      context.moveTo(...first!);
      for (const point of rest) context.lineTo(...point);
    }
  }
  context.stroke();
}

/** The drawing as lines from point to point: for painting the shapes, and to know what the eraser touches. */
function outline(drawing: Drawing): Point[][] {
  if (drawing.kind === "pen") return [drawing.points];
  const { from, to, size } = drawing;
  const [x1, y1] = from;
  const [x2, y2] = to;

  switch (drawing.kind) {
    case "rect":
      return [[from, [x2, y1], to, [x1, y2], from]];

    case "ellipse": {
      const steps = 72;
      const at = (i: number): Point => {
        const angle = (i / steps) * 2 * Math.PI;
        return [(x1 + x2 + (x2 - x1) * Math.cos(angle)) / 2, (y1 + y2 + (y2 - y1) * Math.sin(angle)) / 2];
      };
      return [Array.from({ length: steps + 1 }, (_, i) => at(i % steps))];
    }

    case "arrow": {
      const length = Math.hypot(x2 - x1, y2 - y1);
      const head = Math.min(40 + size * 2.5, length / 2);
      const direction = Math.atan2(y2 - y1, x2 - x1);
      const side = (turn: number): Point => [x2 - head * Math.cos(direction + turn), y2 - head * Math.sin(direction + turn)];
      return [[from, to], [side(0.5), to, side(-0.5)]];
    }
  }
}

/** Does the eraser, a disc that moved from `a` to `b`, touch the line itself? (Not the empty inside of a rectangle.) */
export function touches(drawing: Drawing, a: Point, b: Point, radius: number): boolean {
  const reach = radius + drawing.size / 2;
  const [left, top, right, bottom] = box(drawing);
  if (Math.max(a[0], b[0]) < left - reach || Math.min(a[0], b[0]) > right + reach) return false;
  if (Math.max(a[1], b[1]) < top - reach || Math.min(a[1], b[1]) > bottom + reach) return false;

  return outline(drawing).some((points) =>
    points.some((point, i) => segmentsDistance(a, b, points[i - 1] ?? point, point) <= reach),
  );
}

/** The same for a note, which is touched anywhere on its paper. */
export function touchesNote({ at: [left, top] }: Note, a: Point, b: Point, radius: number): boolean {
  const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (NOTE_SIZE / 8));
  for (let i = 0; i <= steps; i++) {
    const along = steps ? i / steps : 0;
    const [x, y] = [a[0] + (b[0] - a[0]) * along, a[1] + (b[1] - a[1]) * along];
    if (x > left - radius && x < left + NOTE_SIZE + radius && y > top - radius && y < top + NOTE_SIZE + radius) return true;
  }
  return false;
}

const boxes =new WeakMap<Drawing, [number, number, number, number]>();
function box(drawing: Drawing) {
  let known = boxes.get(drawing);
  if (!known) {
    const points = outline(drawing).flat();
    const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
    known = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    boxes.set(drawing, known);
  }
  return known;
}

function segmentsDistance(a: Point, b: Point, c: Point, d: Point): number {
  const side = (p: Point, q: Point, r: Point) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0; // they cross
  return Math.min(pointDistance(a, c, d), pointDistance(b, c, d), pointDistance(c, a, b), pointDistance(d, a, b));
}

function pointDistance([x, y]: Point, [x1, y1]: Point, [x2, y2]: Point): number {
  const [dx, dy] = [x2 - x1, y2 - y1];
  const length = dx * dx + dy * dy;
  const along = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / length));
  return Math.hypot(x - x1 - along * dx, y - y1 - along * dy);
}
