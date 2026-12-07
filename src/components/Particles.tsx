'use client';
import { useEffect, useRef, useState } from 'react';
import { createEngine, type EngineMessage } from './particlesEngine';

// Warm ember field behind the whole app: small glowing embers drifting upward
// with a slight sway and twinkle, thin constellation lines between nearby
// embers (desktop), and a pointer that scatters them (they drift back). Plus a
// few large soft bokeh motes.
//
// Performance design: the simulation and drawing live in particlesEngine.ts and
// run inside a dedicated Web Worker (particles.worker.ts) on an OffscreenCanvas,
// so scrolling, React renders and other main-thread work cannot stall or
// throttle the animation; there is no scroll listener at all. The main thread
// only forwards small messages (init/resize/theme/motion/visibility/pointer).
// If OffscreenCanvas transfer or the worker is unavailable or fails before
// acknowledging init, the very same engine runs on the main thread (on a fresh
// <canvas>, since a transferred one can no longer give a 2d context). Drawing
// follows every animation frame, dt-based, capped at ~60fps (halves the cost on
// 120/144Hz screens). Glow comes from pre-rendered sprites + drawImage (no
// shadowBlur, no per-frame gradients), typed arrays, constellation lines are
// batched into 6 alpha buckets (one stroke each), and the particle count scales
// with area. The loop only runs while the tab is visible, the canvas is in view
// and motion is not reduced (then one faint static frame is drawn). DPR is fixed
// at 1 (the glow is soft, it gains nothing from more pixels). The canvas has its
// own compositor layer (will-change + contain).

const transferred = new WeakSet<HTMLCanvasElement>();

export default function Particles() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [key, setKey] = useState(0);
  const forceFallback = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // A canvas that was already transferred (e.g. StrictMode remount) is dead: get a fresh one.
    if (transferred.has(canvas)) { setKey((k) => k + 1); return; }

    const isLight = () => document.documentElement.getAttribute('data-theme') === 'light';
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = mq.matches;
    let tabVisible = !document.hidden;
    let inView = true;
    let mx = -9999, my = -9999;
    let disposed = false;
    let worker: Worker | null = null;
    let send: (m: EngineMessage) => void = () => {};
    let stop: () => void = () => {};

    const initMsg = (c?: OffscreenCanvas): EngineMessage => ({
      type: 'init', canvas: c, w: window.innerWidth, h: window.innerHeight,
      light: isLight(), reduced, visible: tabVisible && inView,
    });

    function startFallback() {
      const eng = createEngine(
        canvas!,
        (s) => { const c = document.createElement('canvas'); c.width = c.height = s; return c; },
        { request: (cb) => requestAnimationFrame(cb), cancel: (id) => cancelAnimationFrame(id) },
      );
      send = (m) => eng.handle(m);
      stop = () => eng.destroy();
      eng.handle(initMsg());
    }

    function startWorker(): boolean {
      if (forceFallback.current || !('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return false;
      let ready = false;
      const fail = () => {
        if (ready || disposed) return;
        forceFallback.current = true;
        worker?.terminate(); worker = null;
        send = () => {}; // fresh canvas + effect rerun takes over
        setKey((k) => k + 1);
      };
      try {
        worker = new Worker(new URL('./particles.worker.ts', import.meta.url));
        worker.onmessage = (e: MessageEvent<{ type: string }>) => {
          if (e.data.type === 'ready') ready = true;
          else if (e.data.type === 'error') fail();
        };
        worker.onerror = fail;
        worker.onmessageerror = fail;
        const off = canvas!.transferControlToOffscreen();
        transferred.add(canvas!);
        const wk = worker;
        send = (m) => wk.postMessage(m);
        wk.postMessage(initMsg(off), [off]);
        stop = () => wk.terminate();
        return true;
      } catch {
        worker?.terminate(); worker = null;
        if (transferred.has(canvas!)) { forceFallback.current = true; setKey((k) => k + 1); return true; }
        return false;
      }
    }

    if (!startWorker()) startFallback();

    const sync = () => send({ type: 'visibility', running: tabVisible && inView && !reduced });

    let rt = 0;
    const onResize = () => {
      clearTimeout(rt);
      rt = window.setTimeout(() => send({ type: 'resize', w: window.innerWidth, h: window.innerHeight }), 150);
    };
    // Listen on window (the canvas stays pointer-events:none, so clicks reach the content).
    const setPtr = (x: number, y: number) => { if (x !== mx || y !== my) { mx = x; my = y; send({ type: 'pointer', x, y }); } };
    const onPtr = (e: PointerEvent) => setPtr(e.clientX, e.clientY);
    const onPtrEnd = (e: PointerEvent) => { if (e.pointerType !== 'mouse') setPtr(-9999, -9999); };
    const onLeave = () => setPtr(-9999, -9999);
    const onVis = () => { tabVisible = !document.hidden; sync(); };
    const onMotion = () => { reduced = mq.matches; send({ type: 'motion', reduced }); sync(); };
    const io = new IntersectionObserver(([e]) => { inView = e.isIntersecting; sync(); });
    const mo = new MutationObserver(() => send({ type: 'theme', light: isLight() }));

    io.observe(canvas);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('resize', onResize);
    window.addEventListener('pointermove', onPtr, { passive: true });
    window.addEventListener('pointerdown', onPtr, { passive: true });
    window.addEventListener('pointerup', onPtrEnd);
    window.addEventListener('pointercancel', onPtrEnd);
    document.documentElement.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
    document.addEventListener('visibilitychange', onVis);
    mq.addEventListener('change', onMotion);
    return () => {
      disposed = true;
      stop();
      worker?.terminate();
      clearTimeout(rt);
      io.disconnect(); mo.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPtr);
      window.removeEventListener('pointerdown', onPtr);
      window.removeEventListener('pointerup', onPtrEnd);
      window.removeEventListener('pointercancel', onPtrEnd);
      document.documentElement.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('blur', onLeave);
      document.removeEventListener('visibilitychange', onVis);
      mq.removeEventListener('change', onMotion);
    };
  }, [key]);

  return (
    <canvas
      key={key}
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 0,
        contain: 'strict', willChange: 'transform',
      }}
    />
  );
}
