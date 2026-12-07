// Ember particle engine shared by the Web Worker (OffscreenCanvas) and the
// main-thread fallback. No DOM access here: everything arrives via handle().

export const MAX = 64;
const LINK = 130;  // px, constellation link distance (desktop only)
const REPEL = 130; // px, pointer influence radius
const MIN_FRAME_MS = 12; // cap at ~60-72fps (skip every other frame on 120/144Hz screens)
const SPRITE = 64; // px, square; ember and bokeh share the size and are scaled on draw
const BUCKETS = 6; // constellation alpha buckets (one path + stroke each)
const MAX_PAIRS = (MAX * (MAX - 1)) / 2;

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export type EngineMessage =
  | { type: 'init'; canvas?: OffscreenCanvas; w: number; h: number; light: boolean; reduced: boolean; visible: boolean }
  | { type: 'resize'; w: number; h: number }
  | { type: 'theme'; light: boolean }
  | { type: 'motion'; reduced: boolean }
  | { type: 'visibility'; running: boolean }
  | { type: 'pointer'; x: number; y: number };

export interface Scheduler {
  request(cb: (ts: number) => void): number;
  cancel(id: number): void;
}

export interface Engine {
  handle(msg: EngineMessage): void;
  destroy(): void;
}

export function createEngine(
  canvas: AnyCanvas,
  makeSpriteCanvas: (size: number) => AnyCanvas,
  sched: Scheduler,
): Engine {
  const ctx = canvas.getContext('2d') as Ctx;

  const x = new Float32Array(MAX), y = new Float32Array(MAX);
  const size = new Float32Array(MAX), speed = new Float32Array(MAX);
  const phase = new Float32Array(MAX), swayA = new Float32Array(MAX), swayF = new Float32Array(MAX);
  const twF = new Float32Array(MAX), base = new Float32Array(MAX);
  const kind = new Uint8Array(MAX);
  const ox = new Float32Array(MAX), oy = new Float32Array(MAX); // pointer displacement
  const rx = new Float32Array(MAX), ry = new Float32Array(MAX); // render positions
  const bucketPairs: Uint8Array[] = [];
  for (let b = 0; b < BUCKETS; b++) bucketPairs.push(new Uint8Array(MAX_PAIRS * 2));
  const bucketCount = new Int32Array(BUCKETS);

  let w = 0, h = 0, count = 0, seeded = 0;
  let light = false, reduced = false;
  let sprites: AnyCanvas[] = [];
  let raf = 0, prev = 0, t = 0;
  let links = false, mx = -9999, my = -9999;

  function sprite(stops: [number, string][]): AnyCanvas {
    const c = makeSpriteCanvas(SPRITE);
    c.width = c.height = SPRITE;
    const g = c.getContext('2d') as Ctx;
    const gr = g.createRadialGradient(SPRITE / 2, SPRITE / 2, 0, SPRITE / 2, SPRITE / 2, SPRITE / 2);
    for (const [o, col] of stops) gr.addColorStop(o, col);
    g.fillStyle = gr;
    g.fillRect(0, 0, SPRITE, SPRITE);
    return c;
  }

  function buildSprites(): AnyCanvas[] {
    // Dark ground: pale-hot cores blended additively. Light ground: saturated
    // deeper oranges with normal blending (a pale core would vanish).
    const ember = (core: string, mid: string, glow: string) => sprite(light
      ? [[0, core], [0.22, mid], [0.55, glow], [1, 'rgba(249,115,22,0)']]
      : [[0, core], [0.16, mid], [0.42, glow], [1, 'rgba(249,115,22,0)']]);
    // Bokeh: a pure radial falloff (no rim, no visible edge) in a warm orange; alpha is set per particle, <= 0.06 at the centre.
    const bokeh = (rgb: string) => sprite([[0, `rgba(${rgb},1)`], [0.4, `rgba(${rgb},0.5)`], [0.75, `rgba(${rgb},0.12)`], [1, `rgba(${rgb},0)`]]);
    return light
      ? [
          ember('rgba(234,88,12,0.95)', 'rgba(249,115,22,0.6)', 'rgba(249,115,22,0.18)'),
          ember('rgba(217,119,6,0.95)', 'rgba(245,158,11,0.6)', 'rgba(245,158,11,0.18)'),
          bokeh('234,88,12'),
          bokeh('217,119,6'),
        ]
      : [
          ember('rgba(255,236,200,1)', 'rgba(255,170,80,0.85)', 'rgba(249,115,22,0.3)'),
          ember('rgba(255,244,200,1)', 'rgba(253,200,80,0.85)', 'rgba(245,158,11,0.3)'),
          bokeh('249,115,22'),
          bokeh('245,158,11'),
        ];
  }

  function seed(i: number, anywhere: boolean) {
    const bokeh = i < 3; // exactly three soft warm motes
    kind[i] = (bokeh ? 2 : 0) + (Math.random() < 0.35 ? 1 : 0);
    size[i] = bokeh ? 40 + Math.random() * 30 : 5 + Math.random() * 6;
    speed[i] = bokeh ? 4 + Math.random() * 8 : 9 + Math.random() * 20;
    swayA[i] = 6 + Math.random() * 18;
    swayF[i] = 0.25 + Math.random() * 0.45;
    twF[i] = 0.8 + Math.random() * 1.4;
    phase[i] = Math.random() * 6.283;
    base[i] = bokeh ? 0.035 + Math.random() * 0.025 : 0.35 + Math.random() * 0.45;
    ox[i] = oy[i] = 0;
    x[i] = Math.random() * w;
    y[i] = anywhere ? Math.random() * h : h + size[i];
  }

  function resize(nw: number, nh: number) {
    const narrow = nw <= 768;
    w = nw; h = nh;
    canvas.width = Math.round(w); canvas.height = Math.round(h);
    links = !narrow;
    count = Math.min(narrow ? 22 : MAX, Math.max(8, Math.round((w * h) / (narrow ? 15000 : 22000))));
    for (let i = seeded; i < count; i++) seed(i, true);
    seeded = Math.max(seeded, count);
    for (let i = 0; i < count; i++) if (x[i] > w) x[i] = Math.random() * w;
    if (!raf) draw(); // keep a static frame correct after resize
  }

  function draw() {
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    const scale = (light ? 0.55 : 1) * (reduced ? 0.5 : 1);
    for (let i = 0; i < count; i++) {
      rx[i] = x[i] + Math.sin(t * swayF[i] + phase[i]) * swayA[i] + ox[i];
      ry[i] = y[i] + oy[i];
    }
    // Constellation: embers (not the bokeh motes, i < 3) closer than LINK get a
    // hairline. Pairs are bucketed by alpha: one path + one stroke per bucket.
    if (links && !reduced) {
      bucketCount.fill(0);
      const L2 = LINK * LINK;
      for (let i = 3; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const dx = rx[i] - rx[j], dy = ry[i] - ry[j];
          const d2 = dx * dx + dy * dy;
          if (d2 < L2) {
            const b = Math.min(BUCKETS - 1, ((1 - Math.sqrt(d2) / LINK) * BUCKETS) | 0);
            const n = bucketCount[b]++;
            bucketPairs[b][n * 2] = i; bucketPairs[b][n * 2 + 1] = j;
          }
        }
      }
      ctx.strokeStyle = light ? 'rgb(234,88,12)' : 'rgb(249,115,22)';
      ctx.lineWidth = 0.6;
      for (let b = 0; b < BUCKETS; b++) {
        const n = bucketCount[b];
        if (!n) continue;
        ctx.globalAlpha = ((b + 0.5) / BUCKETS) * 0.22 * scale;
        ctx.beginPath();
        const p = bucketPairs[b];
        for (let k = 0; k < n; k++) {
          const i = p[k * 2], j = p[k * 2 + 1];
          ctx.moveTo(rx[i], ry[i]); ctx.lineTo(rx[j], ry[j]);
        }
        ctx.stroke();
      }
    }
    for (let i = 0; i < count; i++) {
      const s = size[i];
      const fy = ry[i] / h;
      // Fade in from the bottom edge and out at the top so respawns never pop.
      const edge = Math.min(1, Math.max(0, fy) * 5, Math.max(0, 1.04 - fy) * 12);
      const a = base[i] * (0.62 + 0.38 * Math.sin(t * twF[i] + phase[i] * 1.7)) * edge * scale;
      if (a < 0.01) continue;
      ctx.globalAlpha = a;
      ctx.drawImage(sprites[kind[i]] as CanvasImageSource, rx[i] - s, ry[i] - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;
  }

  function frame(ts: number) {
    raf = sched.request(frame);
    if (prev && ts - prev < MIN_FRAME_MS) return;
    const dt = prev ? Math.min(0.05, (ts - prev) / 1000) : 0;
    prev = ts; t += dt;
    // Pointer repulsion: push away from the cursor/touch, then ease back to the drift path.
    const decay = Math.min(1, 1.6 * dt);
    const R2 = REPEL * REPEL;
    for (let i = 0; i < count; i++) {
      y[i] -= speed[i] * dt;
      if (y[i] < -size[i] * 2) { seed(i, false); continue; }
      const dx = rx[i] - mx, dy = ry[i] - my, d2 = dx * dx + dy * dy;
      if (d2 < R2 && d2 > 1) {
        const d = Math.sqrt(d2), f = (1 - d / REPEL) * 300 * dt / d;
        ox[i] += dx * f; oy[i] += dy * f;
      }
      ox[i] -= ox[i] * decay; oy[i] -= oy[i] * decay;
    }
    draw();
  }

  function setRunning(want: boolean) {
    if (want && !raf) { prev = 0; raf = sched.request(frame); }
    else if (!want && raf) { sched.cancel(raf); raf = 0; }
    if (!want) draw();
  }

  return {
    handle(m) {
      switch (m.type) {
        case 'init':
          light = m.light; reduced = m.reduced;
          sprites = buildSprites();
          resize(m.w, m.h);
          setRunning(m.visible && !m.reduced);
          break;
        case 'resize': resize(m.w, m.h); break;
        case 'theme':
          if (m.light !== light) { light = m.light; sprites = buildSprites(); if (!raf) draw(); }
          break;
        case 'motion': reduced = m.reduced; if (!raf) draw(); break;
        case 'visibility': setRunning(m.running); break;
        case 'pointer': mx = m.x; my = m.y; break;
      }
    },
    destroy() { if (raf) sched.cancel(raf); raf = 0; },
  };
}
