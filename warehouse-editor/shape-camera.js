/**
 * A view of the draft drawing in cell coordinates. Reattaching a replacement
 * SVG keeps the current view when the dialog redraws cells or measurements.
 */
export function createShapeCamera({ onChange = () => {}, canNavigate = () => true } = {}) {
  let svg, bounds, focusBounds, listeners, observer, center, drag;
  let displaySize = 42, scale = 42, framing = 'initial';
  let panMode = false, spaceDown = false, suppressClick = false;

  function fitScale(width, height, target = bounds) {
    const margin = Math.min(32, width * .1, height * .1);
    return Math.min((width - 2 * margin) / target.width, (height - 2 * margin) / target.height);
  }

  function limits(width, height) {
    return { min: Math.min(displaySize * .1, fitScale(width, height)), max: displaySize * 16 };
  }

  function draw() {
    if (!svg) return;
    const { width, height } = svg.getBoundingClientRect();
    if (!width || !height) return;
    const { min, max } = limits(width, height);
    if (framing) {
      const target = framing === 'initial' && focusBounds ? focusBounds : bounds;
      center = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
      scale = Math.min(fitScale(width, height, target), framing === 'initial' ? displaySize : max);
    }
    scale = Math.max(min, Math.min(max, scale));
    const w = width / scale, h = height / scale;
    svg.setAttribute('viewBox', `${center.x - w / 2} ${center.y - h / 2} ${w} ${h}`);
    onChange({ percent: Math.round(100 * scale / displaySize), canZoomIn: scale < max, canZoomOut: scale > min });
  }

  function fit() {
    framing = 'fit';
    draw();
  }

  function zoomBy(factor, pointer) {
    if (!svg || !center || !canNavigate() || drag) return;
    const { left, top, width, height } = svg.getBoundingClientRect();
    const { min, max } = limits(width, height);
    const next = Math.min(max, Math.max(min, scale * factor));
    if (next === scale) return;
    if (pointer) {
      // The world point under the pointer stays at the same screen pixel.
      center.x += (pointer.clientX - left - width / 2) * (1 / scale - 1 / next);
      center.y += (pointer.clientY - top - height / 2) * (1 / scale - 1 / next);
    }
    scale = next;
    framing = null;
    draw();
  }

  function updateCursor() {
    svg?.toggleAttribute('data-pan-ready', panMode || spaceDown);
    svg?.toggleAttribute('data-panning', Boolean(drag));
  }

  function intercept(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onWheel(event) {
    intercept(event);
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? svg.clientHeight : 1;
    const delta = Math.max(-300, Math.min(300, event.deltaY * units));
    zoomBy(Math.exp(-delta * .002), event);
  }

  function onPointerDown(event) {
    if (drag) { intercept(event); return; }
    suppressClick = false;
    if (event.button !== 1 && !(event.button === 0 && (panMode || spaceDown))) return;
    intercept(event);
    if (!center || !canNavigate()) return;
    suppressClick = true;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, center: { ...center } };
    svg.setPointerCapture(event.pointerId);
    updateCursor();
  }

  function onPointerMove(event) {
    if (event.pointerId !== drag?.id) return;
    intercept(event);
    framing = null;
    center.x = drag.center.x - (event.clientX - drag.x) / scale;
    center.y = drag.center.y - (event.clientY - drag.y) / scale;
    draw();
  }

  function endDrag(event) {
    if (event.pointerId !== drag?.id) return;
    intercept(event);
    drag = null;
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
    updateCursor();
  }

  function onClick(event) {
    // The browser sends a click after pointerup, sometimes after Space is released.
    if (event.detail && (suppressClick || panMode || spaceDown)) intercept(event);
    suppressClick = false;
  }

  function detach() {
    observer?.disconnect();
    listeners?.abort();
    if (drag && svg?.hasPointerCapture(drag.id)) svg.releasePointerCapture(drag.id);
    svg = null;
    drag = null;
    suppressClick = false;
  }

  function attach(nextSvg, options) {
    bounds = options.bounds;
    const nextSize = options.displaySize ?? displaySize;
    if (nextSize !== displaySize) {
      if (center) {
        scale *= nextSize / displaySize;
        framing = null;
      }
      displaySize = nextSize;
    }
    if (nextSvg !== svg) {
      detach();
      svg = nextSvg;
      listeners = new AbortController();
      const capture = { capture: true, signal: listeners.signal };
      svg.addEventListener('wheel', onWheel, { ...capture, passive: false });
      svg.addEventListener('pointerdown', onPointerDown, capture);
      svg.addEventListener('pointermove', onPointerMove, capture);
      svg.addEventListener('pointerup', endDrag, capture);
      svg.addEventListener('pointercancel', endDrag, capture);
      svg.addEventListener('lostpointercapture', endDrag, capture);
      svg.addEventListener('click', onClick, capture);
      svg.addEventListener('auxclick', onClick, capture);
      observer = new ResizeObserver(draw);
      observer.observe(svg);
    }
    updateCursor();
    draw();
  }

  return {
    attach, fit, zoomBy, destroy: detach,
    focusOn(footprint) {
      focusBounds = footprint;
      framing = 'initial';
      draw();
    },
    setPanMode(enabled) { panMode = enabled; updateCursor(); },
    setSpaceDown(pressed) { spaceDown = pressed; updateCursor(); }
  };
}
