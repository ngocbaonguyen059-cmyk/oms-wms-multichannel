import test from 'node:test';
import assert from 'node:assert/strict';
import { createShapeCamera } from '../shape-camera.js';

globalThis.ResizeObserver = class {
  constructor(callback) { this.callback = callback; }
  observe(svg) { svg.resized = this.callback; }
  disconnect() {}
};

class Drawing extends EventTarget {
  constructor(width, height) {
    super();
    this.box = { left: 45, top: 30, width, height };
  }
  getBoundingClientRect() { return this.box; }
  setAttribute(name, value) { if (name === 'viewBox') this.view = value.split(' ').map(Number); }
  toggleAttribute() {}
  setPointerCapture(id) { this.capture = id; }
  hasPointerCapture(id) { return this.capture === id; }
  releasePointerCapture() { this.capture = null; }
  send(type, fields) {
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    this.dispatchEvent(event);
    return event;
  }
  cellAt(clientX, clientY) {
    const [x, y, w, h] = this.view;
    return [x + (clientX - this.box.left) / this.box.width * w,
            y + (clientY - this.box.top) / this.box.height * h];
  }
}

const options = { bounds: { x: 3, y: 5, width: 12, height: 8 }, displaySize: 42 };
const closeTo = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} was not close to ${b}`);

test('resizing centers the floor at editing scale and Fit grid still shows the entire workspace', () => {
  const camera = createShapeCamera(), svg = new Drawing(600, 400);
  camera.attach(svg, options);
  camera.zoomBy(2, {clientX:80,clientY:90});
  camera.attach(svg, {bounds:{x:0,y:0,width:100,height:99},displaySize:42});
  camera.focusOn({x:44,y:45,width:12,height:8});
  assert.deepEqual(svg.cellAt(345,230), [50,49]);
  closeTo(svg.box.width / svg.view[2], 42);
  camera.fit();
  assert.ok(svg.view[2] >= 100 && svg.view[3] >= 99);
  camera.destroy();
});

test('zoom preserves the cell under the pointer across SVG replacement and display-size changes', () => {
  const camera = createShapeCamera(), svg = new Drawing(0, 0);
  camera.attach(svg, options);
  assert.equal(svg.view, undefined); // Dialog has not opened yet.
  Object.assign(svg.box, { width: 600, height: 400 });
  svg.resized();
  const pointer = { clientX: 145, clientY: 305 };
  const before = svg.cellAt(pointer.clientX, pointer.clientY), originalWidth = svg.view[2];
  const wheel = svg.send('wheel', { ...pointer, deltaY: -80, deltaMode: 0 });
  assert.ok(wheel.defaultPrevented);
  assert.ok(svg.view[2] < originalWidth);
  svg.cellAt(pointer.clientX, pointer.clientY).forEach((value, i) => closeTo(value, before[i]));

  const replacement = new Drawing(600, 400);
  camera.attach(replacement, options);
  assert.deepEqual(replacement.view, svg.view);
  camera.attach(replacement, { ...options, displaySize: 63 });
  closeTo(replacement.view[2], svg.view[2] * 42 / 63);
  assert.deepEqual(replacement.cellAt(345, 230), svg.cellAt(345, 230));
  camera.fit();
  assert.deepEqual(replacement.cellAt(345, 230), [9, 9]);
  assert.ok(replacement.view[2] > 12 && replacement.view[3] > 8);
  camera.destroy();
});

test('a temporary pan consumes the pointer stream and trailing click, and the next paint click works', () => {
  const camera = createShapeCamera(), svg = new Drawing(600, 400);
  camera.attach(svg, options);
  const start = { clientX: 221, clientY: 134, pointerId: 6, button: 0 };
  const before = svg.cellAt(start.clientX, start.clientY);
  camera.setSpaceDown(true);
  assert.ok(svg.send('pointerdown', start).defaultPrevented);
  assert.equal(svg.capture, 6);
  const end = { ...start, clientX: 350, clientY: 258 };
  assert.ok(svg.send('pointermove', end).defaultPrevented);
  svg.cellAt(end.clientX, end.clientY).forEach((value, i) => closeTo(value, before[i]));
  camera.setSpaceDown(false);
  assert.ok(svg.send('pointerup', end).defaultPrevented);
  assert.ok(svg.send('click', { detail: 1 }).defaultPrevented);
  assert.equal(svg.send('pointerdown', start).defaultPrevented, false);
  assert.equal(svg.send('click', { detail: 1 }).defaultPrevented, false);
  camera.destroy();
});
