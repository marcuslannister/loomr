// The right panel's Outline tab: the pure tree helpers (mods/spec01-panel/outline.js), the tab's sync and Send flow against a
// fake loomr serve (one outline per repo), the switch between workspaces, the three-tab header on every skin, the transport
// against a real loomr serve, and herdr-app check across the skins.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as O from "../mods/spec01-panel/outline.js";
import { serve } from "../cli/serve.js";
import { SKINS } from "../mods/spec01-kit/skins.js";
import { fake, log, reset } from "./loomr/stub/herdr.mjs";
import { byId, textOf } from "./loomr/stub/ui.mjs";
import { fakeCx } from "./loomr/fake-cx.mjs";

// The mod imports its kit as ./kit (install links it there): a temp copy with the kit in place, as tests/panel.test.mjs does.
let modDir, OutlineTab, Spec01Panel, INK;
beforeAll(async () => {
  const root = new URL("../", import.meta.url).pathname;
  modDir = await mkdtemp(join(tmpdir(), "spec01-outline-"));
  cpSync(join(root, "mods/spec01-panel"), modDir, { recursive: true, filter: (p) => !p.includes("/kit") });
  cpSync(join(root, "mods/spec01-kit"), join(modDir, "kit"), { recursive: true });
  ({ OutlineTab } = await import(join(modDir, "outline-tab.js")));
  ({ default: Spec01Panel } = await import(join(modDir, "main.js")));
  ({ INK } = await import(join(modDir, "kit/tokens.js")));
});
afterAll(() => rm(modDir, { recursive: true, force: true }));

const node = (id, depth, text = id, more = {}) => ({ id, text, depth, collapsed: false, queued: null, promoted: null, ...more });
const sentMark = { repo: "loomr", terminal: "t1", sentAt: "2026-12-16T00:00:00.000Z", mode: "now" };
const queuedMark = { repo: "loomr", queuedAt: "2026-12-16T00:00:00.000Z", includeAncestors: true };
const shape = (nodes) => nodes.map((n) => n.id + ":" + n.depth).join(" ");
// a
//   b
//     c
//   d
// e
const tree = () => [node("a", 0), node("b", 1), node("c", 2), node("d", 1), node("e", 0)];
const snap = (thread, status, extra = {}) => ({ thread, status, repo: "loomr", title: thread, updated: "2026-12-16T00:00:00Z", events: 1, terminal: null, needs: [], needs_open: [], verified: String(status).startsWith("VERIFIED"), ...extra });

test("indent takes the subtree under the sibling above; outdent brings it out after the parent's subtree", () => {
  expect(shape(O.indent(tree(), "d").nodes)).toBe("a:0 b:1 c:2 d:2 e:0");
  expect(shape(O.indent(tree(), "e").nodes)).toBe("a:0 b:1 c:2 d:1 e:1");
  expect(O.indent(tree(), "a")).toBeNull();                 // no sibling above
  expect(O.indent(tree(), "b")).toBeNull();                 // first child
  const folded = tree().map((n) => (n.id === "a" ? { ...n, collapsed: true } : n));
  expect(O.indent(folded, "e").nodes[0].collapsed).toBe(false);   // the new parent opens
  // b carries c out with it; d stays with a.
  expect(shape(O.outdent(tree(), "b").nodes)).toBe("a:0 d:1 b:0 c:1 e:0");
  expect(O.outdent(tree(), "a")).toBeNull();
  // Hoisted into a: its first level is the floor.
  expect(O.outdent(tree(), "b", { floor: O.floorOf(tree(), "a") })).toBeNull();
  expect(shape(O.outdent(tree(), "c", { floor: O.floorOf(tree(), "a") }).nodes)).toBe("a:0 b:1 c:1 d:1 e:0");
});

test("a promoted node is read-only: no text edit, no indent or outdent; it still folds and deletes", () => {
  const nodes = tree().map((n) => (n.id === "b" || n.id === "c" ? { ...n, promoted: sentMark } : n));
  expect(O.editable(nodes[1])).toBe(false);
  expect(O.editable(nodes[3])).toBe(true);
  expect(O.setText(nodes, "b", "forged")).toBeNull();
  expect(O.indent(nodes, "b")).toBeNull();
  expect(O.outdent(nodes, "b")).toBeNull();
  expect(O.outdent(nodes, "c")).toBeNull();
  expect(O.setCollapsed(nodes, "b", true).nodes[1].collapsed).toBe(true);
  expect(shape(O.remove(nodes, "b").nodes)).toBe("a:0 d:1 e:0");
  // An unsent node next to it still edits.
  expect(O.setText(nodes, "d", "  new\ntext ").nodes[3].text).toBe("new text");
  expect(O.setText(nodes, "d", "d")).toBeNull();
});

test("remove takes the subtree and lifts a deeper node so depth steps up by at most one", () => {
  expect(shape(O.remove(tree(), "a").nodes)).toBe("e:0");
  expect(shape(O.remove([node("a", 0), node("b", 1), node("c", 2)], "b").nodes)).toBe("a:0");
  expect(shape(O.remove([node("x", 0), node("y", 0), node("z", 1)], "x").nodes)).toBe("y:0 z:1");
  expect(O.remove(tree(), "nope")).toBeNull();
});

test("hoist: visible rows are the root's subtree from depth 0, breadcrumbs walk back up, a gone root drops the hoist", () => {
  const nodes = tree();
  expect(O.visibleRows(nodes, "a").map((r) => r.node.id + ":" + r.depth)).toEqual(["b:0", "c:1", "d:0"]);
  expect(O.visibleRows(nodes, "b").map((r) => r.node.id)).toEqual(["c"]);
  expect(O.breadcrumbs(nodes, "c")).toEqual([{ id: null, label: "Outline" }, { id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
  expect(O.breadcrumbs(nodes, null)).toEqual([]);
  expect(O.breadcrumbs([node("x", 0, "")], "x").at(-1).label).toBe("Untitled");
  expect(O.breadcrumbs([node("x", 0, "y".repeat(60))], "x").at(-1).label.length).toBe(28);
  expect(O.liveRoot(nodes, "b")).toBe("b");
  expect(O.liveRoot(nodes, "gone")).toBeNull();
  const folded = nodes.map((n) => (n.id === "b" ? { ...n, collapsed: true } : n));
  expect(O.visibleRows(folded).map((r) => r.node.id)).toEqual(["a", "b", "d", "e"]);
});

test("quick capture appends a root node, or the last child of the hoisted node (which opens)", () => {
  expect(shape(O.addNode(tree(), null, "n", "idea").nodes)).toBe("a:0 b:1 c:2 d:1 e:0 n:0");
  const folded = tree().map((n) => (n.id === "b" ? { ...n, collapsed: true } : n));
  const under = O.addNode(folded, "b", "n", " idea ").nodes;
  expect(shape(under)).toBe("a:0 b:1 c:2 n:2 d:1 e:0");
  expect(under[1].collapsed).toBe(false);
  expect(under[3].text).toBe("idea");
  expect(O.addNode(tree(), null, "n", "   ")).toBeNull();
  expect(O.NODE_ID_RE.test(O.newId())).toBe(true);
});

test("#tmx references: each once, in order, with a live chip from the panel's threads", () => {
  expect(O.threadRefs("see #tmxabc12 and #tmxdef34, again #tmxabc12; not a#tmxzzz99 nor ##tmxyyy11")).toEqual(["tmxabc12", "tmxdef34"]);
  expect(O.threadRefs("no refs")).toEqual([]);
  const threads = [snap("tmxlive1", "LIVE:t1", { terminal_status: "working" }), snap("tmxblk1", "BLOCKED:needs_input"), snap("tmxunv1", "OPEN"), snap("tmxver1", "VERIFIED:abc")];
  expect(O.refChips("#tmxlive1 #tmxblk1 #tmxunv1 #tmxver1 #tmxgone1", threads).map((c) => [c.thread, c.tone, c.label])).toEqual([
    ["tmxlive1", "live", "Live"], ["tmxblk1", "blocked", "Blocked"], ["tmxunv1", "unverified", "Unverified"], ["tmxver1", "verified", "Verified"], ["tmxgone1", "missing", "Not found"],
  ]);
});

test("queued count: unpromoted queued nodes only", () => {
  expect(O.queuedCount([node("a", 0, "a", { queued: queuedMark }), node("b", 0, "b", { queued: queuedMark, promoted: sentMark }), node("c", 0)])).toBe(1);
  expect(O.queuedCount(null)).toBe(0);
});

test("the server's marks win on a read; local text and structure stay; a save sends no marks", () => {
  const local = [node("a", 0, "mine"), node("b", 0, "draft")];
  const server = [node("a", 0, "theirs", { queued: queuedMark }), node("b", 0, "sent text", { promoted: sentMark, collapsed: true })];
  const out = O.adoptMarks(local, server);
  expect(out.map((n) => [n.text, n.queued?.repo ?? null, n.promoted?.repo ?? null, n.collapsed])).toEqual([["mine", "loomr", null, false], ["sent text", null, "loomr", true]]);
  expect(O.adoptMarks(out, server)).toBe(out);
  expect(O.toSave(out)).toEqual([{ id: "a", text: "mine", depth: 0, collapsed: false }, { id: "b", text: "sent text", depth: 0, collapsed: true }]);
  expect(O.contextCount(tree(), "a")).toBe("1 node + 3 sub-items");
  expect(O.contextCount(tree(), "c")).toBe("1 node");
  expect(O.outlineRepo({ scope: "s", workspace: "w", repos: ["r"] })).toBe("s");
  expect(O.outlineRepo({ scope: null, workspace: "w", repos: ["r"] })).toBe("w");
  expect(O.outlineRepo({ repos: ["r"] })).toBe("r");
  expect(O.outlineRepo({ scope: "", workspace: null, repos: [] })).toBeNull();
  expect(O.promoteError("no live lead for repo x", "x")).toBe("No live Lead for x");
});

test("state dir changes: the outlines dir and anything in it (a repo's file, its temp file, the lock), the snooze map, the feed", () => {
  const d = "/h/loomr/.state/";
  expect(O.outlinesDir("/h")).toBe("/h/loomr/.state/outlines");
  expect(O.stateChange([d + "outlines"])).toEqual({ outline: true, snooze: false, feed: false });
  expect(O.stateChange([d + "outlines/alpha.md"])).toEqual({ outline: true, snooze: false, feed: false });
  expect(O.stateChange([d + "outlines/alpha.md.123.abc.tmp", d + "outlines/.lock"])).toEqual({ outline: true, snooze: false, feed: false });
  expect(O.stateChange([d + "snooze.json", d + "feed-v2.jsonl"])).toEqual({ outline: false, snooze: true, feed: true });
  // The old single outline file is no outline any more.
  expect(O.stateChange([d + "outline.md"])).toEqual({ outline: false, snooze: false, feed: true });
});

// A fake loomr serve behind the stub's exec, one outline per repo (state.nodes is loomr's): curl hits these routes, the CLI
// read is the fallback. reads, saves and promotes log which repo each was for.
function fakeServe({ up = true, promote = null } = {}) {
  const state = {
    outlines: { loomr: [node("a", 0, "first"), node("b", 1, "child")] }, reads: [], saves: [], savedTo: [], promotes: [], up,
    get nodes() { return this.outlines.loomr ?? []; }, set nodes(v) { this.outlines.loomr = v; },
  };
  const reply = (status, body) => ({ code: 0, stdout: JSON.stringify(body) + "\n" + status, stderr: "" });
  const repoOk = (r) => typeof r === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(r);
  fake.exec = (cmd, args) => {
    if (cmd !== "curl") {
      if (args[0] !== "outline") return { code: 0, stdout: "[]", stderr: "" };
      const repo = args[args.indexOf("--repo") + 1];
      return { code: 0, stdout: JSON.stringify({ repo, nodes: state.outlines[repo] ?? [], rev: "cli" }), stderr: "" };
    }
    if (!state.up) return { code: 7, stdout: "", stderr: "curl: (7) Failed to connect" };
    const url = new URL(args.at(-1)), body = args.includes("--data-binary") ? JSON.parse(args[args.indexOf("--data-binary") + 1]) : null;
    const repo = body ? body.repo : url.searchParams.get("repo");
    if (!repoOk(repo)) return reply(400, { ok: false, error: "repo must match" });
    const nodes = state.outlines[repo] ?? [];
    if (url.pathname === "/api/outline") { state.reads.push(repo); return reply(200, { ok: true, repo, nodes, rev: "r" }); }
    if (url.pathname === "/api/outline/save") {
      state.saves.push(body.nodes); state.savedTo.push(repo);
      const held = new Map(nodes.map((n) => [n.id, n]));
      state.outlines[repo] = body.nodes.map((n) => { const h = held.get(n.id); return h?.promoted ? { ...n, text: h.text, queued: null, promoted: h.promoted } : { ...n, queued: h?.queued ?? null, promoted: null }; });
      return reply(200, { ok: true, repo, nodes: state.outlines[repo], rev: "r" + state.saves.length });
    }
    if (url.pathname === "/api/outline/promote") {
      state.promotes.push(body);
      if (promote) return promote(body, state, reply);
      const to = body.targetRepo ?? repo, i = nodes.findIndex((n) => n.id === body.nodeId), end = O.subtreeEnd(nodes, i);
      if (body.mode === "now") state.outlines[repo] = nodes.map((n, k) => (k < i || k >= end ? n : { ...n, queued: null, promoted: { ...sentMark, repo: to }, collapsed: k === i ? true : n.collapsed }));
      else state.outlines[repo] = nodes.map((n) => (n.id === body.nodeId ? { ...n, queued: body.mode === "queue" ? { ...queuedMark, repo: to } : null } : n));
      return reply(200, { ok: true, repo, nodes: state.outlines[repo], rev: "p", node: state.outlines[repo][i], ...(body.mode === "now" ? { delivered: { repo: to, terminal: "t1", via: "lead" } } : {}) });
    }
    return reply(404, { ok: false, error: "not found" });
  };
  return state;
}
const host = (threads = []) => ({ threads, repo: null, toasts: [], opened: [], bin: () => "/h/loomr/bin/loomr", workspaceRepo: () => "loomr",
  toast(ok, text) { this.toasts.push([ok, text]); }, toneColor: (t) => "#" + t, openThread(id) { this.opened.push(id); }, empty: (t) => t });
async function openTab(h = host()) {
  const cx = { ...fakeCx(), stop_propagation() {} }, tab = new OutlineTab(h, cx);
  await cx.settle();
  return { tab, cx, h, click: async (id) => { const el = byId(tab.body(), id); expect(el).not.toBeNull(); el._h.on_click({}, cx); await cx.settle(); } };
}

test("the tab reads through loomr serve after the constructor's turn, never in it", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  const cx = fakeCx(), tab = new OutlineTab(host(), cx);
  expect(log.exec.length).toBe(0);
  expect(tab.nodes).toBeNull();
  await cx.settle();
  expect(log.exec[0][0]).toBe("curl");
  expect(log.exec[0][1].at(-1)).toBe(O.OUTLINE_BASE + "/api/outline?repo=loomr");
  expect(tab.repo).toBe("loomr");
  expect(tab.nodes.map((n) => n.text)).toEqual(state.nodes.map((n) => n.text));
  expect(tab.readOnly()).toBe(false);
});

test("with serve down the tab reads through the CLI and turns read-only: no capture, no row controls", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  fakeServe({ up: false });
  const { tab } = await openTab();
  expect(log.exec.map((c) => c[0])).toEqual(["curl", "/h/loomr/bin/loomr"]);
  expect(log.exec[1][1]).toEqual(["outline", "read", "--repo", "loomr", "--json"]);
  expect(tab.readOnly()).toBe(true);
  tab.hover = "a";
  const body = tab.body();
  expect(textOf(byId(body, "outline-status"))).toContain("Read-only");
  expect(byId(body, "oin-a")).toBeNull();
  expect(byId(body, "otext-a")._h.on_click).toBeUndefined();
});

test("capture, inline edit, indent and delete save through /api/outline/save, marks never sent", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  const { tab, cx, click } = await openTab();
  tab.addInput.set_value("third idea"); tab.addInput._h.submit({}, cx); await cx.settle();
  expect(tab.addInput.value()).toBe("");
  expect(state.saves.at(-1).map((n) => n.text)).toEqual(["first", "child", "third idea"]);
  expect(state.savedTo.at(-1)).toBe("loomr");
  for (const n of state.saves.at(-1)) expect(Object.keys(n).sort()).toEqual(["collapsed", "depth", "id", "text"]);
  const id = tab.nodes[2].id;
  await click("otext-" + id);
  expect(tab.editing).toBe(id);
  expect(byId(tab.body(), "oedit-" + id)).not.toBeNull();
  tab.editInput.set_value("third, renamed"); tab.editInput._h.submit({}, cx); await cx.settle();
  expect(tab.editing).toBeNull();
  expect(state.nodes[2].text).toBe("third, renamed");
  // Esc drops the edit.
  await click("otext-a");
  tab.editInput.set_value("dropped");
  byId(tab.body(), "oedit-a")._h["on_action:spec01_outline_edit_cancel"]({}, cx); await cx.settle();
  expect(tab.find("a").text).toBe("first");
  tab.hover = id;
  await click("oin-" + id);
  expect(shape(state.nodes)).toBe("a:0 b:1 " + id + ":1");
  tab.hover = "a";
  await click("odel-a");
  expect(state.nodes).toEqual([]);
});

test("Send now strikes the item only from the server's answer; a failed send leaves no strikethrough and says why", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  let fail = true;
  const state = fakeServe({ promote: (body, st, reply) => (fail ? reply(409, { ok: false, error: "no live lead for repo loomr" }) : null) });
  const { tab, cx, h, click } = await openTab(host([snap("tmxx1", "OPEN", { repo: "loomr" }), snap("tmxx2", "OPEN", { repo: "web" })]));
  tab.hover = "b";
  await click("osendkey-b");
  expect(tab.send).toEqual({ id: "b", repo: "loomr", withParents: true, busy: null, error: null });
  const drawer = byId(tab.body(), "osend-b");
  expect(textOf(drawer)).toContain("Include parent context");
  expect(textOf(drawer)).toContain("1 node");
  await click("osend-repo-web");
  await click("osend-parents");
  expect([tab.send.repo, tab.send.withParents]).toEqual(["web", false]);
  await click("osend-now");
  expect(state.promotes.at(-1)).toEqual({ repo: "loomr", nodeId: "b", targetRepo: "web", includeAncestors: false, mode: "now" });
  expect(tab.find("b").promoted).toBeNull();
  expect(tab.send.error).toBe("No live Lead for web");
  expect(h.toasts.at(-1)).toEqual([false, "No live Lead for web"]);
  // Now the Lead is there.
  fail = false;
  state.promotes.length = 0;
  const ok = fakeServe();
  ok.nodes = state.nodes;
  await click("osend-now");
  expect(ok.promotes.at(-1).mode).toBe("now");
  expect(tab.find("b").promoted.repo).toBe("web");
  expect(tab.send).toBeNull();
  const body = tab.body(), text = byId(body, "otext-b");
  expect("line_through" in text._a).toBe(true);
  expect(text._h.on_click).toBeUndefined();
  expect(textOf(byId(body, "osent-b"))).toBe("Sent · web");
  tab.hover = "b";
  const hot = tab.body();
  expect([byId(hot, "oin-b"), byId(hot, "oout-b"), byId(hot, "osendkey-b")]).toEqual([null, null, null]);
  expect(byId(hot, "odel-b")).not.toBeNull();
});

test("Queue for idle shows a Queued pill with a one-click cancel, and the count follows", async () => {
  reset(); Object.assign(INK, SKINS.spec01);
  const state = fakeServe();
  const { tab, click } = await openTab();
  tab.hover = "a";
  await click("osendkey-a");
  expect(tab.send.withParents).toBe(false);
  expect(textOf(byId(tab.body(), "osend-a"))).not.toContain("Include parent context");
  await click("osend-queue");
  expect(state.promotes.at(-1)).toMatchObject({ repo: "loomr", nodeId: "a", targetRepo: "loomr", mode: "queue" });
  expect(tab.queued()).toBe(1);
  expect(textOf(byId(tab.body(), "oqueued-a"))).toContain("Queued · loomr");
  await click("ocancel-a");
  expect(state.promotes.at(-1)).toMatchObject({ repo: "loomr", nodeId: "a", targetRepo: "loomr", mode: "cancel_queue" });
  expect(tab.queued()).toBe(0);
});

test("hoist: a bullet focuses its subtree, the breadcrumb jumps back, capture lands under the root", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  const { tab, cx, click } = await openTab();
  await click("obullet-a");
  expect(tab.root).toBe("a");
  expect(byId(tab.body(), "orow-a")).toBeNull();
  expect(textOf(byId(tab.body(), "outline-crumbs"))).toBe("Outline › first");
  tab.addInput.set_value("under a"); tab.addInput._h.submit({}, cx); await cx.settle();
  expect(shape(state.nodes).split(" ").slice(0, 2)).toEqual(["a:0", "b:1"]);
  expect(state.nodes.at(-1)).toMatchObject({ text: "under a", depth: 1 });
  await click("crumb-top");
  expect(tab.root).toBeNull();
});

test("one outline per workspace: a switch keeps the line being written in the outline it left, reads the new one, and Send defaults to it", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  state.outlines.beta = [node("x", 0, "beta's own")];
  const h = host([snap("tmxx1", "OPEN", { repo: "loomr" }), snap("tmxx2", "OPEN", { repo: "beta" })]);
  const { tab, cx, click } = await openTab(h);
  expect([tab.repo, tab.nodes.map((n) => n.text)]).toEqual(["loomr", ["first", "child"]]);
  expect(textOf(byId(tab.body(), "outline-repo"))).toBe("Outline · loomr");
  expect(tab.follow(cx)).toBe(false);                                   // nothing to switch
  // Half-way through a line in loomr, the scope moves to beta.
  await click("otext-a");
  tab.editInput.set_value("first, finished in time");
  tab.hover = "b";
  h.repo = "beta";
  expect(tab.follow(cx)).toBe(true);
  await cx.settle();
  expect([tab.repo, tab.editing, tab.hover, tab.send]).toEqual(["beta", null, null, null]);
  expect(state.outlines.loomr[0].text).toBe("first, finished in time");
  expect(state.savedTo).toEqual(["loomr"]);
  expect(state.reads.at(-1)).toBe("beta");
  expect(tab.nodes.map((n) => n.text)).toEqual(["beta's own"]);
  expect(textOf(byId(tab.body(), "outline-repo"))).toBe("Outline · beta");
  expect(byId(tab.body(), "otext-a")).toBeNull();
  // An edit here saves to beta alone; Send points at beta first, loomr still a choice.
  tab.addInput.set_value("beta idea"); tab.addInput._h.submit({}, cx); await cx.settle();
  expect([state.savedTo.at(-1), state.outlines.beta.map((n) => n.text), state.outlines.loomr.map((n) => n.text)]).toEqual(["beta", ["beta's own", "beta idea"], ["first, finished in time", "child"]]);
  tab.hover = "x";
  await click("osendkey-x");
  expect(tab.send.repo).toBe("beta");
  expect(tab.repos()).toEqual(["beta", "loomr"]);
  await click("osend-queue");
  expect(state.promotes.at(-1)).toMatchObject({ repo: "beta", nodeId: "x", targetRepo: "beta", mode: "queue" });
  // Back to loomr: what the tab held shows at once, and it reads again.
  const reads = state.reads.length;
  h.repo = null;                                                        // the active workspace: loomr
  expect(tab.follow(cx)).toBe(true);
  expect(tab.nodes.map((n) => n.text)).toEqual(["first, finished in time", "child"]);
  await cx.settle();
  expect(state.reads.length).toBe(reads + 1);
  expect(tab.queued()).toBe(0);
  // No workspace at all: nothing to read, an empty state that says why.
  h.workspaceRepo = () => null; h.threads = [];
  expect(tab.follow(cx)).toBe(true);
  await cx.settle();
  expect([tab.repo, tab.nodes]).toEqual([null, null]);
  const body = tab.body();
  expect(byId(body, "outline-repo")).toBeNull();
  expect(textOf(body)).toContain("No workspace yet");
});

test("a save still on its way when the tab switches lands in the outline it came from", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe(), serveExec = fake.exec;
  state.outlines.beta = [node("x", 0, "beta's own")];
  let letGo = null;
  fake.exec = (cmd, args) => (cmd === "curl" && args.at(-1).endsWith("/api/outline/save") && !letGo ? new Promise((r) => (letGo = () => r(serveExec(cmd, args)))) : serveExec(cmd, args));
  const h = host();
  const cx = { ...fakeCx(), stop_propagation() {} }, tab = new OutlineTab(h, cx);
  await cx.settle();
  tab.addInput.set_value("late"); tab.addInput._h.submit({}, cx);
  await new Promise((r) => setTimeout(r, 0));
  h.workspaceRepo = () => "beta";
  tab.follow(cx);
  await new Promise((r) => setTimeout(r, 0));
  letGo();
  await cx.settle();
  expect(state.outlines.loomr.map((n) => n.text)).toEqual(["first", "child", "late"]);
  expect([tab.repo, tab.nodes.map((n) => n.text)]).toEqual(["beta", ["beta's own"]]);
  h.workspaceRepo = () => "loomr";
  tab.follow(cx);
  expect(tab.nodes.map((n) => n.text)).toEqual(["first", "child", "late"]);
  expect(tab.pending()).toBe(false);
});

test("a #tmx chip shows the thread's live state and opens it", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  state.nodes = [node("a", 0, "follow #tmxlive1 and #tmxgone9")];
  const { tab, h, click } = await openTab(host([snap("tmxlive1", "LIVE:t1", { terminal_status: "working" })]));
  const chip = byId(tab.body(), "oref-tmxlive1");
  expect(textOf(chip)).toBe("tmxlive1 Live");
  expect(byId(tab.body(), "oref-tmxgone9")._h.on_click).toBeUndefined();
  await click("oref-tmxlive1");
  expect(h.opened).toEqual(["tmxlive1"]);
});

test("the header reads Inbox | Threads | Outline on every skin, Outline with the queued count, and the Outline tab draws", async () => {
  for (const name of Object.keys(SKINS)) {
    reset();
    fake.props = { skin: name };
    const state = fakeServe();
    state.nodes = [node("a", 0, "queued one", { queued: queuedMark }), node("b", 0)];
    const cx = { ...fakeCx(), stop_propagation() {} }, panel = new Spec01Panel();
    panel.init({}, cx);
    panel.repo = "loomr";
    await cx.settle();
    const view = panel.render();
    expect([byId(view, "ptab-pending"), byId(view, "ptab-stream"), byId(view, "ptab-outline")].every(Boolean)).toBe(true);
    expect(textOf(byId(view, "ptab-outline"))).toMatch(/Outline.*1/);
    byId(view, "ptab-outline")._h.on_click({}, cx);
    expect(panel.tab).toBe("outline");
    expect(byId(panel.render(), "outline-pane")).not.toBeNull();
  }
});

test("the panel's Outline follows its scope: a picked project switches at once, a scope set elsewhere on the next tick", async () => {
  reset(); Object.assign(INK, SKINS["linear-light"]);
  const state = fakeServe();
  state.outlines.beta = [node("x", 0, "beta's own")];
  const cx = { ...fakeCx(), stop_propagation() {} }, panel = new Spec01Panel();
  panel.init({}, cx);
  panel.repo = "loomr"; panel.tab = "outline";
  await cx.settle();
  expect([panel.outliner.repo, state.reads.at(-1)]).toEqual(["loomr", "loomr"]);
  expect(textOf(byId(panel.render(), "outline-repo"))).toBe("Outline · loomr");
  panel.pickScope("beta", cx);
  expect(panel.outliner.repo).toBe("beta");
  await cx.settle();
  expect(state.reads.at(-1)).toBe("beta");
  const view = panel.render();
  expect(textOf(byId(view, "outline-repo"))).toBe("Outline · beta");
  expect(textOf(byId(view, "outline-list"))).toContain("beta's own");
  expect(textOf(byId(view, "outline-list"))).not.toContain("first");
  panel.repo = "loomr";                                                 // as render() does on a space switch
  panel.tick(cx);
  await cx.settle();
  expect([panel.outliner.repo, panel.outliner.nodes.map((n) => n.text)]).toEqual(["loomr", ["first", "child"]]);
});

test("a #tmx chip click opens Threads with the thread unfolded, or the Inbox for a blocked one", async () => {
  reset();
  fakeServe();
  const cx = { ...fakeCx(), stop_propagation() {} }, panel = new Spec01Panel();
  panel.init({}, cx);
  await cx.settle();
  panel.threads = [snap("tmxv1", "VERIFIED:abc", { repo: "other" }), snap("tmxb1", "BLOCKED:needs_input")];
  panel.repo = "loomr"; panel.tab = "outline";
  panel.openThread("tmxv1", cx);
  expect([panel.tab, panel.repo, panel.openSections.has("verified"), panel.unfolded.has("tmxv1"), panel.expanded.has("tmxv1")]).toEqual(["stream", null, true, true, true]);
  panel.tab = "outline";
  panel.openThread("tmxb1", cx);
  expect(panel.tab).toBe("pending");
});

// The real loomr serve on a temp feed, the real curl: the panel's transport against the server's contract.
const realExec = async (cmd, args = []) => {
  const p = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};
test("against a real loomr serve, per repo: read, save (marks kept), queue, cancel, a refused send and a sent one; beta's outline never sees alpha's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spec01-outline-serve-")), file = join(dir, "feed-v2.jsonl");
  const sentTo = [], chat = { watch() {}, send: null };
  const hcExec = async () => ({ code: 0, stdout: "[]", stderr: "" });
  const s = serve({ port: 0, env: { FEED_FILE: file, FEED_AUTHOR: "t", LOOM_NO_NOTIFY: "1" }, exec: hcExec, chat, nudgeEveryMs: 0, notifyFlushMs: 0, outlineFlushMs: 0 });
  const base = "http://127.0.0.1:" + s.port, opt = { base };
  try {
    expect(await O.readOutlineVia(realExec, "/nonexistent/loomr", "alpha", opt)).toEqual({ ok: true, nodes: [], rev: "0", via: "serve" });
    // A repo the server refuses: no path out of the outlines dir.
    expect(await O.readOutlineVia(realExec, "/nonexistent/loomr", "../etc", opt)).toMatchObject({ ok: false });
    expect(await O.saveOutlineVia(realExec, "a/b", [node("p", 0, "x")], opt)).toMatchObject({ ok: false, down: false });
    const saved = await O.saveOutlineVia(realExec, "alpha", [node("p", 0, "parent"), node("k", 1, "kid #tmxabc12")], opt);
    expect(saved.ok).toBe(true);
    expect(saved.nodes.map((n) => [n.id, n.depth, n.text])).toEqual([["p", 0, "parent"], ["k", 1, "kid #tmxabc12"]]);
    // beta: an outline of its own, in a file of its own.
    const beta = await O.saveOutlineVia(realExec, "beta", [node("x", 0, "beta's own")], opt);
    expect(beta.nodes.map((n) => n.text)).toEqual(["beta's own"]);
    expect(existsSync(join(dir, "outlines", "alpha.md")) && existsSync(join(dir, "outlines", "beta.md"))).toBe(true);
    expect((await O.readOutlineVia(realExec, "/nonexistent/loomr", "alpha", opt)).nodes.map((n) => n.text)).toEqual(["parent", "kid #tmxabc12"]);
    const q = await O.promoteVia(realExec, { repo: "alpha", nodeId: "k", mode: "queue" }, opt);
    expect([q.ok, q.nodes[1].queued?.repo]).toEqual([true, "alpha"]);
    // A node of alpha's is not beta's to send.
    expect(await O.promoteVia(realExec, { repo: "beta", nodeId: "k", mode: "queue" }, opt)).toMatchObject({ ok: false, down: false });
    // A save from a stale copy (no marks) cannot clear the server's queue mark.
    const again = await O.saveOutlineVia(realExec, "alpha", [node("p", 0, "parent"), node("k", 1, "kid, renamed")], opt);
    expect([again.nodes[1].text, again.nodes[1].queued?.repo]).toEqual(["kid, renamed", "alpha"]);
    const c = await O.promoteVia(realExec, { repo: "alpha", nodeId: "k", mode: "cancel_queue" }, opt);
    expect(c.nodes[1].queued).toBeNull();
    const refused = await O.promoteVia(realExec, { repo: "alpha", nodeId: "k", mode: "now" }, opt);
    expect(refused).toMatchObject({ ok: false, down: false });
    expect(O.promoteError(refused.error, "alpha")).toBe("No live Lead for alpha");
    expect((await O.readOutlineVia(realExec, "/nonexistent/loomr", "alpha", opt)).nodes[1].promoted).toBeNull();
    chat.send = async (repo, text) => { sentTo.push([repo, text]); };
    // Sent from alpha's outline to beta's Lead: the strike is alpha's, the delivery beta's.
    const sent = await O.promoteVia(realExec, { repo: "alpha", nodeId: "k", targetRepo: "beta", includeAncestors: true, mode: "now" }, opt);
    expect(sent.ok).toBe(true);
    expect(sent.nodes[1].promoted).toMatchObject({ repo: "beta", mode: "now" });
    expect(sentTo.map(([r]) => r)).toEqual(["beta"]);
    expect(sentTo[0][1]).toContain("Under: parent");
    expect((await O.readOutlineVia(realExec, "/nonexistent/loomr", "beta", opt)).nodes.map((n) => [n.text, n.promoted])).toEqual([["beta's own", null]]);
    // The tombstone holds against a save that tries to rewrite it.
    const forged = await O.saveOutlineVia(realExec, "alpha", [node("p", 0, "parent"), node("k", 1, "forged")], opt);
    expect([forged.nodes[1].text, Boolean(forged.nodes[1].promoted)]).toEqual(["kid, renamed", true]);
  } finally {
    s.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
  // Nothing listens: the read says so (down), so the tab falls back to the CLI.
  const down = await O.readOutlineVia(realExec, "/nonexistent/loomr", "alpha", { base: "http://127.0.0.1:9" });
  expect(down.ok).toBe(false);
});

const herdrApp = Bun.which("herdr-app");
test.skipIf(!herdrApp)("herdr-app check materializes the Outline tab across the clean/dark/light/spec01 skins", async () => {
  const root = new URL("../", import.meta.url).pathname;
  const dir = await mkdtemp(join(tmpdir(), "spec01-outline-check-"));
  try {
    const harnessDir = join(dir, "harness"), panelDir = join(harnessDir, "panel");
    cpSync(join(root, "mods/spec01-panel"), panelDir, { recursive: true, filter: (p) => !p.includes("/kit") });
    mkdirSync(join(panelDir, "kit"), { recursive: true });
    cpSync(join(root, "mods/spec01-kit"), join(panelDir, "kit"), { recursive: true });
    writeFileSync(join(harnessDir, "main.js"), `
import { View } from "gpui-kit";
import { v_flex } from "gpui-base";
import Spec01Panel from "./panel/main.js";
import { INK } from "./panel/kit/tokens.js";
import { SKINS, inkOf } from "./panel/kit/skins.js";
import { skin } from "./skin.js";
const flock = { theme: { light: "flockbook-light", dark: "flockbook" } };
const fbLight = { background: "#ffffff", canvas: "#fafafa", chrome: "#ffffff", raised: "#f4f4f4", hover: "#efefef", selected: "#e9e9e9", border: "#d6d6d6", foreground: "#111111", muted: "#6b6b6b", dim: "#a3a3a3", accent: "#111111", working: "#6b6b6b", done: "#111111", blocked: "#111111" };
const fbDark = { background: "#202020", canvas: "#202020", chrome: "#1c1c1c", raised: "#262626", hover: "#2e2e2e", selected: "#383838", border: "#363636", foreground: "#ededed", muted: "#9a9a9a", dim: "#707070", accent: "#ededed", working: "#9a9a9a", done: "#ededed", blocked: "#ededed" };
const now = new Date().toISOString();
const sent = { repo: "loomr", terminal: "t1", sentAt: now, mode: "now" }, queued = { repo: "loomr", queuedAt: now, includeAncestors: true };
const n = (id, depth, text, more = {}) => ({ id, text, depth, collapsed: false, queued: null, promoted: null, ...more });
const nodes = [
  n("a", 0, "Ship the desktop Outline tab with a long line that wraps across the narrow right panel to check line height"),
  n("b", 1, "Track #tmxlive1 and #tmxblk1 and #tmxgone9"),
  n("c", 2, "Queued for the idle pull", { queued }),
  n("d", 1, "Already handed to the Lead", { promoted: sent, collapsed: false }),
  n("e", 2, "A sent child", { promoted: sent }),
  n("f", 0, "Folded parent", { collapsed: true }),
  n("g", 1, "hidden child"),
  n("h", 0, ""),
];
const th = (thread, status, extra = {}) => ({ thread, status, repo: "loomr", title: thread, updated: now, events: 1, terminal: null, needs: [], needs_open: [], children: [], parent_thread: null, verified: false, retired: null, artifacts: [], ...extra });
const threads = [th("tmxlive1", "LIVE:t1", { terminal: "t1", terminal_status: "working" }), th("tmxblk1", "BLOCKED:needs_input", { blocked_kind: "needs_input" }), th("tmxv1", "VERIFIED:abc", { verified: true })];
export default class Harness extends View {
  init(props, cx) {
    this.panel = new Spec01Panel();
    this.panel.init(props, cx);
    Object.assign(this.panel, { loaded: true, threads, repo: "loomr", tab: "outline" });
    this.panel.outliner.follow(cx);
    Object.assign(this.panel.outliner, { nodes, via: "serve", hover: "b", send: { id: "b", repo: "loomr", withParents: true, busy: null, error: "No live Lead for loomr" } });
  }
  render() {
    const out = v_flex(), o = this.panel.outliner;
    for (const s of [inkOf(flock, "linear-light", fbLight), inkOf(flock, "linear-light", fbDark), SKINS["linear-light"], SKINS["linear-dark"], SKINS.spec01].slice(skin, skin + 1)) {
      Object.assign(INK, s);
      o.root = null; o.saveError = null; o.via = "serve";
      out.child(this.panel.body(Date.now(), threads));
      o.root = "a"; o.hover = "d";
      out.child(this.panel.body(Date.now(), threads));
      o.root = null; o.via = "cli"; o.hover = "c";
      out.child(this.panel.body(Date.now(), threads));
      o.via = "serve"; o.saveError = "Not saved · loomr serve is not reachable"; o.hover = "b";
    }
    return out;
  }
}
`);
    for (let skin = 0; skin < 5; skin++) {
      writeFileSync(join(harnessDir, "skin.js"), "export const skin = " + skin + ";\n");
      const full = Bun.spawnSync([herdrApp, "check", harnessDir], { stdout: "pipe", stderr: "pipe" });
      expect(["skin " + skin, full.exitCode, full.stdout.toString() + full.stderr.toString()]).toEqual(["skin " + skin, 0, expect.any(String)]);
    }
    const direct = Bun.spawnSync([herdrApp, "check", panelDir], { stdout: "pipe", stderr: "pipe" });
    expect([direct.exitCode, direct.stdout.toString() + direct.stderr.toString()]).toEqual([0, expect.any(String)]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
