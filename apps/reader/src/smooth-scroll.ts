// Smooth scrolling for the reader. A terminal delivers scrolling as discrete
// wheel ticks and key presses; applying each as an instant jump makes motion
// look like a slideshow. Instead every input moves a target and the scroller
// glides toward it, one step per animation frame, so the screencast sees a
// continuous series of small moves.
//
// Scrolling happens on the main thread (setting `scrollTop` inside rAF), so
// CodeMirror's scroll listener renders newly exposed lines in the same frame
// rather than the compositor showing unrendered space first.

import type { ScrollAction } from "./protocol";

/** Time constant of the exponential glide: ~95% of the way in 3τ. */
const TAU_MS = 45;
const LINE_PX = 40;

export function createSmoothScroller(scroller: HTMLElement) {
  let target = scroller.scrollTop;
  let current = scroller.scrollTop;
  let frame = 0;
  let last = 0;

  const max = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const clamp = (y: number) => Math.min(max(), Math.max(0, y));

  function step(now: number) {
    const dt = last ? now - last : 16;
    last = now;
    current += (target - current) * (1 - Math.exp(-dt / TAU_MS));
    if (Math.abs(target - current) < 0.5) current = target;
    scroller.scrollTop = current;
    if (current !== target) {
      frame = requestAnimationFrame(step);
    } else {
      frame = 0;
    }
  }

  function moveTo(y: number) {
    // Anything else may have scrolled since the last glide (search, anchor
    // links, a document load); start from where the page actually is.
    if (!frame) {
      current = scroller.scrollTop;
      target = current;
      last = 0;
    }
    target = clamp(y);
    if (!frame && target !== current) frame = requestAnimationFrame(step);
  }

  return {
    scroll(action: ScrollAction) {
      const base = frame ? target : scroller.scrollTop;
      switch (action.kind) {
        case "pixels":
          moveTo(base + action.delta);
          break;
        case "lines":
          moveTo(base + action.delta * LINE_PX);
          break;
        case "pages":
          // Keep a little of the previous page in view, like browsers do.
          moveTo(base + action.delta * Math.max(LINE_PX, scroller.clientHeight - 2 * LINE_PX));
          break;
        case "edge":
          moveTo(action.edge === "top" ? 0 : max());
          break;
      }
    },
    /** Stop any glide where it is (before a programmatic jump). */
    stop() {
      cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}
