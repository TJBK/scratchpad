// Uses an inline <textarea> over the canvas so Enter makes real line breaks.
// Ctrl+Enter or clicking elsewhere commits; Escape cancels.

import { MODULE, setting, penColor, canEdit, inBounds, docBounds, pushUndo, trackSave, t } from "../core.js";
import { isLightColor } from "../sanitize.js";

const CHAR_WIDTH_RATIO = 0.65;
const LINE_HEIGHT_RATIO = 1.4;

let editor = null; // { el, at, doc, scene, fontSize, color }
let measureCtx = null;
let pressedAt = null; // acted on at release, so the first finger of a pinch-zoom opens nothing

// Light text gets a dark backing so it stays readable while typing.
const editorBackground = color => (isLightColor(color) ? "rgba(20, 20, 24, 0.8)" : "rgba(255, 255, 255, 0.8)");

export default {
  down(point) {
    pressedAt = point;
  },
  move() {},
  up() {
    const point = pressedAt;
    pressedAt = null;
    if (!point) return;
    if (editor) return commit();
    // Topmost first, like select's findDrawingAt, so overlapping text opens the one on top.
    const doc = canvas.scene.drawings.filter(d => d.text && canEdit(d) && !d.rotation && inBounds(point, docBounds(d)))
      .sort((a, b) => (b.elevation - a.elevation) || (b.sort - a.sort))[0];
    openEditor(doc ? [doc.x, doc.y] : point, doc);
  },
  cancel() {
    pressedAt = null;
  }
};

export const closeEditor = () => commit();

export function syncEditorTransform() {
  if (!editor || !canvas.ready) return;
  const { el, at, fontSize } = editor;
  const client = canvas.clientCoordinatesFromCanvas({ x: at[0], y: at[1] });
  const scaledSize = fontSize * canvas.stage.scale.x;

  Object.assign(el.style, { left: `${client.x}px`, top: `${client.y}px`, fontSize: `${scaledSize}px` });
  resizeTextarea(el, scaledSize);
}

// `focus` returns the caret to the text after a click on the palette. Keyboard changes (slider
// arrows, select arrows) leave focus where it is, or each step would kick the user out of the control.
export function updateActiveEditor({ color, fontSize, ...textStyle }, { focus = false } = {}) {
  if (!editor) return;
  if (color) {
    editor.color = editor.el.style.color = color;
    editor.el.style.background = editorBackground(color);
  }
  for (const key of ["font", "bold", "italic", "align"]) {
    if (key in textStyle) editor[key] = textStyle[key];
  }
  applyEditorFont(editor.el, editor);
  if (fontSize) editor.fontSize = fontSize;
  syncEditorTransform();
  if (focus) editor.el.focus();
}

function applyEditorFont(el, { font, bold, italic, align }) {
  Object.assign(el.style, {
    fontFamily: font || CONFIG.defaultFontFamily || "var(--font-primary)",
    fontWeight: bold ? "bold" : "normal",
    fontStyle: italic ? "italic" : "normal",
    textAlign: align || "left"
  });
}

const textFlags = ({ bold, italic, align }) => ({ bold: Boolean(bold), italic: Boolean(italic), align: align || "left" });

function resizeTextarea(el, scaledSize) {
  const lines = (el.value || " ").split("\n");
  const maxChars = Math.max(8, ...lines.map(l => l.length + 2));
  el.style.width = `${Math.ceil(maxChars * scaledSize * CHAR_WIDTH_RATIO)}px`;
  el.style.height = `${Math.ceil(lines.length * scaledSize * LINE_HEIGHT_RATIO + 8)}px`;
}

// `draft` is an earlier editor whose text could not be saved.
function openEditor(at, doc, draft) {
  const fontSize = draft?.fontSize ?? doc?.fontSize ?? setting("textSize");
  const color = draft ? draft.color : doc ? doc._source.textColor : penColor();
  const el = document.createElement("textarea");
  el.id = "scratchpad-text";
  el.value = draft?.el.value ?? doc?.text ?? "";
  el.style.color = color;
  el.style.background = editorBackground(color);
  el.setAttribute("aria-label", t("TextTool"));

  el.addEventListener("input", () => resizeTextarea(el, (editor?.fontSize ?? fontSize) * canvas.stage.scale.x));
  el.addEventListener("keydown", ev => {
    ev.stopPropagation();
    if (ev.key === "Escape") cancel();
    else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) commit();
  });
  el.addEventListener("blur", ev => {
    if (!ev.relatedTarget?.closest?.("#scratchpad-palette")) commit();
  });

  const f = doc?.flags[MODULE] ?? {};
  const textStyle = draft
    ? { font: draft.font, bold: draft.bold, italic: draft.italic, align: draft.align }
    : doc
    ? { font: doc.fontFamily, bold: f.bold, italic: f.italic, align: f.align }
    : { font: setting("font"), bold: setting("bold"), italic: setting("italic"), align: setting("align") };
  applyEditorFont(el, textStyle);

  document.body.append(el);
  editor = { el, at, doc, scene: canvas.scene, fontSize, color, ...textStyle };
  syncEditorTransform();
  setTimeout(() => el.focus());
}

function cancel() {
  const el = editor?.el;
  editor = null;
  el?.remove();
}

function measureTextShape(text, fontSize, { font, bold, italic } = {}) {
  const lines = text.split("\n");
  let maxWidth = fontSize;

  try {
    measureCtx ??= document.createElement("canvas").getContext("2d");
    const family = font || CONFIG.defaultFontFamily || "sans-serif";
    measureCtx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${fontSize}px "${family}"`;
    for (const line of lines) {
      maxWidth = Math.max(maxWidth, measureCtx.measureText(line || " ").width);
    }
  } catch {
    maxWidth = Math.max(1, ...lines.map(l => l.length)) * fontSize * CHAR_WIDTH_RATIO;
  }

  return {
    type: foundry.data.ShapeData.TYPES.RECTANGLE,
    width: Math.ceil(maxWidth + fontSize),
    height: Math.ceil(lines.length * fontSize * LINE_HEIGHT_RATIO + fontSize / 2)
  };
}

// Any drawing can carry a label. One with a line or fill of its own is more than its text, so it keeps its shape.
const hasVisibleShape = doc => (doc.strokeWidth > 0 && doc.strokeAlpha > 0) || (Boolean(doc.fillType) && doc.fillAlpha > 0);

const commit = () => trackSave(saveText());

async function saveText() {
  if (!editor) return;
  const draft = editor;
  cancel();
  // Refused or failed: put the text back in front of its author instead of losing it.
  const reopen = () => {
    if (!editor && canvas.scene === draft.scene) openEditor(draft.at, draft.doc, draft);
  };
  try {
    if (await writeText(draft) === false) reopen();
  } catch (err) {
    reopen();
    throw err;
  }
}

// Resolves to false if a hook refused the new drawing.
async function writeText(style) {
  const { el, at, doc, scene, fontSize, color } = style;
  const fontFamily = style.font || CONFIG.defaultFontFamily;
  const flags = textFlags(style);

  const text = el.value.replace(/\s+$/, "");
  const shape = measureTextShape(text, fontSize, style);

  if (doc) {
    if (!scene.drawings.has(doc.id)) return;
    const prevFlags = textFlags(doc.flags[MODULE] ?? {});
    const sameStyle = fontFamily === doc.fontFamily && Object.keys(flags).every(k => flags[k] === prevFlags[k]);
    if (text === doc.text && color === doc._source.textColor && fontSize === doc.fontSize && sameStyle) return;

    const isLabel = hasVisibleShape(doc);
    if (!text && !isLabel) {
      const deleted = [doc.toObject()];
      await doc.delete();
      return pushUndo({ scene: scene.id, deleted });
    }

    const prev = {
      _id: doc.id,
      text: doc.text,
      textColor: doc._source.textColor,
      fontSize: doc.fontSize,
      fontFamily: doc.fontFamily,
      [`flags.${MODULE}`]: prevFlags,
      ...(!isLabel && { shape: doc.toObject().shape })
    };
    await doc.update({ text, textColor: color, fontSize, fontFamily, [`flags.${MODULE}`]: flags, ...(!isLabel && { shape }) });
    return pushUndo({ scene: scene.id, updated: [prev] });
  }

  if (!text) return;
  const [created] = await scene.createEmbeddedDocuments("Drawing", [{
    author: game.user.id,
    x: at[0],
    y: at[1],
    shape,
    text,
    fontSize,
    textColor: color,
    textAlpha: 1,
    fontFamily,
    strokeWidth: 0,
    fillType: CONST.DRAWING_FILL_TYPES.NONE,
    flags: { [MODULE]: { ...flags, ...(setting("private") && { private: true }) } }
  }]);
  if (!created) return false;
  pushUndo({ scene: scene.id, created: [created.id] });
}
