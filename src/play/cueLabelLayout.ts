// Placing the opponent-cue labels on the board so they never cover each other
// (#926: "There's green text and yellow text overlapping on Nal Hutta").
//
// The labels used to stack upwards from the system by a fixed step and stop at
// the top edge of the map. Near the edge (Nal Hutta, Kessel) every label past
// the first was stopped at the same height, so they were drawn on top of one
// another; labels of neighbouring systems, and the ones on the arrows, were
// never compared at all. Now each label takes the first free slot: upwards
// from its system, then below it.

const STEP = 14;          // one line of 12px text
const ASCENT = 11;        // above the text baseline
const DESCENT = 3;        // below it
const CHAR_W = 0.6;       // average bold glyph width / font size, on the wide side
const EDGE = 4;

type Rect = { l: number; r: number; t: number; b: number };

export type PlacedLabel = { x: number; y: number };

export class CueLabelLayout {
  private taken: Rect[] = [];
  constructor(private readonly width: number, private readonly height: number) {}

  static textWidth(text: string, fontSize = 12): number {
    return text.length * fontSize * CHAR_W;
  }

  /** Text baseline (centred on the returned x) for a label that wants to sit at
   *  `base`, and may use slots from `below` downwards once the space above is
   *  used up. */
  place(x: number, base: number, below: number, text: string, fontSize = 12): PlacedLabel {
    const half = CueLabelLayout.textWidth(text, fontSize) / 2;
    const cx = Math.max(EDGE + half, Math.min(this.width - EDGE - half, x));
    const rect = (y: number): Rect => ({ l: cx - half, r: cx + half, t: y - ASCENT, b: y + DESCENT });
    const free = (y: number) => {
      const a = rect(y);
      return !this.taken.some((o) => a.l < o.r && o.l < a.r && a.t < o.b && o.t < a.b);
    };
    const top = ASCENT + 1;
    const bottom = this.height - DESCENT - 1;
    const slots: number[] = [];
    for (let y = Math.max(top, base); y >= top; y -= STEP) slots.push(y);
    for (let y = Math.max(top, below); y <= bottom; y += STEP) slots.push(y);
    const y = slots.find(free) ?? Math.max(top, base);
    this.taken.push(rect(y));
    return { x: cx, y };
  }
}
