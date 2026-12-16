// The outline as one flat list in document order, the shape cli/outline.js stores it in:
// { id, text, depth, collapsed, queued: null|{...}, promoted: null|{...} }.
// A node's children are the nodes right after it that sit deeper; depth steps up by at most one from one node to the next.
// promoted is the server's strikethrough: a node handed to a Lead is a read-only tombstone. No edit here changes its text,
// moves it, indents it or joins it with another line; it can still fold, take a new note under it, or be deleted.
// Everything here is pure: an edit takes nodes and returns { nodes, focus: { id, caret } } (caret: a number or "end"),
// or null when it changes nothing, so the page records an undo step only for a real change.

export const NODE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// A fresh id the server keeps as it is (NODE_ID_RE): time, then randomness, so ids from two tabs do not meet.
export const newId = (rand = Math.random, now = Date.now()) => "n" + now.toString(36) + Math.floor(rand() * 36 ** 5).toString(36).padStart(5, "0");
export const blank = (id, depth = 0, more = {}) => ({ id, text: "", depth, collapsed: false, queued: null, promoted: null, ...more });

// ── Shape ───────────────────────────────────────────────────────────────────────────────────────────────────────
export const indexOf = (nodes, id) => nodes.findIndex((n) => n.id === id);
export const subtreeEnd = (nodes, i) => { let e = i + 1; while (e < nodes.length && nodes[e].depth > nodes[i].depth) e++; return e; };
export const hasChildren = (nodes, i) => i + 1 < nodes.length && nodes[i + 1].depth > nodes[i].depth;
export function parentIndex(nodes, i) { for (let j = i - 1; j >= 0; j--) if (nodes[j].depth < nodes[i].depth) return j; return -1; }
export function prevSibling(nodes, i) {
  const d = nodes[i].depth;
  for (let j = i - 1; j >= 0; j--) { if (nodes[j].depth === d) return j; if (nodes[j].depth < d) return -1; }
  return -1;
}
export function nextSibling(nodes, i) { const e = subtreeEnd(nodes, i); return e < nodes.length && nodes[e].depth === nodes[i].depth ? e : -1; }
// The indexes of a node's ancestors, outermost first.
export function ancestors(nodes, i) {
  const out = [];
  for (let j = i - 1, d = nodes[i].depth; j >= 0 && d > 0; j--) if (nodes[j].depth < d) { out.unshift(j); d = nodes[j].depth; }
  return out;
}
// A sent node: its text and its place are the server's record of the handoff.
export const isSent = (nodes, id) => Boolean(nodes[indexOf(nodes, id)]?.promoted);
// The rows on screen: every node not inside a collapsed one; under a hoisted root, only its descendants, their depth
// counted from 0. { node, index, depth, kids }.
export function visibleRows(nodes, rootId = null) {
  let start = 0, end = nodes.length, base = 0;
  if (rootId !== null) {
    const r = indexOf(nodes, rootId);
    if (r < 0) return [];
    start = r + 1; end = subtreeEnd(nodes, r); base = nodes[r].depth + 1;
  }
  const rows = [];
  for (let i = start; i < end;) {
    const kids = hasChildren(nodes, i);
    rows.push({ node: nodes[i], index: i, depth: nodes[i].depth - base, kids });
    i = kids && nodes[i].collapsed ? subtreeEnd(nodes, i) : i + 1;
  }
  return rows;
}
// The lowest depth an edit may take a node to: 0, or the first level under a hoisted root.
export const floorOf = (nodes, rootId) => { const r = rootId === null ? -1 : indexOf(nodes, rootId); return r < 0 ? 0 : nodes[r].depth + 1; };

const put = (nodes, i, patch) => nodes.map((n, k) => (k === i ? { ...n, ...patch } : n));
const shift = (block, by) => block.map((n) => ({ ...n, depth: n.depth + by }));

// ── Edits ───────────────────────────────────────────────────────────────────────────────────────────────────────
export function setText(nodes, id, text) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted || nodes[i].text === text) return null;
  return { nodes: put(nodes, i, { text }), focus: null };
}

// Enter. An empty last child steps out one level; at the very start of a non-empty node a blank line opens above it; else
// the text after the caret moves to a new node: the first child when the node shows children, else the next sibling.
// On a sent node nothing is split: a blank line opens after it (and its subtree) instead.
export function split(nodes, id, caret, freshId, { floor = 0 } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0) return null;
  const n = nodes[i];
  if (n.promoted) {
    const out = [...nodes];
    out.splice(subtreeEnd(nodes, i), 0, blank(freshId, n.depth));
    return { nodes: out, focus: { id: freshId, caret: 0 } };
  }
  const at = Math.max(0, Math.min(caret ?? n.text.length, n.text.length));
  if (!n.text && n.depth > floor && nextSibling(nodes, i) < 0 && !hasChildren(nodes, i)) return outdent(nodes, id, { floor });
  if (at === 0 && n.text) {
    const out = [...nodes];
    out.splice(i, 0, blank(freshId, n.depth));
    return { nodes: out, focus: { id, caret: 0 } };
  }
  const head = n.text.slice(0, at), tail = n.text.slice(at), kids = hasChildren(nodes, i) && !n.collapsed;
  const out = put(nodes, i, { text: head });
  const where = kids ? i + 1 : subtreeEnd(nodes, i);
  out.splice(where, 0, blank(freshId, kids ? n.depth + 1 : n.depth, { text: tail }));
  return { nodes: out, focus: { id: freshId, caret: 0 } };
}

// Tab: the node and its subtree go under the sibling above (which opens if it was folded). A sent node stays where it is.
export function indent(nodes, id) {
  const i = indexOf(nodes, id), p = i < 0 || nodes[i].promoted ? -1 : prevSibling(nodes, i);
  if (p < 0) return null;
  const end = subtreeEnd(nodes, i);
  const out = [...nodes.slice(0, i), ...shift(nodes.slice(i, end), 1), ...nodes.slice(end)];
  if (out[p].collapsed) out[p] = { ...out[p], collapsed: false };
  return { nodes: out, focus: { id, caret: null } };
}

// Shift+Tab: the node and its subtree step out to follow their parent; the siblings after it stay with the parent.
export function outdent(nodes, id, { floor = 0 } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted || nodes[i].depth <= floor) return null;
  const par = parentIndex(nodes, i), end = subtreeEnd(nodes, i);
  const block = shift(nodes.slice(i, end), -1), rest = [...nodes.slice(0, i), ...nodes.slice(end)];
  const at = subtreeEnd(rest, par);
  return { nodes: [...rest.slice(0, at), ...block, ...rest.slice(at)], focus: { id, caret: null } };
}

// Backspace at the start: the node joins the visible node above it (the caret lands at the seam) and its children stay, one
// level shallower where they would otherwise float. A sent node never joins or takes text; an empty line right under one
// just goes, the caret to the end of the sent line.
export function merge(nodes, id, { rootId = null } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted) return null;
  const n = nodes[i];
  const rows = visibleRows(nodes, rootId), pos = rows.findIndex((r) => r.node.id === id);
  if (pos <= 0) return null;
  const prev = rows[pos - 1].node, p = indexOf(nodes, prev.id);
  if (prev.promoted) return !n.text && !hasChildren(nodes, i) ? { nodes: [...nodes.slice(0, i), ...nodes.slice(i + 1)], focus: { id: prev.id, caret: "end" } } : null;
  const end = subtreeEnd(nodes, i), kids = nodes.slice(i + 1, end);
  const out = put(nodes, p, { text: prev.text + n.text });
  out.splice(i, end - i);
  const above = out[i - 1].depth, lift = kids.length ? Math.max(0, kids[0].depth - (above + 1)) : 0;
  out.splice(i, 0, ...shift(kids, -lift));
  return { nodes: out, focus: { id: prev.id, caret: prev.text.length } };
}

// A new blank child of a node (it opens if folded): the first one, or after its last descendant.
export function addChild(nodes, id, freshId, { last = false } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0) return null;
  const out = put(nodes, i, { collapsed: false });
  out.splice(last ? subtreeEnd(nodes, i) : i + 1, 0, blank(freshId, nodes[i].depth + 1));
  return { nodes: out, focus: { id: freshId, caret: 0 } };
}
// The blank line at the end of the outline (or of a hoisted root): focuses the last row when it is already a blank one at the
// top level (of the outline, or under the root), so taps on the empty end never stack blank lines.
export function appendNode(nodes, rootId, freshId) {
  const rows = visibleRows(nodes, rootId), lastRow = rows.at(-1);
  if (lastRow && lastRow.depth === 0 && !lastRow.node.text && !lastRow.kids && !lastRow.node.promoted) return { nodes, focus: { id: lastRow.node.id, caret: 0 }, same: true };
  if (rootId !== null) return addChild(nodes, rootId, freshId, { last: true });
  return { nodes: [...nodes, blank(freshId, 0)], focus: { id: freshId, caret: 0 } };
}

// Cmd+Shift+Up / Down: the node and its subtree trade places with the sibling before / after. A sent node stays put.
export function move(nodes, id, dir) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted) return null;
  const end = subtreeEnd(nodes, i);
  if (dir < 0) {
    const s = prevSibling(nodes, i);
    if (s < 0) return null;
    return { nodes: [...nodes.slice(0, s), ...nodes.slice(i, end), ...nodes.slice(s, i), ...nodes.slice(end)], focus: { id, caret: null } };
  }
  const s = nextSibling(nodes, i);
  if (s < 0) return null;
  const sEnd = subtreeEnd(nodes, s);
  return { nodes: [...nodes.slice(0, i), ...nodes.slice(s, sEnd), ...nodes.slice(i, end), ...nodes.slice(sEnd)], focus: { id, caret: null } };
}

// Folding only means something for a node with children (a sent one too: unfold it to read what went out).
export function setCollapsed(nodes, id, collapsed) {
  const i = indexOf(nodes, id);
  if (i < 0 || !hasChildren(nodes, i) || nodes[i].collapsed === collapsed) return null;
  return { nodes: put(nodes, i, { collapsed }), focus: { id, caret: null } };
}

// The node and its subtree go (a sent one too: tidying up); the caret moves to the visible node above (or below, for the first).
export function remove(nodes, id, { rootId = null } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0) return null;
  const rows = visibleRows(nodes, rootId), pos = rows.findIndex((r) => r.node.id === id);
  const near = rows[pos - 1] ?? rows[pos + 1] ?? null;
  const out = [...nodes.slice(0, i), ...nodes.slice(subtreeEnd(nodes, i))];
  const at = i < out.length && i > 0 ? Math.min(out[i].depth, out[i - 1].depth + 1) : 0;
  if (i < out.length && out[i].depth > at) { const e = subtreeEnd(out, i); out.splice(i, e - i, ...shift(out.slice(i, e), at - out[i].depth)); }
  return { nodes: out, focus: near && near.node.id !== id ? { id: near.node.id, caret: "end" } : null };
}

// ── Paste ───────────────────────────────────────────────────────────────────────────────────────────────────────
const FENCE_RE = /^(\x60{3,}|~{3,})/;
// Pasted text as outline items { text, depth }: one per non-blank line, nesting from indentation (a tab is two spaces),
// list markers dropped; a fenced code block stays one item, its lines whole.
export function parsePaste(text) {
  const items = [], stack = [];
  let fence = null;
  const level = (indent) => { while (stack.length && stack.at(-1) >= indent) stack.pop(); const d = stack.length; stack.push(indent); return d; };
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    if (fence) {
      fence.lines.push(line.slice(Math.min(fence.indent, /^[ \t]*/.exec(line)[0].length)));
      if (line.trim().startsWith(fence.mark) && line.trim().replace(/[\x60~]/g, "") === "" && fence.lines.length > 1) { items.push({ text: fence.lines.join("\n"), depth: fence.depth }); fence = null; }
      continue;
    }
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)[0], indent = lead.replace(/\t/g, "  ").length;
    let rest = line.slice(lead.length).trimEnd();
    const f = FENCE_RE.exec(rest);
    if (f) { fence = { mark: f[1], indent: lead.length, depth: level(indent), lines: [rest] }; continue; }
    const depth = level(indent);
    const bullet = /^(?:[-*+]|\d{1,3}[.)])\s+/.exec(rest);
    if (bullet) rest = rest.slice(bullet[0].length);
    items.push({ text: rest.trim(), depth });
  }
  if (fence) items.push({ text: fence.lines.join("\n"), depth: fence.depth });
  // Depth steps up by at most one, from 0.
  let prev = -1;
  return items.map((it) => { const depth = Math.min(it.depth, prev + 1); prev = depth; return { ...it, depth }; });
}
export const isMultiPaste = (items) => items.length > 1 || (items.length === 1 && items[0].text.includes("\n"));

// Pastes items over the selection [from, to) of a node: the first item's text joins the node at the caret, the rest follow
// as new nodes at their depth under it (their ids from makeId), and the text after the selection ends the last one.
// Nothing pastes into a sent node.
export function insertPaste(nodes, id, from, to, items, makeId) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted || !items.length) return null;
  const n = nodes[i], head = n.text.slice(0, from), tail = n.text.slice(to);
  const [first, ...more] = items;
  const self = { ...n, text: head + first.text };
  if (!more.length) return { nodes: put(nodes, i, { text: self.text + tail }), focus: { id, caret: self.text.length } };
  const fresh = more.map((it) => blank(makeId(), n.depth + it.depth, { text: it.text }));
  const last = fresh.at(-1), caret = last.text.length;
  fresh[fresh.length - 1] = { ...last, text: last.text + tail };
  const end = subtreeEnd(nodes, i);
  return { nodes: [...nodes.slice(0, i), self, ...nodes.slice(i + 1, end), ...fresh, ...nodes.slice(end)], focus: { id: last.id, caret } };
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Inline thread references, #tmx..., each once, in order.
const REF_RE = /(^|[^\w#])#(tmx[a-z0-9]{3,40})(?![\w-])/gi;
export const threadRefs = (text) => [...new Set([...String(text ?? "").matchAll(REF_RE)].map((m) => m[2]))];

// What a handoff carries: the node and the sub-items with text under it. "1 node + 3 sub-items".
export function contextCount(nodes, id) {
  const i = indexOf(nodes, id);
  if (i < 0) return { sub: 0, label: "" };
  const sub = nodes.slice(i + 1, subtreeEnd(nodes, i)).filter((n) => n.text.trim()).length;
  return { sub, label: "1 node" + (sub ? " + " + sub + " sub-item" + (sub === 1 ? "" : "s") : "") };
}
export const queuedCount = (nodes) => nodes.filter((n) => n.queued && !n.promoted).length;

// What a failed handoff says, in the page's words.
export function promoteError(message, repo) {
  const m = String(message ?? "");
  if (/no live lead/i.test(m)) return "No live Lead for " + repo;
  if (/not a live lead/i.test(m)) return "That Lead is no longer live for " + repo;
  return m || "Send failed";
}

// ── Sync ────────────────────────────────────────────────────────────────────────────────────────────────────────
// The fields a save sends: structure, text and folds. The queued and promoted marks are the server's; it never reads them
// from a save, so the page does not send them.
export const toSave = (nodes) => nodes.map(({ id, text, depth, collapsed }) => ({ id, text, depth, collapsed }));
const fill = (n) => ({ ...blank(n.id, n.depth), ...n, collapsed: Boolean(n.collapsed), queued: n.queued ?? null, promoted: n.promoted ?? null });
export const fromServer = (nodes) => (nodes ?? []).map(fill);

const sameMark = (a, b) => (a === b) || (Boolean(a) && Boolean(b) && JSON.stringify(a) === JSON.stringify(b));
// The server owns the queued and promoted marks and a sent node's text (a background pull or another tab may have sent a
// node): for every node both sides hold, the server's win, and a node that just went out folds the way the server folded
// it. Everything else (text of active nodes, structure) stays this tab's. Same array back when nothing changes.
export function adoptMarks(local, server) {
  const held = new Map((server ?? []).map((n) => [n.id, n]));
  let changed = false;
  const out = local.map((n) => {
    const s = held.get(n.id);
    if (!s) return n;
    const queued = s.queued ?? null, promoted = s.promoted ?? null;
    const text = promoted ? s.text ?? n.text : n.text, collapsed = promoted && !n.promoted ? Boolean(s.collapsed) : n.collapsed;
    if (sameMark(queued, n.queued) && sameMark(promoted, n.promoted) && text === n.text && collapsed === n.collapsed) return n;
    changed = true;
    return { ...n, queued, promoted, text, collapsed };
  });
  return changed ? out : local;
}

// ── Undo ────────────────────────────────────────────────────────────────────────────────────────────────────────
// One stack pair. A step holds the outline and the caret from before an edit; typing in one node within COALESCE_MS of the
// last keystroke extends the same step, so Cmd+Z takes back a burst of typing, not a letter.
export const COALESCE_MS = 1200, HISTORY_MAX = 300;
export const createHistory = () => ({ past: [], future: [] });
export function record(h, before, { key = null, at = Date.now() } = {}) {
  const last = h.past.at(-1);
  if (key !== null && last && last.key === key && at - last.at < COALESCE_MS && !h.future.length) return { past: [...h.past.slice(0, -1), { ...last, at }], future: [] };
  return { past: [...h.past, { nodes: before.nodes, focus: before.focus ?? null, key, at }].slice(-HISTORY_MAX), future: [] };
}
// The queue and sent marks (and a sent node's text) are the server's record of a handoff, not an edit: a step back keeps
// the current ones.
const keepMarks = (nodes, current) => {
  const now = new Map(current.map((n) => [n.id, n]));
  return nodes.map((n) => {
    const c = now.get(n.id);
    // A node the step brings back (an undone delete) shows as it was until the server, which owns the marks, answers.
    if (!c) return { ...n, queued: null };
    return { ...n, queued: c.queued, promoted: c.promoted, ...(c.promoted ? { text: c.text } : {}) };
  });
};
export function undo(h, current) {
  const step = h.past.at(-1);
  if (!step) return null;
  return { history: { past: h.past.slice(0, -1), future: [...h.future, { nodes: current.nodes, focus: current.focus ?? null, key: null, at: 0 }] }, nodes: keepMarks(step.nodes, current.nodes), focus: step.focus };
}
export function redo(h, current) {
  const step = h.future.at(-1);
  if (!step) return null;
  return { history: { past: [...h.past, { nodes: current.nodes, focus: current.focus ?? null, key: null, at: 0 }], future: h.future.slice(0, -1) }, nodes: keepMarks(step.nodes, current.nodes), focus: step.focus };
}
