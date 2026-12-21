// Simple per-scene drawing layers. The ordered layer list (bottom first) lives in scene flags;
// each Drawing stores its layer id in flags.scratchpad.layer, and layer order maps onto Drawing `sort`.
import { MODULE, t, setting, pushUndo, trackSave } from "./core.js";

export const SORT_BAND = 100000; // sort range reserved for each layer
const BASE_ID = "base";

export function getLayers(scene = canvas.scene) {
  const layers = scene?.getFlag(MODULE, "layers");
  return Array.isArray(layers) && layers.length ? layers : [{ id: BASE_ID, name: t("LayerBase") }];
}

export function layerIdOf(doc, layers = getLayers(doc.parent)) {
  const id = doc.getFlag(MODULE, "layer");
  return layers.some(l => l.id === id) ? id : layers[0].id;
}

const layerOf = doc => {
  const layers = getLayers(doc.parent);
  return layers.find(l => l.id === layerIdOf(doc, layers));
};

const hiddenForMe = layer => layer.hidden || (layer.gmOnly && !game.user.isGM);
const isUsable = layer => !hiddenForMe(layer) && !layer.locked;
export const layerHides = doc => hiddenForMe(layerOf(doc));
export const layerBlocksEdit = doc => {
  const layer = layerOf(doc);
  return hiddenForMe(layer) || Boolean(layer.locked);
};
export const visibleToPlayers = doc => {
  const layer = layerOf(doc);
  return !layer.hidden && !layer.gmOnly;
};

// The layer new drawings go into: the user's choice for this scene if usable, else the top usable layer.
export function activeLayer(scene = canvas.scene) {
  const layers = getLayers(scene);
  const usable = layers.filter(isUsable);
  const chosen = setting("activeLayers")?.[scene?.id];
  return (usable.find(l => l.id === chosen) ?? usable.at(-1) ?? layers.at(-1)).id;
}

// False while new drawings land in a layer players cannot see, so live strokes must not be broadcast.
export function activeLayerShared(scene = canvas.scene) {
  const layer = getLayers(scene).find(l => l.id === activeLayer(scene));
  return !layer.hidden && !layer.gmOnly;
}

async function setActiveLayer(id) {
  const map = { ...setting("activeLayers"), [canvas.scene.id]: id };
  await game.settings.set(MODULE, "activeLayers", map);
  renderLayersPanel();
}

// Layers above the bottom one fill from the middle of their band, leaving room to send drawings to the back.
const bandStart = index => index * SORT_BAND + (index ? SORT_BAND / 2 : 0);
// Nothing lies below the bottom layer, so its sorts may go negative.
const inBand = (sort, index) => (index === 0 || sort >= index * SORT_BAND) && sort < (index + 1) * SORT_BAND;
const bySort = (a, b) => a.sort - b.sort;

// Updates that move drawings to the front or back of their own layer. Core would use the whole scene,
// putting them above or below other layers.
export function sortWithinLayer(scene, docs, front) {
  const layers = getLayers(scene);
  const updates = [];
  layers.forEach(({ id }, index) => {
    const moving = docs.filter(d => layerIdOf(d, layers) === id).sort(bySort);
    const rest = scene.drawings.filter(d => layerIdOf(d, layers) === id && !moving.includes(d)).sort(bySort);
    if (!moving.length || !rest.length) return;
    if (moving.every(front ? d => d.sort > rest.at(-1).sort : d => d.sort < rest[0].sort)) return;
    let start = front ? rest.at(-1).sort + 1 : rest[0].sort - moving.length;
    let changed = moving;
    if (!inBand(start, index)) {
      // No room below: renumber the layer.
      // shortcut: a player who doesn't own all of it is refused by the server; a GM doing it once makes room for good.
      start = bandStart(index) + 1;
      changed = [...moving, ...rest];
    }
    updates.push(...changed.map((d, i) => ({ _id: d.id, sort: start + i })));
  });
  return updates;
}

export function registerDrawingsLayer() {
  const config = CONFIG.Canvas.layers.drawings;
  config.layerClass = class ScratchpadDrawingsLayer extends config.layerClass {
    // Returns false when there is nothing to move: v14's HUD then tries the other direction.
    _sendToBackOrBringToFront(front) {
      const docs = this.controlled.map(d => d.document).filter(d => !d.locked);
      const updates = sortWithinLayer(canvas.scene, docs, front);
      if (!updates.length) return false;
      canvas.scene.updateEmbeddedDocuments("Drawing", updates);
      return true;
    }
  };
}

export function registerLayerHooks() {
  // Every new drawing (any tool, including Foundry's own) lands in the active layer, on top of that layer.
  Hooks.on("preCreateDrawing", (doc, data, options, userId) => {
    if (userId !== game.user.id || !doc.parent) return;
    const layers = getLayers(doc.parent);
    const given = layers.some(l => l.id === data.flags?.[MODULE]?.layer);
    // An undo (ours or core's) of a drawing that never had a layer: it was on the bottom one, not the active one.
    const unfiled = (options.scratchpadRestore || options.isUndo) && !data.flags?.[MODULE]?.layer;
    // No layer to draw on: refuse, rather than save a stroke its author cannot see or edit.
    // Data that names its layer (undo, eraser pieces) is restoring a drawing and always goes through.
    if (!given && !unfiled && !layers.some(isUsable)) {
      ui.notifications.warn(t("LayerNoneUsable"));
      return false;
    }
    const id = given ? data.flags[MODULE].layer : unfiled ? layers[0].id : activeLayer(doc.parent);
    const index = layers.findIndex(l => l.id === id);
    const top = doc.parent.drawings.reduce((m, d) => (inBand(d.sort, index) ? Math.max(m, d.sort) : m), bandStart(index));
    const keepSort = data.sort !== undefined && inBand(data.sort, index);
    doc.updateSource({ [`flags.${MODULE}.layer`]: id, sort: keepSort ? data.sort : top + 1 });
    // v14: a drawing without levels shows on all of them. New ones belong to the level being drawn on.
    if (!given && !unfiled && !data.levels?.length && doc.parent === canvas.scene && doc.parent.levels?.size > 1) {
      doc.updateSource({ levels: [canvas.level.id] });
    }
  });

  Hooks.on("updateScene", (scene, changes) => {
    if (scene !== canvas.scene || !foundry.utils.hasProperty(changes, `flags.${MODULE}.layers`)) return;
    for (const drawing of canvas.drawings.placeables) {
      // Still selected in core's Select tool, it could be moved or deleted there despite the lock.
      if (drawing.controlled && layerBlocksEdit(drawing.document)) drawing.release();
      drawing.renderFlags.set({ refreshState: true });
    }
    Hooks.callAll(`${MODULE}.layersChanged`);
    renderLayersPanel();
  });

  Hooks.on("canvasReady", renderLayersPanel);
}

// GM only: save the layer list; with resort, rewrite every drawing's sort so layer order holds.
export async function saveLayers(layers, { resort = false, moves = {} } = {}) {
  const scene = canvas.scene;
  // Membership is resolved against the old list: an unflagged drawing defaults to the old bottom layer.
  const old = getLayers(scene);
  // Move a deleted layer's drawings before its definition goes: until then they would fall back to the
  // bottom layer, which players may see even when the deleted layer was GM-only or hidden.
  const moved = scene.drawings.filter(doc => moves[layerIdOf(doc, old)])
    .map(doc => ({ _id: doc.id, [`flags.${MODULE}.layer`]: moves[layerIdOf(doc, old)] }));
  if (moved.length) {
    await scene.updateEmbeddedDocuments("Drawing", moved);
    // A preUpdate hook can veto a move without rejecting the request: keep the layer then.
    const refused = ({ _id }) => {
      const doc = scene.drawings.get(_id);
      return doc && moves[layerIdOf(doc, old)];
    };
    if (moved.some(refused)) {
      throw new Error("Scratchpad: a drawing could not be moved, so its layer was not deleted");
    }
  }
  const current = new Map(resort ? scene.drawings.map(doc => [doc.id, { id: layerIdOf(doc, old), flag: doc.getFlag(MODULE, "layer") }]) : []);
  await scene.update({ [`flags.${MODULE}.layers`]: layers });
  if (!resort) return;
  const index = new Map(layers.map((l, i) => [l.id, i]));
  const members = layers.map(() => []);
  for (const doc of scene.drawings) {
    const before = current.get(doc.id);
    const flag = doc.getFlag(MODULE, "layer");
    // A drawing moved to another layer while the scene update was pending keeps that move.
    const was = before && flag === before.flag ? before.id : flag;
    const id = moves[was] ?? (index.has(was) ? was : layerIdOf(doc, layers));
    members[index.get(id)].push(doc);
  }
  const updates = [];
  members.forEach((docs, i) => {
    // Renumbered in their current order, unless they already lie in this layer's band.
    const fits = docs.every(doc => inBand(doc.sort, i));
    docs.sort(bySort).forEach((doc, n) => {
      const sort = fits ? doc.sort : bandStart(i) + 1 + n;
      if (sort !== doc.sort || layers[i].id !== doc.getFlag(MODULE, "layer")) updates.push({ _id: doc.id, sort, [`flags.${MODULE}.layer`]: layers[i].id });
    });
  });
  if (updates.length) await scene.updateEmbeddedDocuments("Drawing", updates);
}

// Moves the given drawings into a layer (top of it). Undoable.
export async function moveToLayer(docs, layerId) {
  if (!docs.length) return;
  const scene = docs[0].parent;
  const layers = getLayers(scene);
  const index = layers.findIndex(l => l.id === layerId);
  if (index < 0) return;
  let top = scene.drawings.reduce((m, d) => (layerIdOf(d, layers) === layerId ? Math.max(m, d.sort) : m), bandStart(index));
  const key = `flags.${MODULE}.layer`;
  const prev = docs.map(d => ({ _id: d.id, sort: d.sort, [key]: layerIdOf(d, layers) }));
  await scene.updateEmbeddedDocuments("Drawing", docs.map(d => ({ _id: d.id, sort: ++top, [key]: layerId })));
  pushUndo({ scene: scene.id, updated: prev });
}

/* ---------------- Panel ---------------- */

let panel = null;
let badge = null;
let moveSelection = null; // () => Drawing[] supplied by the lasso tool

export function mountLayersPanel(getSelection) {
  moveSelection = getSelection;

  // Always-visible "current layer" badge on the right, next to Foundry's sidebar, while a Scratchpad tool is active.
  badge = document.createElement("button");
  badge.type = "button";
  badge.id = "scratchpad-layer-badge";
  badge.hidden = true;
  badge.setAttribute("aria-expanded", "false");
  badge.dataset.tooltip = t("LayerBadgeHint");
  badge.addEventListener("click", () => toggleLayersPanel());
  document.body.append(badge);

  panel = document.createElement("section");
  panel.id = "scratchpad-layers";
  panel.hidden = true;
  panel.setAttribute("aria-label", t("Layers"));
  document.body.append(panel);
  panel.addEventListener("click", onPanelClick);
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.stopPropagation();
      toggleLayersPanel(false);
      badge.focus();
    } else if (event.key === "F2" && game.user.isGM && event.target.matches(".name")) {
      event.preventDefault();
      startRename(event.target);
    }
  });
}

// Shown only while a Scratchpad tool is active; the panel closes with it.
export function showLayerBadge(show) {
  if (!badge) return;
  badge.hidden = !show;
  if (!show) panel.hidden = true;
  lastBadgeHTML = ""; // re-place it: the palette it avoids may have moved since
  renderLayersPanel();
}

export function toggleLayersPanel(force) {
  if (!panel) return;
  panel.hidden = force === undefined ? !panel.hidden : !force;
  renderLayersPanel();
}

// Called by ui.js after it places the palette, which the badge must avoid.
export function placeOnRight() {
  const sidebar = document.getElementById("sidebar");
  const left = sidebar?.getBoundingClientRect().left || window.innerWidth;
  const right = `${Math.max(16, window.innerWidth - left + 12)}px`;
  if (!badge || !panel) return;
  badge.style.right = panel.style.right = right;

  // Drop below the tool palette on narrow windows where they would overlap.
  badge.style.top = "12px";
  const pal = document.getElementById("scratchpad-palette")?.getBoundingClientRect();
  const b = badge.getBoundingClientRect();
  if (pal?.width && b.left < pal.right && b.right > pal.left) badge.style.top = `${pal.bottom + 8}px`;
  panel.style.top = `${badge.getBoundingClientRect().bottom + 6}px`;
}

let lastBadgeHTML = "";

function renderBadge() {
  if (!badge || badge.hidden || !canvas.scene) return;
  const id = activeLayer();
  const layer = getLayers().find(l => l.id === id);
  const html = `<i class="fa-solid fa-layer-group" aria-hidden="true"></i>
    <span>${t("Layer")}: <strong>${esc(layer && (game.user.isGM || !hiddenForMe(layer)) ? layer.name : "")}</strong></span>
    <i class="fa-solid ${panel.hidden ? "fa-chevron-down" : "fa-chevron-up"}" aria-hidden="true"></i>`;
  if (html === lastBadgeHTML) return;
  badge.innerHTML = lastBadgeHTML = html;
  badge.setAttribute("aria-expanded", String(!panel.hidden));
  placeOnRight();
}

const esc = s => foundry.utils.escapeHTML(String(s));
const iconButton = (act, icon, label, { pressed, disabled } = {}) =>
  `<button type="button" data-act="${act}" data-tooltip="${label}" aria-label="${label}"` +
  `${pressed === undefined ? "" : ` aria-pressed="${pressed}"`}${disabled ? " disabled" : ""}>` +
  `<i class="fa-solid ${icon}" aria-hidden="true"></i></button>`;

let lastPanelHTML = "";

export function renderLayersPanel() {
  renderBadge();
  if (!panel || panel.hidden || !canvas.scene) return;
  const gm = game.user.isGM;
  const layers = getLayers();
  const active = activeLayer();
  const rows = layers.map((l, i) => ({ ...l, i })).reverse().filter(l => gm || !hiddenForMe(l));

  const html = `
    <header><strong>${t("Layers")}</strong>
      ${gm ? iconButton("add", "fa-plus", t("LayerAdd")) : ""}
      ${iconButton("close", "fa-xmark", t("Close"))}</header>
    <ol>${rows.map(l => `
      <li data-id="${esc(l.id)}" class="${l.id === active ? "active" : ""}">
        <button type="button" class="name" data-act="select" aria-pressed="${l.id === active}"
          ${gm ? `data-tooltip="${t("LayerRenameHint")}"` : ""}>${esc(l.name)}</button>
        ${gm ? `
          ${iconButton("hidden", l.hidden ? "fa-eye-slash" : "fa-eye", t("LayerHide"), { pressed: Boolean(l.hidden) })}
          ${iconButton("gmOnly", "fa-user-secret", t("LayerGmOnly"), { pressed: Boolean(l.gmOnly) })}
          ${iconButton("locked", l.locked ? "fa-lock" : "fa-lock-open", t("LayerLock"), { pressed: Boolean(l.locked) })}
          ${iconButton("up", "fa-arrow-up", t("LayerUp"), { disabled: l.i === layers.length - 1 })}
          ${iconButton("down", "fa-arrow-down", t("LayerDown"), { disabled: l.i === 0 })}
          ${iconButton("delete", "fa-trash", t("LayerDelete"), { disabled: layers.length < 2 })}` : ""}
      </li>`).join("")}
    </ol>
    <footer>${iconButton("move", "fa-right-to-bracket", t("LayerMoveSelection"), { disabled: !moveSelection?.().length })}
      <span>${t("LayerMoveSelection")}</span></footer>`;

  // An unchanged panel is left alone: rebuilding it drops keyboard focus and swallows double-clicks.
  if (html === lastPanelHTML && panel.childElementCount) return;
  const focused = panel.contains(document.activeElement) ? document.activeElement : null;
  const focusRow = focused?.closest("[data-id]")?.dataset.id;
  const focusAct = focused?.dataset.act;
  panel.innerHTML = lastPanelHTML = html;

  // Put focus back on the same control (it follows its layer when the layer moves).
  if (!focusAct) return;
  const scope = focusRow ? panel.querySelector(`li[data-id="${CSS.escape(focusRow)}"]`) ?? panel : panel;
  (scope.querySelector(`[data-act="${focusAct}"]:not(:disabled)`) ?? scope.querySelector(".name") ?? panel.querySelector("[data-act]"))?.focus();
}

async function onPanelClick(event) {
  const btn = event.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === "close") {
    toggleLayersPanel(false);
    return badge.focus(); // like Escape; the button that had focus is gone
  }
  if (act === "move") return trackSave(moveToLayer(moveSelection?.() ?? [], activeLayer()));

  const layers = foundry.utils.deepClone(getLayers());
  if (act === "add") {
    layers.push({ id: foundry.utils.randomID(), name: `${t("Layer")} ${layers.length + 1}` });
    await saveLayers(layers);
    return setActiveLayer(layers.at(-1).id);
  }

  const id = btn.closest("[data-id]")?.dataset.id;
  const i = layers.findIndex(l => l.id === id);
  if (i < 0) return;
  // The second click of a double-click renames (a dblclick event can miss when the first click re-rendered the row).
  if (act === "select" && event.detail === 2 && game.user.isGM) return startRename(btn);
  if (act === "select") return setActiveLayer(id);
  if (!game.user.isGM) return;

  if (act === "hidden" || act === "gmOnly" || act === "locked") {
    layers[i][act] = !layers[i][act];
    return saveLayers(layers);
  }
  if (act === "up" || act === "down") {
    const j = act === "up" ? i + 1 : i - 1;
    if (j < 0 || j >= layers.length) return;
    [layers[i], layers[j]] = [layers[j], layers[i]];
    return saveLayers(layers, { resort: true });
  }
  if (act === "delete") {
    if (layers.length < 2) return ui.notifications.warn(t("LayerLastWarn"));
    const target = layers[i > 0 ? i - 1 : 1];
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: t("LayerDelete") },
      content: `<p>${esc(game.i18n.format("SCRATCHPAD.LayerDeleteConfirm", { name: layers[i].name, target: target.name }))}</p>`,
      rejectClose: false
    });
    if (!ok) return;
    layers.splice(i, 1);
    return saveLayers(layers, { resort: true, moves: { [id]: target.id } });
  }
}

// GM only: swaps a layer's name button for a text box. Enter or leaving it saves, Escape cancels.
function startRename(nameBtn) {
  const id = nameBtn.closest("[data-id]").dataset.id;
  const input = document.createElement("input");
  input.type = "text";
  input.value = nameBtn.textContent.trim();
  input.setAttribute("aria-label", t("LayerRenameHint"));
  nameBtn.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = async save => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name) {
      const layers = foundry.utils.deepClone(getLayers());
      const layer = layers.find(l => l.id === id);
      if (layer) layer.name = name.slice(0, 60);
      await saveLayers(layers);
    }
    lastPanelHTML = ""; // the text box replaced a button, so the panel must be rebuilt
    renderLayersPanel();
    if (input.isConnected || document.activeElement === document.body) {
      panel.querySelector(`li[data-id="${CSS.escape(id)}"] .name`)?.focus();
    }
  };
  input.addEventListener("keydown", e => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}
