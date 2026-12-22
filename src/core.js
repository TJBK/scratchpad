// Shared constants, state, and document/graphics helpers used across all Scratchpad tools.
import { bounds, dashSegments, distanceToPolyline, getDashPattern, pointInPolygon, resample, rotateAbout, pathLength, MAX_GENERATED_POINTS } from "./geometry.js";
import { brushTexture } from "./textures.js";
import { layerBlocksEdit } from "./layers.js";

export const MODULE = "scratchpad";

export const TOOL = {
  PEN: "scratchpad-pen",
  SHAPE: "scratchpad-shape",
  TEXT: "scratchpad-text",
  SELECT: "scratchpad-select",
  ERASER: "scratchpad-eraser",
  CARD: "scratchpad-card",
  STRING: "scratchpad-string"
};

const ALL_TOOLS = Object.values(TOOL);
const UNDO_LIMIT = 50;

// PIXI containers attached to canvas.controls, recreated on every canvasReady.
export const view = { preview: null, remoteLayer: null };

export const setting = key => game.settings.get(MODULE, key);
export const penColor = () => setting("color") || game.user?.color?.css || "#000000";
export const penStyle = () => ({
  color: penColor(),
  width: setting("width"),
  dash: setting("dash"),
  brush: setting("brush"),
  hardness: setting("hardness"),
  texture: setting("texture") || null,
  shadow: setting("shadow"),
  fill: setting("fill") === "none" ? null : { color: setting("fillColor") || penColor(), alpha: setting("fill") === "half" ? 0.5 : 1 },
  private: setting("private")
});

// Private drawings are only shown to (and editable by) their author.
export const isPrivateHidden = doc => Boolean(doc.getFlag(MODULE, "private")) && doc._source.author !== game.user.id;
export const t = key => game.i18n.localize(`SCRATCHPAD.${key}`);

export function pixiColor(color) {
  try {
    const num = Number(foundry.utils.Color.from(color));
    return Number.isFinite(num) ? num : 0x000000;
  } catch {
    return 0x000000;
  }
}

export function activeTool() {
  const tool = ui.controls?.tool?.name ?? game.activeTool;
  return ALL_TOOLS.includes(tool) ? tool : null;
}

export function toCanvas(event) {
  const { x, y } = canvas.canvasCoordinatesFromClient({ x: event.clientX, y: event.clientY });
  return [x, y];
}


// v14 scene levels: a drawing limited to other levels is not on the one being viewed. Always true on v13.
export const onViewedLevel = doc => !canvas.level || doc.includedInLevel?.(canvas.level) !== false;

export const canEdit = doc =>
  doc.isOwner && !doc.locked && (!doc.hidden || game.user.isGM) && !isPrivateHidden(doc) && !layerBlocksEdit(doc) && onViewedLevel(doc);
export const isPolygon = doc => doc.shape.type === foundry.data.ShapeData.TYPES.POLYGON && doc.shape.points.length >= 4;
// Polylines Scratchpad draws itself. Core's bezier smoothing and pattern fills are left to core.
export const ownsShape = doc => isPolygon(doc) && !doc.bezierFactor && doc.fillType !== CONST.DRAWING_FILL_TYPES.PATTERN;

// A point moved into the drawing's unrotated frame, so hit tests can use its stored geometry.
export function unrotate(doc, point) {
  const { width, height } = doc.shape;
  return rotateAbout(point, [doc.x + width / 2, doc.y + height / 2], -(Number(doc.rotation) || 0));
}
export const docBounds = doc => ({ minX: doc.x, minY: doc.y, maxX: doc.x + doc.shape.width, maxY: doc.y + doc.shape.height });

export function inBounds([x, y], box, pad = 0) {
  return x >= box.minX - pad && x <= box.maxX + pad && y >= box.minY - pad && y <= box.maxY + pad;
}

const round10 = n => Math.round(n * 10) / 10;

export function shapeFor(polyline, box = bounds(polyline)) {
  return {
    type: foundry.data.ShapeData.TYPES.POLYGON,
    width: Math.max(1, box.maxX - box.minX),
    height: Math.max(1, box.maxY - box.minY),
    points: polyline.flatMap(([x, y]) => [round10(x - box.minX), round10(y - box.minY)])
  };
}

const isClosed = pts => pts.length > 2 && pts[0][0] === pts.at(-1)[0] && pts[0][1] === pts.at(-1)[1];

// Only non-default style values are stored, so plain strokes stay plain core drawings.
export function styleFlags(style) {
  const f = {};
  if (style.dash && style.dash !== "solid") f.dash = style.dash;
  if (style.brush && style.brush !== "round") f.brush = style.brush;
  if (style.hardness != null && style.hardness < 100) f.hardness = style.hardness;
  if (style.texture) f.texture = style.texture;
  if (style.shadow) f.shadow = true;
  if (style.pressure) f.pressure = style.pressure;
  if (style.private) f.private = true;
  return f;
}

export function lineData(polyline, style) {
  const box = bounds(polyline);
  const fill = style.fill && isClosed(polyline) ? style.fill : null;
  const flags = styleFlags(style);
  return {
    author: game.user.id,
    x: box.minX,
    y: box.minY,
    shape: shapeFor(polyline, box),
    strokeWidth: style.width,
    strokeColor: style.color,
    strokeAlpha: 1,
    fillType: fill ? CONST.DRAWING_FILL_TYPES.SOLID : CONST.DRAWING_FILL_TYPES.NONE,
    ...(fill && { fillColor: fill.color, fillAlpha: fill.alpha }),
    bezierFactor: 0,
    flags: Object.keys(flags).length ? { [MODULE]: flags } : {}
  };
}

export function docLine(doc, offsetX = doc.x, offsetY = doc.y) {
  const pts = doc.shape.points;
  const out = [];
  for (let i = 0; i < pts.length; i += 2) {
    out.push([offsetX + pts[i], offsetY + pts[i + 1]]);
  }
  return out;
}

// A point (in the drawing's unrotated frame) within `reach` of its line, or anywhere inside its fill.
export function hitsLine(doc, point, reach, line = docLine(doc)) {
  return distanceToPolyline(point, line) <= reach || (Boolean(doc.fillType) && pointInPolygon(point, line));
}


const BRUSH_CAPS = { round: ["round", "round"], square: ["square", "miter"] };
const SHADOW_COLOR = "#000000";
const SHADOW_ALPHA = 0.35;

// Draws a stroke with every Scratchpad style option. Used for live previews, remote strokes and saved drawings alike.
export function drawLine(graphics, style, points) {
  if (!graphics || !points?.length) return;
  graphics.clear();
  if (points.length === 1) points = [points[0], [points[0][0] + 0.5, points[0][1]]];

  const closed = isClosed(points);
  if (style.shadow) {
    const o = Math.max(8, style.width);
    const shade = c => c && { ...c, color: SHADOW_COLOR, alpha: (c.alpha ?? 1) * SHADOW_ALPHA };
    strokePath(graphics, { ...shade(style), texture: null, fill: shade(style.fill) }, points.map(([x, y]) => [x + o, y + o]), closed);
  }
  strokePath(graphics, style, points, closed);
}

function strokePath(g, style, points, closed) {
  if (style.fill && closed) {
    g.lineStyle(0).beginFill(pixiColor(style.fill.color), style.fill.alpha ?? 1).drawPolygon(points.flat()).endFill();
  }
  if (!style.width) return;

  const alpha = style.alpha ?? 1;
  const isDashed = style.dash && style.dash !== "solid";
  const pressure = style.pressure?.length === points.length && !isDashed ? style.pressure : null;
  const segments = isDashed ? dashSegments(points, ...getDashPattern(style.dash, style.width)) : [points];

  // Foundry's smooth-graphics lines ignore textures, so textured brushes paint overlapping tip stamps
  // with a world-aligned texture fill instead. The flat nib stamps too: a fixed-angle ellipse is what
  // makes its width change with stroke direction, like a calligraphy pen.
  const texture = style.texture ? brushTexture(style.texture) : null;
  if (texture || style.brush === "flat") {
    g.lineStyle(0);
    if (texture) g.beginTextureFill({ texture, color: 0xffffff, alpha });
    else g.beginFill(pixiColor(style.color), alpha);
    // One stamp budget for the whole stroke: each dash would otherwise get its own from resample.
    const step = Math.max(1, style.width * 0.2, pathLength(points) / MAX_GENERATED_POINTS);
    for (const seg of segments) {
      for (const [x, y, s] of resample(seg, step, pressure)) stamp(g, style.brush, x, y, (style.width / 2) * Math.max(0.1, s));
    }
    g.endFill();
    return;
  }

  const [cap, join] = Object.hasOwn(BRUSH_CAPS, style.brush) ? BRUSH_CAPS[style.brush] : BRUSH_CAPS.round;
  // PIXI's default miter limit (10) turns sharp corners of a square tip into long spikes.
  const setWidth = width => g.lineStyle({ width, color: pixiColor(style.color), alpha, cap, join, miterLimit: 2 });

  if (pressure) {
    // Round caps hide the width steps between segments.
    for (let i = 1; i < points.length; i++) {
      g.lineStyle({ width: style.width * Math.max(0.1, (pressure[i - 1] + pressure[i]) / 2),
        color: pixiColor(style.color), alpha, cap: "round", join: "round" });
      g.moveTo(points[i - 1][0], points[i - 1][1]).lineTo(points[i][0], points[i][1]);
    }
    return;
  }

  setWidth(style.width);
  for (const seg of segments) {
    g.moveTo(seg[0][0], seg[0][1]);
    for (let i = 1; i < seg.length; i++) g.lineTo(seg[i][0], seg[i][1]);
  }
}

// One brush-tip imprint: round disc, square, or a flat calligraphy nib.
function stamp(g, brush, x, y, r) {
  if (brush === "square") g.drawRect(x - r, y - r, r * 2, r * 2);
  else if (brush === "flat") g.drawEllipse(x, y, r, r * 0.35);
  else g.drawCircle(x, y, r);
}

// Soft brush edge: blur scaled to stroke width and current zoom. null when fully hard.
export const blurStrength = (hardness, width) =>
  Math.max(0.5, (1 - hardness / 100) * width * 0.5 * (canvas.stage?.scale.x ?? 1));

export function softness(hardness, width) {
  if (hardness == null || hardness >= 100) return null;
  return [new PIXI.BlurFilter(blurStrength(hardness, width), 3)];
}


const undoStack = [];
const redoStack = [];
const historyGeneration = new Map();
let historyQueue = Promise.resolve();

// Saves whose undo step is not recorded yet. Undo and redo wait for them: otherwise a quick Ctrl+Z
// takes back the action before the one the user just made.
const pendingSaves = new Set();
export function trackSave(work) {
  const save = Promise.resolve(work);
  pendingSaves.add(save);
  save.catch(err => console.error(err)).finally(() => pendingSaves.delete(save));
  return work;
}

// When another user last edited each drawing, counted in edits. Undoing a creation or an erase deletes
// drawings, which must not take someone else's work with it. One's own edits don't count.
const othersEdits = new Map();
let editCount = 0;
export function noteEdit(doc, changes, userId) {
  if (userId === game.user.id) return;
  // A GM reordering or deleting layers rewrites these on every drawing.
  const { _id, sort, flags, ...rest } = changes;
  const own = Object.keys(flags?.[MODULE] ?? {}).some(key => key !== "layer");
  if (own || Object.keys(rest).length) othersEdits.set(doc.id, ++editCount);
}

// The current values of what `change` sets, down to the sub-keys it names (`flags.scratchpad`, `shape`).
function currentValues(doc, change) {
  const values = {};
  for (const [key, set] of Object.entries(change)) {
    if (key === "_id") continue;
    const now = foundry.utils.getProperty(doc._source, key);
    const nested = set && typeof set === "object" && !Array.isArray(set);
    values[key] = nested ? Object.fromEntries(Object.keys(set).map(k => [k, now?.[k]])) : now;
  }
  return values;
}

// What each updated drawing looks like right after a step, so undoing it later can tell if someone changed it since.
function updatedState(scene, updated) {
  const state = new Map();
  for (const change of updated) {
    const doc = scene?.drawings.get(change._id);
    if (doc) state.set(change._id, JSON.stringify(currentValues(doc, change)));
  }
  return state;
}

// `tiles` ({ created, deleted }) and `background` ({ level, src }) are only used by bakes.
export function pushUndo({ scene, created = [], deleted = [], updated = [], tiles, background }) {
  historyGeneration.set(scene, (historyGeneration.get(scene) ?? 0) + 1);
  const after = updatedState(game.scenes.get(scene), updated);
  undoStack.push({ scene, created, deleted, updated, after, editCount, tiles, background });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  // A new action only invalidates redo on its own scene.
  for (let i = redoStack.length - 1; i >= 0; i--) if (redoStack[i].scene === scene) redoStack.splice(i, 1);
}

async function applyDocs(scene, type, { created = [], deleted = [], updated = [] }) {
  const collection = scene.getEmbeddedCollection(type);
  const createdDocs = created.map(id => collection.get(id)?.toObject()).filter(Boolean);
  const toRestore = deleted.filter(d => !collection.has(d._id));
  const toUpdate = [];
  const prevUpdates = [];

  for (const change of updated) {
    const doc = collection.get(change._id);
    if (!doc) continue;
    toUpdate.push(change);
    prevUpdates.push(foundry.utils.deepClone({ _id: doc.id, ...currentValues(doc, change) }));
  }

  // Restore before removing: if a later request fails, both versions remain instead of neither.
  if (toRestore.length) {
    // A preCreate hook can veto a document without rejecting the request.
    const restored = await scene.createEmbeddedDocuments(type, toRestore, { keepId: true, scratchpadRestore: true });
    if (restored.length < toRestore.length) throw new Error(`Scratchpad: ${type} restore was refused`);
  }
  if (createdDocs.length) await scene.deleteEmbeddedDocuments(type, createdDocs.map(d => d._id));
  if (toUpdate.length) await scene.updateEmbeddedDocuments(type, toUpdate);
  return { created: toRestore.map(d => d._id), deleted: createdDocs, updated: prevUpdates };
}

// v14 keeps the background on a Level, v13 on the Scene.
async function swapBackground(scene, { level, src }) {
  const doc = level ? scene.levels?.get(level) : scene;
  if (!doc) throw new Error("Scratchpad: background target is gone");
  const prev = doc.background.src ?? null;
  await doc.update({ "background.src": src || null });
  if ((doc.background.src ?? null) !== (src || null)) throw new Error("Scratchpad: background update was not applied");
  return { level, src: prev };
}

async function applyHistory(op, reverseStack, generation) {
  const scene = game.scenes.get(op.scene);
  if (!scene) return;
  if (op.created.some(id => othersEdits.get(id) > op.editCount)) {
    throw new Error("Scratchpad: someone else edited a drawing this step would delete");
  }
  // Leave alone drawings whose same properties were changed since, usually by another user.
  const updated = op.updated.filter(change => {
    const doc = scene.drawings.get(change._id);
    return !doc || !op.after.has(doc.id) || op.after.get(doc.id) === JSON.stringify(currentValues(doc, change));
  });
  if (op.updated.length && !updated.length && !op.created.length && !op.deleted.length) {
    throw new Error("Scratchpad: the drawings in this step were changed since");
  }
  op = { ...op, updated };

  // The server only checks ownership, so undo must honour Scratchpad's locks itself (the catch in
  // enqueue reports it). Bakes are GM-only and take locked drawings by design.
  const locked = id => {
    const doc = scene.drawings.get(id);
    return doc && (doc.locked || layerBlocksEdit(doc));
  };
  // Restored snapshots are checked against the layer they would come back on.
  const lockedSnapshot = snap => snap.locked ||
    layerBlocksEdit({ parent: scene, getFlag: (scope, key) => snap.flags?.[scope]?.[key] });
  if (!op.background && ([...op.created, ...op.updated.map(u => u._id)].some(locked) || op.deleted.some(lockedSnapshot))) {
    throw new Error("Scratchpad: a drawing in this step is locked");
  }

  // Bake redo only removes documents: put the baked image back first so a failed swap removes nothing.
  const backgroundFirst = op.background && !op.deleted.length && !op.tiles?.deleted?.length;
  const background = backgroundFirst ? await swapBackground(scene, op.background) : undefined;
  const reverse = { scene: op.scene, ...(await applyDocs(scene, "Drawing", op)) };
  if (op.tiles) reverse.tiles = await applyDocs(scene, "Tile", op.tiles);
  if (op.background) reverse.background = backgroundFirst ? background : await swapBackground(scene, op.background);

  reverse.after = updatedState(scene, reverse.updated);
  reverse.editCount = editCount;

  // A new action may invalidate this undo's redo branch while its document requests are pending.
  if (reverseStack === redoStack && historyGeneration.get(op.scene) !== generation) return;
  reverseStack.push(reverse);
  if (reverseStack.length > UNDO_LIMIT) reverseStack.shift();
}

// A failed step (e.g. the drawing was locked or deleted meanwhile) must not reject the queue, or every later undo is skipped.
// The step is dropped, not retried: put back, one that keeps failing would block everything beneath it.
const enqueue = (op, reverseStack) => {
  const generation = historyGeneration.get(op.scene);
  historyQueue = historyQueue.then(() => applyHistory(op, reverseStack, generation)).catch(err => {
    console.error(err);
    ui.notifications.warn(t("UndoFailed"));
  });
};

// Undo and redo act on the viewed scene only, never on a scene the user can't see.
function takeForScene(stack, sceneId) {
  const i = stack.findLastIndex(op => op.scene === sceneId);
  return i < 0 ? null : stack.splice(i, 1)[0];
}

function step(stack, reverseStack) {
  const sceneId = canvas.scene?.id; // as pressed: the view may change while a save is pending
  const run = () => {
    const op = takeForScene(stack, sceneId);
    if (!op) return false;
    enqueue(op, reverseStack);
    return true;
  };
  if (!pendingSaves.size) return run();
  Promise.allSettled(pendingSaves).then(run);
  return true;
}

export const undo = () => step(undoStack, redoStack);
export const redo = () => step(redoStack, undoStack);
