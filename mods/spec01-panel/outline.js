// The Outline tab's pure side: one outline per workspace (repo), each one flat list of nodes in document order, the shape
// cli/outline.js stores in <feed dir>/outlines/<repo>.md and /api/outline?repo= serves: { id, text, depth, collapsed, queued: null|{repo, queuedAt, includeAncestors},
// promoted: null|{repo, terminal, sentAt, mode} }. A node's children are the nodes right after it that sit deeper.
// promoted is the server's strikethrough (a tombstone): no edit here changes its text, moves it or indents it; it can still
// fold and be deleted. queued and promoted are the server's marks: a save never sends them, a read lends them back.
// Every edit takes nodes and returns { nodes } or null when it changes nothing. The I/O helpers take the host's exec, so a
// test hands in a fake one; the panel never writes an outline file itself, only through loomr serve (its lock, its WORM rules).
import { stateDir, firstLine, isPending, threadState } from "./panel.js";

export const OUTLINE_BASE = "http://127.0.0.1:4200";
// A read or a write that takes longer stops counting: the next one may start, and the late answer is dropped.
export const OUTLINE_READ_MS = 8000, OUTLINE_REFRESH_MS = 15_000, OUTLINE_RETRY_MS = 3000;
// The save body rides on curl's argv; past this, the panel asks for the web page instead of failing in the kernel.
export const SAVE_ARG_MAX = 256 * 1024;
export const NODE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const outlinesDir = (h) => stateDir(h) + "/outlines";

// What a watchFolder batch on the state dir touched: an outline (the outlines dir itself, or anything in it: a repo's file,
// its temp file, the lock), the snooze map, or anything else (the feed).
export function stateChange(paths) {
  const out = { outline: false, snooze: false, feed: false };
  for (const p of paths ?? []) {
    const s = String(p), name = s.split("/").pop();
    if (/(^|\/)outlines(\/|$)/.test(s)) out.outline = true;
    else if (name === "snooze.json") out.snooze = true;
    else out.feed = true;
  }
  return out;
}

// ── Shape ───────────────────────────────────────────────────────────────────────────────────────────────────────
export const newId = (rand = Math.random, now = Date.now()) => "n" + now.toString(36) + Math.floor(rand() * 36 ** 5).toString(36).padStart(5, "0");
export const blank = (id, depth = 0, more = {}) => ({ id, text: "", depth, collapsed: false, queued: null, promoted: null, ...more });
export const indexOf = (nodes, id) => nodes.findIndex((n) => n.id === id);
export const subtreeEnd = (nodes, i) => { let e = i + 1; while (e < nodes.length && nodes[e].depth > nodes[i].depth) e++; return e; };
export const hasChildren = (nodes, i) => i + 1 < nodes.length && nodes[i + 1].depth > nodes[i].depth;
export function parentIndex(nodes, i) { for (let j = i - 1; j >= 0; j--) if (nodes[j].depth < nodes[i].depth) return j; return -1; }
export function prevSibling(nodes, i) {
  const d = nodes[i].depth;
  for (let j = i - 1; j >= 0; j--) { if (nodes[j].depth === d) return j; if (nodes[j].depth < d) return -1; }
  return -1;
}
// The indexes of a node's ancestors, outermost first.
export function ancestors(nodes, i) {
  const out = [];
  for (let j = i - 1, d = nodes[i].depth; j >= 0 && d > 0; j--) if (nodes[j].depth < d) { out.unshift(j); d = nodes[j].depth; }
  return out;
}
// A sent node is read-only: its text, its place and its depth are the server's record of the handoff.
export const isSent = (n) => Boolean(n?.promoted);
export const editable = (n) => Boolean(n) && !n.promoted;

// The rows on screen: every node not inside a collapsed one; under a hoisted root, only its descendants, their depth counted
// from 0. { node, index, depth, kids }.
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

// ── Hoist ───────────────────────────────────────────────────────────────────────────────────────────────────────
// The root still standing (a hoisted node another tab deleted drops the hoist).
export const liveRoot = (nodes, rootId) => (rootId !== null && indexOf(nodes ?? [], rootId) >= 0 ? rootId : null);
// The breadcrumb bar of a hoisted view: Outline, then every ancestor, then the root itself; each { id, label }, id null for
// the top. No root: no bar.
export function breadcrumbs(nodes, rootId, { max = 28 } = {}) {
  const i = rootId === null ? -1 : indexOf(nodes, rootId);
  if (i < 0) return [];
  const label = (n) => { const t = firstLine(n.text) || "Untitled"; return t.length > max ? t.slice(0, max - 1) + "…" : t; };
  return [{ id: null, label: "Outline" }, ...[...ancestors(nodes, i), i].map((k) => ({ id: nodes[k].id, label: label(nodes[k]) }))];
}

// ── Edits ───────────────────────────────────────────────────────────────────────────────────────────────────────
const put = (nodes, i, patch) => nodes.map((n, k) => (k === i ? { ...n, ...patch } : n));
const shift = (block, by) => block.map((n) => ({ ...n, depth: n.depth + by }));
const oneLine = (t) => String(t ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();

export function setText(nodes, id, text) {
  const i = indexOf(nodes, id), t = oneLine(text);
  if (i < 0 || nodes[i].promoted || nodes[i].text === t) return null;
  return { nodes: put(nodes, i, { text: t }) };
}

// Quick capture: a new node at the end of the outline, or the last child of the hoisted root (which opens if folded).
export function addNode(nodes, rootId, id, text) {
  const t = oneLine(text);
  if (!t) return null;
  const r = rootId === null ? -1 : indexOf(nodes, rootId);
  if (r < 0) return { nodes: [...nodes, blank(id, 0, { text: t })] };
  const out = put(nodes, r, { collapsed: false });
  out.splice(subtreeEnd(nodes, r), 0, blank(id, nodes[r].depth + 1, { text: t }));
  return { nodes: out };
}

// Indent: the node and its subtree go under the sibling above (which opens if folded). A sent node stays where it is.
export function indent(nodes, id) {
  const i = indexOf(nodes, id), p = i < 0 || nodes[i].promoted ? -1 : prevSibling(nodes, i);
  if (p < 0) return null;
  const end = subtreeEnd(nodes, i);
  const out = [...nodes.slice(0, i), ...shift(nodes.slice(i, end), 1), ...nodes.slice(end)];
  if (out[p].collapsed) out[p] = { ...out[p], collapsed: false };
  return { nodes: out };
}

// Outdent: the node and its subtree step out to follow their parent's subtree; the siblings after it stay with the parent.
// Never above the floor (the hoisted root's first level).
export function outdent(nodes, id, { floor = 0 } = {}) {
  const i = indexOf(nodes, id);
  if (i < 0 || nodes[i].promoted || nodes[i].depth <= floor) return null;
  const par = parentIndex(nodes, i), end = subtreeEnd(nodes, i);
  const block = shift(nodes.slice(i, end), -1), rest = [...nodes.slice(0, i), ...nodes.slice(end)];
  const at = subtreeEnd(rest, par);
  return { nodes: [...rest.slice(0, at), ...block, ...rest.slice(at)] };
}

// Folding means something only for a node with children (a sent one too: unfold it to read what went out).
export function setCollapsed(nodes, id, collapsed) {
  const i = indexOf(nodes, id);
  if (i < 0 || !hasChildren(nodes, i) || nodes[i].collapsed === collapsed) return null;
  return { nodes: put(nodes, i, { collapsed }) };
}

// The node and its subtree go (a sent one too: tidying up). A deeper node right after is lifted so depth still steps up by
// at most one.
export function remove(nodes, id) {
  const i = indexOf(nodes, id);
  if (i < 0) return null;
  const out = [...nodes.slice(0, i), ...nodes.slice(subtreeEnd(nodes, i))];
  const at = i < out.length && i > 0 ? Math.min(out[i].depth, out[i - 1].depth + 1) : 0;
  if (i < out.length && out[i].depth > at) { const e = subtreeEnd(out, i); out.splice(i, e - i, ...shift(out.slice(i, e), at - out[i].depth)); }
  return { nodes: out };
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────────
export const queuedCount = (nodes) => (nodes ?? []).filter((n) => n.queued && !n.promoted).length;

// Inline thread references, #tmx..., each once, in order.
const REF_RE = /(^|[^\w#])#(tmx[a-z0-9]{3,40})(?![\w-])/gi;
export const threadRefs = (text) => [...new Set([...String(text ?? "").matchAll(REF_RE)].map((m) => m[2]))];

// A reference's live chip, from the panel's threads: Blocked (a question waits), Live (a worker is on it), Unverified,
// Verified. tone names the color; a thread the feed does not hold is "missing".
export const REF_LABEL = { blocked: "Blocked", live: "Live", unverified: "Unverified", verified: "Verified", missing: "Not found" };
export function refChip(id, threads) {
  const t = (threads ?? []).find((x) => x.thread === id);
  const tone = !t ? "missing" : isPending(t) ? "blocked" : threadState(t);
  return { thread: id, tone, label: REF_LABEL[tone], repo: t?.repo ?? null };
}
export const refChips = (text, threads) => threadRefs(text).map((id) => refChip(id, threads));

// What a handoff carries: "1 node + 3 sub-items".
export function contextCount(nodes, id) {
  const i = indexOf(nodes, id);
  if (i < 0) return "";
  const sub = nodes.slice(i + 1, subtreeEnd(nodes, i)).filter((n) => n.text.trim()).length;
  return "1 node" + (sub ? " + " + sub + " sub-item" + (sub === 1 ? "" : "s") : "");
}

// The outline the tab shows (and where Send points first): the panel's scope, else the active workspace's repo, else the
// first repo the feed holds.
export const outlineRepo = ({ scope = null, workspace = null, repos = [] } = {}) => scope || workspace || repos[0] || null;

// What a failed handoff says.
export function promoteError(message, repo) {
  const m = String(message ?? "");
  if (/no live lead/i.test(m)) return "No live Lead for " + repo;
  if (/not a live lead/i.test(m)) return "That Lead is no longer live for " + repo;
  return m || "Send failed";
}

// ── Sync ────────────────────────────────────────────────────────────────────────────────────────────────────────
// A save sends structure, text and folds; the marks are the server's.
export const toSave = (nodes) => nodes.map(({ id, text, depth, collapsed }) => ({ id, text, depth, collapsed }));
export const fromServer = (nodes) => (nodes ?? []).map((n) => ({ ...blank(n.id, n.depth), ...n, collapsed: Boolean(n.collapsed), queued: n.queued ?? null, promoted: n.promoted ?? null }));

const sameMark = (a, b) => a === b || (Boolean(a) && Boolean(b) && JSON.stringify(a) === JSON.stringify(b));
// The server owns the queued and promoted marks and a sent node's text (a background pull or the web page may have sent a
// node): for every node both sides hold, the server's win, and a node that just went out folds the way the server folded
// it. Everything else (text of active nodes, structure) stays local. Same array back when nothing changes.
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

// ── Transport ───────────────────────────────────────────────────────────────────────────────────────────────────
// Herdr's script host has no fetch: curl does the HTTP, its last output line the status code.
export function curlArgs(path, body = null, { base = OUTLINE_BASE, seconds = Math.floor(OUTLINE_READ_MS / 1000) - 1 } = {}) {
  return ["-sS", "--max-time", String(seconds), "-w", "\n%{http_code}",
    ...(body === null ? [] : ["-H", "content-type: application/json", "--data-binary", JSON.stringify(body)]), base + path];
}
// { ok, json } or { ok: false, down, error }: down when curl reached no server (start loomr serve).
export function readCurl(r) {
  if (!r || r.code !== 0) {
    const down = r?.code === 7 || r?.code === 28 || r?.code == null;
    return { ok: false, down, error: down ? "loomr serve is not reachable" : firstLine(r.stderr || r.stdout) || "curl exit " + r.code };
  }
  const out = String(r.stdout ?? ""), cut = out.lastIndexOf("\n"), status = Number(out.slice(cut + 1)), text = cut < 0 ? "" : out.slice(0, cut);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (status >= 200 && status < 300 && json?.ok !== false && json) return { ok: true, json };
  return { ok: false, down: false, error: json?.error ?? "HTTP " + (status || "?") };
}
const runCurl = async (exec, path, body, base = OUTLINE_BASE) => {
  try { return readCurl(await exec("curl", curlArgs(path, body, { base }), { timeout: OUTLINE_READ_MS })); }
  catch (e) { return { ok: false, down: true, error: firstLine(e?.message ?? e) || "curl failed" }; }
};

// A repo's outline, from loomr serve; when serve is down, from the CLI (read-only: writes need serve's lock and marks).
// { ok, nodes, rev, via: "serve"|"cli" } or { ok: false, error }.
export async function readOutlineVia(exec, bin, repo, { base } = {}) {
  const r = await runCurl(exec, "/api/outline?repo=" + encodeURIComponent(repo), null, base);
  if (r.ok) return { ok: true, nodes: fromServer(r.json.nodes), rev: r.json.rev ?? null, via: "serve" };
  if (!r.down) return { ok: false, error: r.error };
  try {
    const c = await exec(bin, ["outline", "read", "--repo", repo, "--json"], { timeout: OUTLINE_READ_MS });
    if (c?.code !== 0) return { ok: false, error: firstLine(c?.stderr || c?.stdout) || "loomr outline exit " + c?.code };
    const j = JSON.parse(c.stdout);
    return { ok: true, nodes: fromServer(j.nodes), rev: j.rev ?? null, via: "cli" };
  } catch (e) { return { ok: false, error: firstLine(e?.message ?? e) || "loomr outline failed" }; }
}

// POST /api/outline/save { repo, nodes }. { ok, nodes } (the server's, marks included) or { ok: false, error }.
export async function saveOutlineVia(exec, repo, nodes, { base } = {}) {
  const body = { repo, nodes: toSave(nodes) };
  if (JSON.stringify(body).length > SAVE_ARG_MAX) return { ok: false, error: "outline too large to save from the panel; edit it on the web page" };
  const r = await runCurl(exec, "/api/outline/save", body, base);
  return r.ok ? { ok: true, nodes: fromServer(r.json.nodes), rev: r.json.rev ?? null } : r;
}

// POST /api/outline/promote { repo (the outline), nodeId, targetRepo (whose Lead; null: the outline's own), includeAncestors,
// mode: now|queue|cancel_queue }.
export async function promoteVia(exec, { repo, nodeId, targetRepo = null, includeAncestors = true, mode = "now" }, { base } = {}) {
  const r = await runCurl(exec, "/api/outline/promote", { repo, nodeId, targetRepo, includeAncestors, mode }, base);
  return r.ok ? { ok: true, nodes: fromServer(r.json.nodes), node: r.json.node ?? null, delivered: r.json.delivered ?? null, alreadyPromoted: Boolean(r.json.alreadyPromoted) } : r;
}
