import { test } from "node:test";
import assert from "node:assert/strict";

const LAYERS = [{ id: "gm", name: "GM", gmOnly: true }, { id: "public", name: "Public" }];
const settings = { eraser: 24, eraseMode: "partial", activeLayers: { s: "public" } };
const graphics = new Proxy({}, { get: () => () => graphics });

globalThis.game = {
  user: { id: "me", isGM: true }, scenes: new Map(),
  settings: { get: (_m, key) => settings[key] }, i18n: { localize: key => key }
};
globalThis.foundry = {
  data: { ShapeData: { TYPES: { POLYGON: "p" } } },
  utils: { mergeObject: (a, b) => ({ ...a, scratchpad: { ...a.scratchpad, ...b.scratchpad } }) }
};

const { view } = await import("../src/core.js");
const { default: eraser } = await import("../src/tools/eraser.js");
view.preview = graphics;

// One 200px line with no layer flag, so it belongs to the bottom (GM-only) layer. `create` stands in for the server.
function setup(create, style = {}) {
  const source = {
    _id: "line", x: 0, y: 0, strokeWidth: 4, fillType: 0, flags: {}, ...style,
    shape: { type: "p", width: 200, height: 1, points: [0, 0, 200, 0] }
  };
  const drawings = new Map();
  drawings[Symbol.iterator] = () => drawings.values();
  const scene = {
    id: "s", drawings, getFlag: (_m, key) => (key === "layers" ? LAYERS : undefined),
    async createEmbeddedDocuments(_type, data) {
      const docs = create(data).map((d, i) => ({ ...d, id: `piece-${i}` }));
      for (const doc of docs) drawings.set(doc.id, doc);
      return docs;
    },
    async updateEmbeddedDocuments(_type, changes) { scene.updates = changes; },
    async deleteEmbeddedDocuments(_type, ids) { for (const id of ids) drawings.delete(id); }
  };
  drawings.set("line", { ...source, id: "line", isOwner: true, parent: scene, getFlag: () => undefined, toObject: () => structuredClone(source) });
  globalThis.canvas = { scene, stage: { scale: { x: 1 } } };
  return drawings;
}

test("pieces of a drawing without a layer flag stay on its layer, not the active one", async () => {
  const drawings = setup(data => data);
  eraser.down([100, 0]);
  await eraser.up();
  assert.deepEqual([...drawings.values()].map(d => d.flags.scratchpad.layer), ["gm", "gm"]);
});

for (const [name, create] of [["all", () => []], ["some", data => data.slice(1)]]) {
  test(`the original line survives when ${name} of its pieces are refused`, async () => {
    const drawings = setup(create);
    eraser.down([100, 0]);
    await assert.rejects(eraser.up(), /refused/);
    assert.deepEqual([...drawings.keys()], ["line"]);
  });
}

test("rubbing out a line wider than the eraser removes it, leaving no invisible drawing", async () => {
  const drawings = setup(data => data, { strokeWidth: 40 });
  eraser.down([-40, -20]);
  for (const y of [-20, -8, 4, 16, 24]) {
    eraser.move([-40, y]);
    eraser.move([240, y]);
    eraser.move([-40, y]);
  }
  await eraser.up();
  assert.equal(drawings.size, 0);
});

test("a partly erased wide line is kept, with marks that record its size", async () => {
  const drawings = setup(data => data, { strokeWidth: 40 });
  eraser.down([100, 0]);
  await eraser.up();
  assert.deepEqual([...drawings.keys()], ["line"]);
  const [mark] = canvas.scene.updates[0]["flags.scratchpad.erase"];
  assert.deepEqual(mark.s, [200, 1]);
});
