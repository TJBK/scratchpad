import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { File } from "node:buffer";
import { noteEdit, pushUndo, trackSave, undo, redo } from "../src/core.js";
import { bakeScene } from "../src/bake.js";

const scenes = new Map();
globalThis.game = { user: { id: "me" }, scenes, world: { id: "world" }, i18n: { localize: key => key } };
globalThis.ui = { notifications: { warn: message => assert.fail(message) } };
globalThis.foundry = { utils: {
  objectsEqual: isDeepStrictEqual, Color: { from: () => 0 }, deepClone: structuredClone,
  getProperty: (object, path) => path.split(".").reduce((value, key) => value?.[key], object)
} };
globalThis.File ??= File;

const flushHistory = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function makeScene(id) {
  const collection = () => Object.assign(new Map(), {
    filter(predicate) { return [...this.values()].filter(predicate); }
  });
  const scene = {
    id, drawings: collection(), tiles: collection(), background: { src: "original.webp" },
    getFlag: () => undefined,
    getEmbeddedCollection(type) { return type === "Drawing" ? this.drawings : this.tiles; },
    async update(change) {
      if ("background.src" in change) this.background.src = change["background.src"];
    },
    // Like Foundry, resolves to the deleted documents as they were when deleted.
    async deleteEmbeddedDocuments(type, ids) {
      const docs = this.getEmbeddedCollection(type);
      const removed = ids.map(id => docs.get(id)).filter(Boolean);
      for (const id of ids) docs.delete(id);
      return removed;
    },
    async createEmbeddedDocuments(type, data) {
      return data.map(source => addDoc(this, type, source));
    },
    async updateEmbeddedDocuments(type, changes) {
      for (const { _id, ...change } of changes) Object.assign(this.getEmbeddedCollection(type).get(_id).source, change);
    }
  };
  scenes.set(id, scene);
  globalThis.canvas = { scene: { id } };
  return scene;
}

function addDoc(scene, type, source) {
  const doc = {
    ...source, id: source._id, parent: scene, source: structuredClone(source),
    getFlag: () => undefined,
    get _source() { return this.source; },
    toObject() { return structuredClone(this.source); }
  };
  scene.getEmbeddedCollection(type).set(doc.id, doc);
  return doc;
}

function delayDelete(scene) {
  const started = deferred();
  const release = deferred();
  const remove = scene.deleteEmbeddedDocuments.bind(scene);
  scene.deleteEmbeddedDocuments = async (...args) => {
    started.resolve();
    await release.promise;
    return remove(...args);
  };
  return { started: started.promise, release: release.resolve };
}

test("a new action prevents an in-flight undo from resurrecting redo", async () => {
  const scene = makeScene("running");
  addDoc(scene, "Drawing", { _id: "old" });
  const pending = delayDelete(scene);
  pushUndo({ scene: scene.id, created: ["old"] });
  assert.equal(undo(), true);
  await pending.started;
  addDoc(scene, "Drawing", { _id: "new" });
  pushUndo({ scene: scene.id, created: ["new"] });
  pending.release();
  await flushHistory();
  assert.equal(scene.drawings.has("old"), false);
  assert.equal(redo(), false);
  assert.equal(undo(), true);
  await flushHistory();
  assert.equal(scene.drawings.has("new"), false);
});

test("generation is captured when undo is queued and invalidation stays scene-local", async () => {
  const blocker = makeScene("blocker");
  addDoc(blocker, "Drawing", { _id: "blocking" });
  const pending = delayDelete(blocker);
  pushUndo({ scene: blocker.id, created: ["blocking"] });
  assert.equal(undo(), true);
  await pending.started;

  const scene = makeScene("queued");
  addDoc(scene, "Drawing", { _id: "old" });
  pushUndo({ scene: scene.id, created: ["old"] });
  assert.equal(undo(), true);
  pushUndo({ scene: scene.id, created: ["new"] });
  pending.release();
  await flushHistory();
  assert.equal(scene.drawings.has("old"), false);
  assert.equal(redo(), false);

  canvas.scene = blocker;
  assert.equal(redo(), true);
  await flushHistory();
  assert.equal(blocker.drawings.has("blocking"), true);
});

test("a new action does not discard a pending redo's reverse undo", async () => {
  const scene = makeScene("redo");
  addDoc(scene, "Drawing", { _id: "restored" });
  pushUndo({ scene: scene.id, deleted: [{ _id: "removed" }] });
  assert.equal(undo(), true);
  await flushHistory();
  const pending = delayDelete(scene);
  assert.equal(redo(), true);
  await pending.started;
  pushUndo({ scene: scene.id, created: ["restored"] });
  pending.release();
  await flushHistory();
  assert.equal(scene.drawings.has("removed"), false);
  assert.equal(undo(), true);
  await flushHistory();
  assert.equal(scene.drawings.has("removed"), true);
});

// Only the PIXI surface used by baking is stubbed; document/history code runs unchanged.
function setupBake(id, { upload = () => {}, render = () => {}, level = false } = {}) {
  const scene = makeScene(id);
  class Container {
    constructor() {
      this.children = [];
      this.visible = true;
      this.transform = { localTransform: {}, setFromMatrix() {} };
      this.anchor = { copyFrom() {} };
    }
    addChild(child) { this.children.push(child); return child; }
    destroy() {}
  }
  class Graphics extends Container {
    beginFill() { return this; }
    drawRect() { return this; }
    endFill() { return this; }
  }
  const filters = [];
  class BlurFilter {
    constructor(blur) { this.blur = blur; this.destroyed = false; filters.push(this); }
    destroy() { this.destroyed = true; }
  }
  globalThis.PIXI = {
    Container, Graphics, BlurFilter, Matrix: class {}, Text: class extends Container {},
    Sprite: class extends Container {}, smooth: { SmoothGraphics: class extends Graphics {} },
    Texture: { EMPTY: {} }, RenderTexture: { create: () => ({ destroy() {} }) }
  };
  Object.assign(canvas, {
    scene, stage: { scale: { x: 1 } },
    dimensions: { sceneRect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 } },
    primary: { children: [] },
    app: { renderer: { render, extract: { canvas: () => ({ toBlob: resolve => resolve(new Blob()) }) } } }
  });
  if (level) {
    canvas.level = {
      id: "level", background: { src: "original.webp", tint: 0xffffff }, update: scene.update,
      textures: { anchorX: 0.5, anchorY: 0.5, offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1, rotation: 0 }
    };
    scene.levels = new Map([[canvas.level.id, canvas.level]]);
  }
  foundry.applications = { apps: { FilePicker: { implementation: {
    async createDirectory() {},
    async upload() { await upload(scene); return { path: "baked.webp" }; }
  } } } };
  const add = (type, id) => {
    const doc = addDoc(scene, type, { _id: id, x: 10, y: 10, width: 10, height: 10,
      shape: { width: 10, height: 10 }, rotation: 0 });
    const shape = new PIXI.smooth.SmoothGraphics();
    shape.filters = [new BlurFilter(2), { destroyed: false, destroy() { this.destroyed = true; } }];
    doc.object = type === "Drawing" ? { shape } : { mesh: shape };
    canvas.primary.children.push(shape);
    return doc;
  };
  return { scene, add, filters, bgDoc: canvas.level ?? scene };
}

for (const level of [false, true]) {
  test(`bake keeps undo after partial tile deletion (${level ? "v14 level" : "v13 scene"})`, async () => {
    const { scene, add, bgDoc } = setupBake(`partial-${level}`, { level });
    add("Drawing", "drawing");
    add("Tile", "deleted-tile");
    const kept = add("Tile", "kept-tile");
    const remove = scene.deleteEmbeddedDocuments.bind(scene);
    scene.deleteEmbeddedDocuments = async (type, ids) => {
      if (type === "Tile") {
        scene.tiles.delete(ids[0]);
        throw new Error("tile delete failed");
      }
      return remove(type, ids);
    };
    await assert.rejects(bakeScene({ tiles: true }), /tile delete failed/);
    assert.equal(bgDoc.background.src, "baked.webp");
    assert.equal(scene.drawings.size, 0);
    assert.equal(scene.tiles.has("deleted-tile"), false);
    assert.equal(undo(), true);
    await flushHistory();
    assert.equal(bgDoc.background.src, "original.webp");
    assert.equal(scene.drawings.has("drawing"), true);
    assert.equal(scene.tiles.has("deleted-tile"), true);
    assert.equal(scene.tiles.get("kept-tile"), kept);
  });
}

test("bake preserves edited and already-deleted documents and destroys only copied blur filters", async () => {
  const { scene, add, filters } = setupBake("edits", { upload(scene) {
    for (const type of ["Drawing", "Tile"]) {
      const docs = scene.getEmbeddedCollection(type);
      docs.get(`${type}-edited`).source.x = 50;
      docs.delete(`${type}-gone`);
    }
  } });
  for (const type of ["Drawing", "Tile"]) {
    for (const suffix of ["unchanged", "edited", "gone"]) add(type, `${type}-${suffix}`);
  }
  const originals = [...filters];
  const shared = canvas.primary.children.map(child => child.filters[1]);
  await bakeScene({ tiles: true });
  assert.ok(originals.every(f => !f.destroyed));
  assert.ok(shared.every(f => !f.destroyed));
  assert.equal(filters.length, originals.length * 2);
  assert.ok(filters.slice(originals.length).every(f => f.destroyed));
  for (const type of ["Drawing", "Tile"]) {
    const docs = scene.getEmbeddedCollection(type);
    assert.equal(docs.has(`${type}-unchanged`), false);
    assert.equal(docs.get(`${type}-edited`).source.x, 50);
    assert.equal(docs.has(`${type}-gone`), false);
  }
  assert.equal(undo(), true);
  await flushHistory();
  for (const type of ["Drawing", "Tile"]) {
    const docs = scene.getEmbeddedCollection(type);
    assert.equal(docs.has(`${type}-unchanged`), true);
    assert.equal(docs.get(`${type}-edited`).source.x, 50);
    assert.equal(docs.has(`${type}-gone`), false);
  }
});

test("render failure releases copied blur filters before any scene mutation", async () => {
  const { scene, add, filters } = setupBake("render-failure", { render() { throw new Error("render failed"); } });
  add("Drawing", "drawing");
  await assert.rejects(bakeScene(), /render failed/);
  assert.equal(filters[0].destroyed, false);
  assert.equal(filters[1].destroyed, true);
  assert.equal(scene.background.src, "original.webp");
  assert.equal(undo(), false);
});

for (const applied of [false, true]) {
  test(`failed background request is undoable when ${applied ? "applied" : "unapplied"}`, async () => {
    const { scene, add } = setupBake(`background-${applied}`);
    add("Drawing", "drawing");
    const update = scene.update.bind(scene);
    scene.update = async change => {
      if (change["background.src"] === "baked.webp") {
        if (applied) await update(change);
        throw new Error("background failed");
      }
      await update(change);
    };
    await assert.rejects(bakeScene(), /background failed/);
    assert.equal(scene.drawings.has("drawing"), true);
    // Nothing changed when unapplied, so there is nothing to undo.
    assert.equal(undo(), applied);
    await flushHistory();
    assert.equal(scene.background.src, "original.webp");
    assert.equal(scene.drawings.has("drawing"), true);
  });
}

test("an edit landing during the bake's delete request is what undo restores", async () => {
  const { scene, add } = setupBake("late-edit");
  add("Drawing", "late");
  const remove = scene.deleteEmbeddedDocuments.bind(scene);
  scene.deleteEmbeddedDocuments = async (type, ids) => {
    scene.drawings.get("late").source.x = 50; // remote update applied before the server deletes
    return remove(type, ids);
  };
  await bakeScene();
  assert.equal(scene.drawings.has("late"), false);
  assert.equal(undo(), true);
  await flushHistory();
  assert.equal(scene.drawings.get("late").source.x, 50);
});

async function expectUndoFailed(run) {
  const warn = ui.notifications.warn;
  const warnings = [];
  ui.notifications.warn = message => warnings.push(message);
  const error = console.error;
  console.error = () => {};
  try {
    await run();
    await flushHistory();
  } finally {
    ui.notifications.warn = warn;
    console.error = error;
  }
  assert.deepEqual(warnings, ["SCRATCHPAD.UndoFailed"]);
}

test("undo refuses to change a drawing that was locked, or whose layer was locked, meanwhile", async () => {
  const scene = makeScene("locks");
  addDoc(scene, "Drawing", { _id: "stroke" }).locked = true;
  pushUndo({ scene: scene.id, created: ["stroke"] });
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("stroke"), true);

  scene.drawings.get("stroke").locked = false;
  scene.getFlag = (_m, key) => (key === "layers" ? [{ id: "base", name: "Base", locked: true }] : undefined);
  pushUndo({ scene: scene.id, updated: [{ _id: "stroke", x: 0 }] });
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.get("stroke").source.x, undefined);
});

test("a failed restore during undo leaves the replacement pieces in place", async () => {
  const scene = makeScene("restore-fails");
  addDoc(scene, "Drawing", { _id: "piece" });
  // An erase: the original was replaced by a piece.
  pushUndo({ scene: scene.id, created: ["piece"], deleted: [{ _id: "original" }] });
  scene.createEmbeddedDocuments = async () => { throw new Error("rejected"); };
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("piece"), true);
});

test("undo refuses to restore a drawing onto a layer locked meanwhile", async () => {
  const scene = makeScene("restore-locked");
  scene.getFlag = (_m, key) => (key === "layers" ? [{ id: "base", name: "Base", locked: true }] : undefined);
  pushUndo({ scene: scene.id, deleted: [{ _id: "gone" }] });
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("gone"), false);
});

test("a restore vetoed without rejecting leaves the replacement pieces in place", async () => {
  const scene = makeScene("restore-vetoed");
  addDoc(scene, "Drawing", { _id: "piece" });
  pushUndo({ scene: scene.id, created: ["piece"], deleted: [{ _id: "original" }] });
  scene.createEmbeddedDocuments = async () => [];
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("piece"), true);
});

test("bake redo removes nothing when the baked background is refused", async () => {
  const scene = makeScene("bake-redo-refused");
  addDoc(scene, "Drawing", { _id: "baked" });
  pushUndo({ scene: scene.id, created: ["baked"], background: { level: null, src: "baked.webp" } });
  scene.update = async () => {};
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("baked"), true);
});

test("tile-only bake undo keeps the baked background when the tile restore fails", async () => {
  const scene = makeScene("tile-undo-fails");
  scene.background.src = "baked.webp";
  pushUndo({ scene: scene.id, tiles: { deleted: [{ _id: "tile" }] }, background: { level: null, src: "original.webp" } });
  scene.createEmbeddedDocuments = async () => { throw new Error("rejected"); };
  await expectUndoFailed(() => undo());
  assert.equal(scene.background.src, "baked.webp");
});

test("bake redo removes nothing when its level is gone", async () => {
  const scene = makeScene("bake-redo-no-level");
  scene.levels = new Map();
  addDoc(scene, "Drawing", { _id: "baked" });
  pushUndo({ scene: scene.id, created: ["baked"], background: { level: "gone", src: "baked.webp" } });
  await expectUndoFailed(() => undo());
  assert.equal(scene.drawings.has("baked"), true);
});

test("bake undo and redo are exempt from the lock check (bakes take locked drawings by design)", async () => {
  const scene = makeScene("bake-locks");
  scene.getFlag = (_m, key) => (key === "layers" ? [{ id: "base", name: "Base", locked: true }] : undefined);
  // A bake removed a locked drawing; undo restores it, redo removes it again: neither may be refused.
  pushUndo({ scene: scene.id, deleted: [{ _id: "baked", locked: true }], background: { level: null, src: "original.webp" } });
  assert.equal(undo(), true);
  await flushHistory();
  const restored = scene.drawings.get("baked");
  assert.ok(restored);
  restored.locked = true;
  assert.equal(redo(), true);
  await flushHistory();
  assert.equal(scene.drawings.has("baked"), false);
});

test("undo pressed while a drawing is still saving takes back that drawing, and can be redone", async () => {
  const scene = makeScene("pending");
  addDoc(scene, "Drawing", { _id: "first" });
  pushUndo({ scene: scene.id, created: ["first"] });
  const server = deferred();
  trackSave(server.promise.then(() => {
    addDoc(scene, "Drawing", { _id: "second" });
    pushUndo({ scene: scene.id, created: ["second"] });
  }));
  assert.equal(undo(), true);
  await flushHistory();
  assert.equal(scene.drawings.has("first"), true);

  server.resolve();
  await flushHistory();
  assert.deepEqual([...scene.drawings.keys()], ["first"]);
  assert.equal(redo(), true);
  await flushHistory();
  assert.deepEqual([...scene.drawings.keys()], ["first", "second"]);
});

test("a failed save does not block undo", async () => {
  const scene = makeScene("pending-fails");
  addDoc(scene, "Drawing", { _id: "first" });
  pushUndo({ scene: scene.id, created: ["first"] });
  const logged = [];
  const error = console.error;
  console.error = err => logged.push(err.message);
  trackSave(Promise.reject(new Error("rejected")));
  assert.equal(undo(), true);
  await flushHistory();
  console.error = error;
  assert.deepEqual(logged, ["rejected"]);
  assert.equal(scene.drawings.has("first"), false);
});

test("the remembered original follows a map changed between bakes, but not a bake over a bake", async () => {
  const { scene } = setupBake("originals");
  const flags = {};
  scene.getFlag = (_m, key) => flags[key];
  const update = scene.update.bind(scene);
  scene.update = async change => {
    if ("flags.scratchpad.originalBackground" in change) flags.originalBackground = change["flags.scratchpad.originalBackground"];
    return update(change);
  };
  const picker = foundry.applications.apps.FilePicker.implementation;
  picker.upload = async (_source, dir, file) => ({ path: `${dir}/${file.name}` });

  await bakeScene();
  await bakeScene();
  assert.equal(flags.originalBackground, "original.webp");
  scene.background.src = "new-map.webp";
  await bakeScene();
  await bakeScene();
  assert.equal(flags.originalBackground, "new-map.webp");
  while (undo()) await flushHistory();
});

test("a v14 level whose image is tinted or moved is not baked", async () => {
  const { scene, add, bgDoc } = setupBake("adjusted", { level: true });
  add("Drawing", "drawing");
  bgDoc.background.tint = 0xff0000;
  await assert.rejects(bakeScene(), /applied twice/);
  bgDoc.background.tint = 0xffffff;
  bgDoc.textures.offsetX = 50;
  await assert.rejects(bakeScene(), /applied twice/);
  assert.equal(bgDoc.background.src, "original.webp");
  assert.equal(scene.drawings.has("drawing"), true);
});

test("a square tip's corners count as ink when deciding what fits in a bake", async () => {
  const { scene, add } = setupBake("square");
  for (const [id, brush] of [["round", undefined], ["square", "square"]]) {
    const doc = add("Drawing", id);
    doc.strokeWidth = 16; // 10px from the edge: 8px of round ink fits, 16px of square corner does not
    doc.object.shape.filters = null;
    doc.getFlag = (_m, key) => (key === "brush" ? brush : undefined);
  }
  await bakeScene();
  assert.deepEqual([...scene.drawings.keys()], ["square"]);
});

test("undo leaves a drawing alone if someone changed the same thing since, but undoes the rest", async () => {
  const scene = makeScene("others");
  const mine = addDoc(scene, "Drawing", { _id: "mine", x: 10, color: "red" });
  const theirs = addDoc(scene, "Drawing", { _id: "theirs", x: 10 });
  pushUndo({ scene: scene.id, updated: [{ _id: "mine", x: 0 }, { _id: "theirs", x: 0 }] });
  mine.source.color = "blue"; // a different property: no conflict
  theirs.source.x = 99;
  assert.equal(undo(), true);
  await flushHistory();
  assert.deepEqual([mine.source.x, mine.source.color, theirs.source.x], [0, "blue", 99]);

  // Redo follows the same rule.
  mine.source.x = 77;
  await expectUndoFailed(() => redo());
  assert.equal(mine.source.x, 77);
});

test("several steps on one drawing undo and redo in order", async () => {
  const scene = makeScene("sequence");
  const doc = addDoc(scene, "Drawing", { _id: "d", x: 0, shape: { width: 1, height: 1 } });
  for (const x of [1, 2]) {
    const prev = { _id: "d", x: doc.source.x, shape: { ...doc.source.shape } };
    Object.assign(doc.source, { x, shape: { width: x * 10, height: 1 } });
    pushUndo({ scene: scene.id, updated: [prev] });
  }
  const seen = [];
  for (const step of [undo, undo, redo, redo, undo]) {
    assert.equal(step(), true);
    await flushHistory();
    seen.push([doc.source.x, doc.source.shape.width]);
  }
  assert.deepEqual(seen, [[1, 10], [0, 1], [1, 10], [2, 20], [1, 10]]);
});

test("undo won't delete a new drawing or an erased piece that someone else edited since", async () => {
  const scene = makeScene("edited-by-others");
  const doc = addDoc(scene, "Drawing", { _id: "stroke" });
  noteEdit(doc, { x: 1 }, "them"); // before the step: doesn't count
  const step = () => pushUndo({ scene: scene.id, created: ["stroke"], deleted: [{ _id: "original" }] });

  step();
  noteEdit(doc, { _id: "stroke", x: 5 }, "them");
  await expectUndoFailed(() => undo());
  assert.deepEqual([...scene.drawings.keys()], ["stroke"]);

  step();
  noteEdit(doc, { x: 5 }, "me");
  noteEdit(doc, { sort: 3, flags: { scratchpad: { layer: "b" } } }, "them"); // a GM reordering layers
  assert.equal(undo(), true);
  await flushHistory();
  assert.deepEqual([...scene.drawings.keys()], ["original"]);

  // Redo deletes the restored original, so the same applies to it.
  noteEdit({ id: "original" }, { flags: { scratchpad: { dash: "dotted" } } }, "them");
  await expectUndoFailed(() => redo());
  assert.equal(scene.drawings.has("original"), true);
});
