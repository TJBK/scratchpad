import { test } from "node:test";
import assert from "node:assert/strict";

let textarea;
globalThis.game = { user: { id: "me", isGM: true }, scenes: new Map(), settings: { get: () => undefined }, i18n: { localize: key => key } };
globalThis.CONFIG = { defaultFontFamily: "Signika" };
globalThis.CONST = { DRAWING_FILL_TYPES: { NONE: 0 } };
globalThis.foundry = { data: { ShapeData: { TYPES: { RECTANGLE: "r" } } } };
globalThis.document = {
  createElement: tag => (tag === "canvas"
    ? { getContext: () => ({ measureText: line => ({ width: line.length * 16 }) }) }
    : (textarea = { style: {}, setAttribute() {}, addEventListener() {}, remove() {}, focus() {} })),
  body: { append() {} }
};

const { default: text } = await import("../src/tools/text.js");

// Opens the drawing's text, types `value`, commits, and returns what was sent to the server.
async function edit(style, value) {
  const source = { text: "Throne Room", textColor: "#ffffff", fontSize: 32, fontFamily: "Signika", shape: { type: "e", width: 800, height: 600 } };
  const sent = {};
  const doc = {
    ...source, ...style, _source: source, id: "doc", x: 0, y: 0, isOwner: true, flags: {}, getFlag: () => undefined,
    toObject: () => structuredClone(source),
    update: async change => { sent.update = change; },
    delete: async () => { sent.deleted = true; }
  };
  const drawings = Object.assign(new Map([["doc", doc]]), { filter: f => [doc].filter(f) });
  doc.parent = { id: "s", drawings, getFlag: () => undefined };
  globalThis.canvas = { ready: true, scene: doc.parent, stage: { scale: { x: 1 } }, clientCoordinatesFromCanvas: p => p };
  text.down([50, 50]);
  text.up();
  textarea.value = value;
  text.down([50, 50]);
  await text.up();
  return sent;
}

for (const [name, style] of [["outlined", { strokeWidth: 8, strokeAlpha: 1 }], ["filled", { fillType: 1, fillAlpha: 0.5 }]]) {
  test(`editing or clearing the label of an ${name} shape keeps the shape`, async () => {
    const edited = await edit(style, "Throne room");
    assert.equal(edited.update.text, "Throne room");
    assert.equal("shape" in edited.update, false);

    const cleared = await edit(style, "");
    assert.equal(cleared.deleted, undefined);
    assert.equal(cleared.update.text, "");
  });
}

test("plain text is still resized to fit, and deleted when cleared", async () => {
  const plain = { strokeWidth: 0, strokeAlpha: 1, fillType: 0 };
  assert.equal((await edit(plain, "Throne room")).update.shape.type, "r");
  assert.equal((await edit(plain, "")).deleted, true);
});

for (const [name, create] of [["refused", async () => []], ["rejected", async () => { throw new Error("offline"); }]]) {
  test(`new text comes back in the editor when saving is ${name}`, async () => {
    const error = console.error;
    console.error = () => {};
    const drawings = Object.assign(new Map(), { filter: () => [] });
    globalThis.canvas = { ready: true, scene: { id: "s", drawings, createEmbeddedDocuments: create }, stage: { scale: { x: 1 } }, clientCoordinatesFromCanvas: p => p };
    game.settings.get = (_m, key) => ({ textSize: 32, color: "#112233" })[key];
    text.down([50, 50]);
    text.up();
    const first = textarea;
    first.value = "A long note";
    text.down([5, 5]);
    await text.up().catch(() => {});
    assert.notEqual(textarea, first);
    assert.equal(textarea.value, "A long note");

    canvas.scene.createEmbeddedDocuments = async (_type, [data]) => { canvas.saved = data; return [{ id: "ok" }]; };
    text.down([5, 5]);
    await text.up();
    assert.deepEqual([canvas.saved.text, canvas.saved.x], ["A long note", 50]);
    console.error = error;
  });
}
