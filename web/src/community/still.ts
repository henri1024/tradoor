/**
 * A chart as the server drew it (bins/server showcase): its shapes and its words,
 * in the screen's own pixels. Filled in here as the engine fills its own on a 2D
 * canvas (crates/wasm gl.rs and text.rs), so a card looks as the chart would, with
 * no engine, no bars and no script run — and no image either.
 */
export interface Still {
  /** The canvas, in the screen's pixels, and how many of them make one of the page's. */
  w: number;
  h: number;
  dpr: number;
  ground: string;
  clips: [x: number, y: number, w: number, h: number][];
  /** Runs of one colour: the clip they are drawn within (-1: none), the colour, the path. */
  shapes: [clip: number, color: string, path: string][];
  texts: [clip: number, x: number, y: number, text: string, color: string, align: CanvasTextAlign, baseline: CanvasTextBaseline, size: number, bold: 0 | 1, box: string | 0, soft: 0 | 1][];
}

const FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

/** The box behind a text `width` wide: left, top, width and height. */
export function boxOf([, x, y, , , align, baseline, size]: Still['texts'][number], width: number, dpr: number): [number, number, number, number] {
  const left = align === 'left' ? x : align === 'center' ? x - width / 2 : x - width;
  const height = size + 4 * dpr;
  const top = baseline === 'top' ? y - 2 * dpr : baseline === 'middle' ? y - height / 2 : y - height + 2 * dpr;
  return [left, top, width, height];
}

export function paint(canvas: HTMLCanvasElement, s: Still): void {
  canvas.width = s.w;
  canvas.height = s.h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('this browser will not draw');
  ctx.fillStyle = s.ground;
  ctx.fillRect(0, 0, s.w, s.h);
  let clip = -1;
  const within = (next: number) => {
    if (next === clip) return;
    if (clip >= 0) ctx.restore();
    if (next >= 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(...s.clips[next]!);
      ctx.clip();
    }
    clip = next;
  };
  for (const [at, color, path] of s.shapes) {
    within(at);
    ctx.fillStyle = color;
    ctx.fill(new Path2D(path));
  }
  for (const t of s.texts) {
    const [at, x, y, text, color, align, baseline, size, bold, box, soft] = t;
    within(at);
    ctx.font = `${bold ? 'bold ' : ''}${size}px ${FONT}`;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    if (box) {
      const [l, top, w, h] = boxOf(t, ctx.measureText(text).width, s.dpr);
      const d = s.dpr;
      ctx.fillStyle = box;
      if (soft) {
        ctx.fillRect(l - 5 * d, top - 2 * d, w + 10 * d, h + 4 * d);
        ctx.fillRect(l - 7 * d, top, w + 14 * d, h);
      } else ctx.fillRect(l - 3 * d, top, w + 6 * d, h);
    }
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
  within(-1);
}

/** A size on the page in whole pixels of the screen, and the zone its times are written in. */
export interface Size {
  w: number;
  h: number;
  dpr: number;
}
export function sizeOf(width: number, height: number, density: number, most: number): Size {
  const dpr = Math.min(most, Math.max(1, Math.round(density * 100) / 100));
  return { w: Math.floor(width * dpr), h: Math.floor(height * dpr), dpr };
}

/** How wide a letter of the font is, of its size: the server lays the price scale out by it, and has no font to measure. */
let letter = 0;
function letterWidth(): number {
  if (letter === 0) {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = `100px ${FONT}`;
    letter = Math.min(1, Math.max(0.3, Math.round((ctx?.measureText('0').width ?? 60) * 10) / 1000));
  }
  return letter;
}

/** The script's chart from the server, or null where it does not draw it: a reader's own engine does then. */
export async function still(id: string, updated: number, size: Size): Promise<Still | null> {
  const tz = -new Date().getTimezoneOffset();
  const r = await fetch(`/api/community/${encodeURIComponent(id)}/drawing?w=${size.w}&h=${size.h}&dpr=${size.dpr}&tz=${tz}&cw=${letterWidth()}&v=${updated}`).catch(() => null);
  return r?.ok ? ((await r.json().catch(() => null)) as Still | null) : null;
}
