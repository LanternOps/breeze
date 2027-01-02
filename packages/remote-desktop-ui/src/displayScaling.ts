// Display scaling (#8241): Fit (scale the remote screen into the window, the
// only mode before W05) or Actual (100%: one remote pixel per CSS pixel, with
// scrollbars when the remote screen is larger than the window).
//
// Named "view scaling" to stay clear of the WebSocket stream's `scale`, which
// is the agent-side capture scale factor and a different thing entirely.
//
// Fit sizes the element to fill the whole window (w-full h-full) and lets
// object-contain letterbox the picture, so a small remote screen is enlarged.
// That means the element rect is the box, not the picture. Pointer mapping
// therefore accounts for the letterbox: scaleVideoCoords (video) and
// scaleCanvasCoords (canvas) both map from getBoundingClientRect(), which also
// reflects the scroll offset at 100%. noVNC maps its own pointer in either mode.

export type ViewScaling = 'fit' | 'actual';

export function isViewScaling(value: unknown): value is ViewScaling {
  return value === 'fit' || value === 'actual';
}

/** Classes for the <video>/<canvas> that shows the remote screen. */
export function mediaClassName(mode: ViewScaling): string {
  return mode === 'actual'
    ? 'shrink-0 m-auto max-w-none max-h-none'
    : 'w-full h-full object-contain';
}

/** Classes for the box that holds the media and scrolls it at 100%. */
export function scrollerClassName(mode: ViewScaling): string {
  return mode === 'actual'
    ? 'overflow-auto flex'
    : 'overflow-hidden flex items-center justify-center';
}

/**
 * Map a client point to remote screen coordinates for a <canvas> drawn with
 * object-fit: contain inside `rect`. `canvasW/H` are the canvas bitmap size
 * (the stream-scaled frame); `streamScale` is the agent capture scale factor.
 * Points in the letterbox clamp to the nearest edge of the picture.
 */
export function scaleCanvasCoords(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  canvasW: number,
  canvasH: number,
  streamScale: number,
): { x: number; y: number } {
  if (!canvasW || !canvasH || !rect.width || !rect.height) return { x: 0, y: 0 };
  const aspect = canvasW / canvasH;
  const wide = rect.width / rect.height > aspect;
  const dispW = wide ? rect.height * aspect : rect.width;
  const dispH = wide ? rect.height : rect.width / aspect;
  const offX = (rect.width - dispW) / 2;
  const offY = (rect.height - dispH) / 2;
  const maxX = Math.max(0, Math.round(canvasW / streamScale) - 1);
  const maxY = Math.max(0, Math.round(canvasH / streamScale) - 1);
  const x = Math.round(((clientX - rect.left - offX) * canvasW) / dispW / streamScale);
  const y = Math.round(((clientY - rect.top - offY) * canvasH) / dispH / streamScale);
  return { x: Math.max(0, Math.min(maxX, x)), y: Math.max(0, Math.min(maxY, y)) };
}
