import { test } from "node:test";
import assert from "node:assert/strict";
import { registerLayerHooks, saveLayers, sortWithinLayer, SORT_BAND } from "../src/layers.js";

function fakeScene(layers, drawings) {
  const scene = {
    flags: { layers },
    getFlag: (_m, key) => scene.flags[key],
    update: async changes => { scene.flags.layers = changes["flags.scratchpad.layers"]; },
    updates: null,
    updateEmbeddedDocuments: async (_type, updates) => {
      scene.updates = updates;
      for (const u of updates) drawings.get(u._id).layer = u["flags.scratchpad.layer"];
    },
    drawings
  };
  drawings.get = id => drawings.find(d => d.id === id);
  for (const d of drawings) d.parent = scene;
  return scene;
}
const drawing = (id, sort, layer) => ({ id, sort, layer, getFlag() { return this.layer; } });

test("reordering layers keeps unflagged drawings in the layer they were in", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B" };
  const legacy = drawing("legacy", 5); // no layer flag: belongs to the bottom layer, A
  const onB = drawing("onB", SORT_BAND + 3, "b");
  globalThis.canvas = { scene: fakeScene([a, b], [legacy, onB]) };

  await saveLayers([b, a], { resort: true });

  const byId = Object.fromEntries(canvas.scene.updates.map(u => [u._id, u]));
  assert.equal(byId.legacy["flags.scratchpad.layer"], "a");
  assert.equal(Math.floor(byId.legacy.sort / SORT_BAND), 1);
  assert.equal(byId.onB["flags.scratchpad.layer"], "b");
  assert.equal(Math.floor(byId.onB.sort / SORT_BAND), 0);
});

test("deleting a layer moves its drawings, including unflagged ones, to the target", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B" };
  const legacy = drawing("legacy", 5);
  globalThis.canvas = { scene: fakeScene([a, b], [legacy]) };

  await saveLayers([b], { resort: true, moves: { a: "b" } });

  assert.equal(canvas.scene.updates[0]["flags.scratchpad.layer"], "b");
});

test("a drawing moved to another layer while the layer list saves keeps that move", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B" };
  let flag = "a";
  const moving = { id: "moving", sort: 5, getFlag: () => flag };
  const scene = fakeScene([a, b], [moving]);
  const save = scene.update;
  scene.update = async changes => { flag = "b"; return save(changes); }; // concurrent moveToLayer
  globalThis.canvas = { scene };

  await saveLayers([b, a], { resort: true });

  const update = scene.updates?.find(u => u._id === "moving");
  assert.equal(update ? update["flags.scratchpad.layer"] : flag, "b");
  if (update) assert.equal(Math.floor(update.sort / SORT_BAND), 0);
});

test("a deleted layer's drawings are moved before its definition is removed", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B", gmOnly: true }, c = { id: "c", name: "C", gmOnly: true };
  const flags = { onC: "c" };
  const onC = { id: "onC", sort: 2 * SORT_BAND + 1, getFlag: () => flags.onC };
  const scene = fakeScene([a, b, c], [onC]);
  // Applies updates, unlike fakeScene's, so the order of requests is observable.
  scene.updateEmbeddedDocuments = async (_type, updates) => {
    for (const u of updates) if (u["flags.scratchpad.layer"]) flags[u._id] = u["flags.scratchpad.layer"];
  };
  const save = scene.update;
  scene.update = async changes => {
    // While the list without C is saved, nothing may still name C (it would fall back to public A).
    assert.equal(flags.onC, "b");
    return save(changes);
  };
  globalThis.canvas = { scene };

  await saveLayers([a, b], { resort: true, moves: { c: "b" } });
  assert.equal(flags.onC, "b");
});

test("undo restores a drawing without a layer flag to the bottom layer, new ones go on the active layer", () => {
  const hooks = {};
  globalThis.Hooks = { on: (name, fn) => { hooks[name] = fn; } };
  globalThis.game = { user: { id: "me", isGM: true }, settings: { get: () => ({ s: "b" }) } };
  registerLayerHooks();
  const scene = Object.assign(fakeScene([{ id: "a", name: "A" }, { id: "b", name: "B" }], []), { id: "s" });
  const layerFor = (data, options) => {
    let layer;
    hooks.preCreateDrawing({ parent: scene, updateSource: c => { layer = c["flags.scratchpad.layer"]; } }, data, options, "me");
    return layer;
  };

  assert.equal(layerFor({}, {}), "b");
  assert.equal(layerFor({}, { keepId: true }), "b"); // core's paste
  assert.equal(layerFor({}, { keepId: true, scratchpadRestore: true }), "a");
  assert.equal(layerFor({}, { keepId: true, isUndo: true }), "a"); // core's own undo
  assert.equal(layerFor({ flags: { scratchpad: { layer: "b" } } }, { scratchpadRestore: true }), "b");
});

test("reordering layers keeps each layer's own order, including drawings sent to the back", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B" };
  const drawings = [drawing("front", 2, "a"), drawing("back", -1, "a"), drawing("middle", 1, "a"), drawing("onB", SORT_BAND + 1, "b")];
  globalThis.canvas = { scene: fakeScene([a, b], drawings) };

  await saveLayers([b, a], { resort: true });

  const order = canvas.scene.updates.filter(u => u["flags.scratchpad.layer"] === "a").sort((x, y) => x.sort - y.sort);
  assert.deepEqual(order.map(u => u._id), ["back", "middle", "front"]);
  assert.ok(order.every(u => Math.floor(u.sort / SORT_BAND) === 1));
});

test("front and back stay within the drawing's layer", () => {
  const layers = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
  const [a1, a2, b1, b2] = [drawing("a1", 1, "a"), drawing("a2", 2, "a"), drawing("b1", SORT_BAND, "b"), drawing("b2", SORT_BAND + 1, "b")];
  const scene = fakeScene(layers, [a1, a2, b1, b2]);

  assert.deepEqual(sortWithinLayer(scene, [a1], true), [{ _id: "a1", sort: 3 }]);
  assert.deepEqual(sortWithinLayer(scene, [a2], false), [{ _id: "a2", sort: 0 }]);
  assert.deepEqual(sortWithinLayer(scene, [a2], true), []); // already in front

  // No room under b1: the layer is renumbered inside its own band.
  const back = sortWithinLayer(scene, [b2], false);
  assert.deepEqual(back.map(u => u._id), ["b2", "b1"]);
  assert.ok(back[0].sort < back[1].sort && back.every(u => Math.floor(u.sort / SORT_BAND) === 1));
});

test("a layer is kept when a hook refuses to move its drawings", async () => {
  const a = { id: "a", name: "A" }, b = { id: "b", name: "B", gmOnly: true };
  // One on B, and one with no layer flag, which counts as on A.
  const scene = fakeScene([a, b], [drawing("unfiled", 1), drawing("onB", SORT_BAND + 1, "b")]);
  scene.updateEmbeddedDocuments = async () => {};
  globalThis.canvas = { scene };

  await assert.rejects(saveLayers([a], { resort: true, moves: { b: "a" } }), /not deleted/);
  await assert.rejects(saveLayers([b], { resort: true, moves: { a: "b" } }), /not deleted/);
  assert.deepEqual(scene.flags.layers, [a, b]);
});

test("new drawings go on the viewed v14 level; restored, copied and v13 ones are left alone", () => {
  const hooks = {};
  globalThis.Hooks = { on: (name, fn) => { hooks[name] = fn; } };
  globalThis.game = { user: { id: "me", isGM: true }, settings: { get: () => ({}) } };
  registerLayerHooks();
  const scene = Object.assign(fakeScene([{ id: "a", name: "A" }], []), { id: "s", levels: { size: 2 } });
  globalThis.canvas = { scene, level: { id: "upstairs" } };
  const levelsFor = (data, options = {}) => {
    const source = {};
    hooks.preCreateDrawing({ parent: scene, updateSource: c => Object.assign(source, c) }, data, options, "me");
    return source.levels;
  };
  assert.deepEqual(levelsFor({}), ["upstairs"]);
  assert.equal(levelsFor({ levels: ["ground"] }), undefined);
  assert.equal(levelsFor({ flags: { scratchpad: { layer: "a" } } }), undefined); // eraser pieces, undo, paste
  assert.equal(levelsFor({}, { scratchpadRestore: true }), undefined);
  scene.levels = { size: 1 };
  assert.equal(levelsFor({}), undefined);
  scene.levels = undefined; // v13
  assert.equal(levelsFor({}), undefined);
});
