import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { dragPaneWidth, keyboardPaneWidth } from '../pane-resize';
import type { PaneResizeEdge, PaneWidthBounds } from '../pane-resize';

interface PaneResizerProps {
  width: number;
  bounds: PaneWidthBounds;
  rtl: boolean;
  edge: PaneResizeEdge;
  cssVariable: '--sidebar-w' | '--now-w';
  placement: 'sidebar' | 'now-playing';
  label: string;
  controlsId: string;
  valueText: (width: number) => string;
  onCommit: (width: number) => void;
}

export function PaneResizer({
  width,
  bounds,
  rtl,
  edge,
  cssVariable,
  placement,
  label,
  controlsId,
  valueText,
  onCommit
}: PaneResizerProps) {
  const currentWidthRef = useRef(width);
  const valueTextRef = useRef(valueText);
  const rtlRef = useRef(rtl);
  const edgeRef = useRef(edge);
  const cleanupRef = useRef<(() => void) | null>(null);
  currentWidthRef.current = width;
  valueTextRef.current = valueText;
  rtlRef.current = rtl;
  edgeRef.current = edge;

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    []
  );

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const handle = event.currentTarget;
    const app = handle.closest('.app');
    if (!(app instanceof HTMLElement)) return;
    event.preventDefault();
    cleanupRef.current?.();

    const startX = event.clientX;
    const startWidth = currentWidthRef.current;
    const activeBounds = bounds;
    const pointerId = event.pointerId;
    let latest = startWidth;
    let frame = 0;
    let finished = false;

    const applyWidth = (next: number) => {
      app.style.setProperty(cssVariable, `${next}px`);
      handle.setAttribute('aria-valuenow', String(next));
      handle.setAttribute('aria-valuetext', valueTextRef.current(next));
    };

    const finish = (commit: boolean, eventPointerId?: number) => {
      if (finished) return;
      if (eventPointerId !== undefined && eventPointerId !== pointerId) return;
      finished = true;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      const finalWidth = commit ? latest : startWidth;
      applyWidth(finalWidth);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onWindowBlur);
      handle.removeEventListener('lostpointercapture', onLostCapture);
      app.classList.remove('is-resizing-pane');
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {
        // Pointer capture may already be released by the browser.
      }
      cleanupRef.current = null;
      currentWidthRef.current = finalWidth;
      if (commit && finalWidth !== startWidth) onCommit(finalWidth);
    };

    const updateFromClientX = (clientX: number) => {
      latest = dragPaneWidth(
        startWidth,
        clientX - startX,
        rtlRef.current,
        edgeRef.current,
        activeBounds
      );
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      updateFromClientX(moveEvent.clientX);
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!finished) applyWidth(latest);
        });
      }
    };
    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      // Use the pointerup position as the final value so fast/coalesced drags
      // cannot lose the last movement before committing.
      updateFromClientX(upEvent.clientX);
      finish(true, upEvent.pointerId);
    };
    const onPointerCancel = (cancelEvent: PointerEvent) => finish(false, cancelEvent.pointerId);
    const onWindowBlur = () => finish(true);
    const onLostCapture = () => {
      if (!finished) finish(true);
    };

    cleanupRef.current = () => finish(false);
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // Window-level pointer listeners still keep the drag functional.
    }
    handle.addEventListener('lostpointercapture', onLostCapture);
    app.classList.add('is-resizing-pane');
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onWindowBlur);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = keyboardPaneWidth(
      currentWidthRef.current,
      event.key,
      rtl,
      edge,
      bounds
    );
    if (next === null) return;
    event.preventDefault();
    if (next === currentWidthRef.current) return;
    currentWidthRef.current = next;
    onCommit(next);
  };

  return (
    <div
      className={`pane-resizer pane-resizer--${placement}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controlsId}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={Math.round(width)}
      aria-valuetext={valueText(width)}
      tabIndex={0}
      title={label}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
    />
  );
}
