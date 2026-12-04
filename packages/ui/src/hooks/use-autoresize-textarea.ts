import { useLayoutEffect, useRef, useCallback } from "react";

interface UseAutoResizeTextareaOptions {
  minHeight?: number; // optional min height in px
  maxHeight?: number; // optional max height in px
  /** The controlled value. A value set from code (cleared after a send)
   *  fires no `input` event, so the box re-measures when this changes. */
  value?: unknown;
}

function applyAutoResize(
  textarea: HTMLTextAreaElement,
  minHeight: number | undefined,
  maxHeight: number | undefined,
): void {
  // `Textarea` carries `field-sizing: content`, so the `auto` collapse below
  // sizes the box to the WHOLE value: for the length of one layout the box
  // has no overflow at all, and the browser clamps `scrollTop` to 0. Without
  // restoring the offset, every keystroke past `maxHeight` jumps to the top.
  const scrollTop = textarea.scrollTop;

  // A running animation overrides the inline `auto` below, so the box
  // would be measured at its animated height, not its content's, and a clamp
  // of that stale reading sticks. Cancelling it ends the animation; its
  // owner has already captured the height it started from.
  for (const animation of textarea.getAnimations()) {
    // A CSS transition (focus ring, border) is not a resize.
    if (!("transitionProperty" in animation)) animation.cancel();
  }

  textarea.style.height = "auto";

  let scrollHeight = textarea.scrollHeight;

  if (minHeight !== undefined) {
    scrollHeight = Math.max(scrollHeight, minHeight);
  }

  if (maxHeight !== undefined) {
    scrollHeight = Math.min(scrollHeight, maxHeight);
  }

  textarea.style.height = `${scrollHeight}px`;
  textarea.scrollTop = scrollTop;
}

export function useAutoResizeTextarea({
  minHeight,
  maxHeight,
  value,
}: UseAutoResizeTextareaOptions = {}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const frameId = useRef<number | null>(null);

  const resize = useCallback(() => {
    const ta = textareaRef.current;

    if (!ta) return;
    applyAutoResize(ta, minHeight, maxHeight);
  }, [minHeight, maxHeight]);

  const scheduleResize = useCallback(() => {
    if (frameId.current !== null) {
      cancelAnimationFrame(frameId.current);
    }

    frameId.current = window.requestAnimationFrame(() => {
      resize();
      frameId.current = null;
    });
  }, [resize]);

  useLayoutEffect(() => {
    const ta = textareaRef.current;

    if (!ta) return;

    resize();

    window.addEventListener("resize", scheduleResize);
    ta.addEventListener("input", scheduleResize);

    return () => {
      window.removeEventListener("resize", scheduleResize);
      ta.removeEventListener("input", scheduleResize);

      if (frameId.current !== null) {
        cancelAnimationFrame(frameId.current);
      }
    };
  }, [resize, scheduleResize]);

  useLayoutEffect(() => {
    resize();
  }, [value, resize]);

  return textareaRef;
}
