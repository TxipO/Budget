// Dedicated worker: runs the ember engine on an OffscreenCanvas so scrolling,
// React work and other main-thread jank can never stall the animation.
import { createEngine, type Engine, type EngineMessage } from './particlesEngine';

const ctx = self as unknown as {
  postMessage(m: unknown): void;
  onmessage: ((e: MessageEvent<EngineMessage>) => void) | null;
  requestAnimationFrame?: (cb: (ts: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
};

const sched = ctx.requestAnimationFrame && ctx.cancelAnimationFrame
  ? { request: (cb: (ts: number) => void) => ctx.requestAnimationFrame!(cb), cancel: (id: number) => ctx.cancelAnimationFrame!(id) }
  : {
      request: (cb: (ts: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number,
      cancel: (id: number) => clearTimeout(id),
    };

let engine: Engine | null = null;

ctx.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      if (!m.canvas) throw new Error('no canvas');
      engine = createEngine(m.canvas, (s) => new OffscreenCanvas(s, s), sched);
      engine.handle(m);
      ctx.postMessage({ type: 'ready' });
    } else engine?.handle(m);
  } catch (err) {
    if (!engine) ctx.postMessage({ type: 'error', message: String(err) });
    else throw err;
  }
};
