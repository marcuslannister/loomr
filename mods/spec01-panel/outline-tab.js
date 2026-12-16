// The Outline tab of the right panel: the active workspace's outline, the same one the web page edits
// (<feed dir>/outlines/<repo>.md), read and written only through loomr serve (/api/outline?repo=, /api/outline/save,
// /api/outline/promote), so the outline lock, the code-owned strikethrough and the idle pull queue are the server's, exactly
// as on the web. The tab follows the panel's scope (else the active space's repo, else the first repo): a switch saves what
// the outline left behind still holds and reads the new one. With serve down the tab reads through the CLI and turns
// read-only. The tree logic is outline.js; this file holds the state and draws it.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, checking } from "herdr";
import { INK, alpha, hwGroove } from "./kit/tokens.js";
import { clip, threadRepos } from "./panel.js";
import * as O from "./outline.js";

const CONTEXT = "Spec01OutlineEdit", CANCEL = "spec01_outline_edit_cancel";
let bound = false;
function bindCancel(cx) {
  if (bound || typeof cx?.bind_keys !== "function") return;
  try { cx.bind_keys([{ keystroke: "escape", action: CANCEL, context: CONTEXT + " > Input" }]); bound = true; }
  catch { /* no Esc: Enter and leaving the field still save */ }
}

const INDENT = 18, EDIT_SETTLE_MS = 300;
const stop = (fn) => (_e, cx) => { cx.stop_propagation?.(); fn(cx); };
const stopOnly = (_e, cx) => cx.stop_propagation?.();
const txt = (t, sz = 11.5, c = INK.dim) => div().flex_none().text_size(sz).text_color(c).child(t);
const flexCenter = () => div().flex_none().flex().items_center().justify_center();
const softFill = () => (INK.surfaceSubtle === INK.chrome ? INK.surface : INK.surfaceSubtle);
const subtleRule = () => alpha(INK.hair, "70");
const hairline = (el) => el.when(INK.surfaceSubtle === INK.chrome, (x) => x.border(1).border_color(subtleRule()));

// One workspace's outline as the tab holds it, with its own sync state, so a read or a save still on its way when the tab
// switches lands in the outline it belongs to. repo null: no workspace yet (nothing to read or write).
class Sheet {
  constructor(repo) {
    this.repo = repo;
    this.nodes = null; this.via = null; this.error = null; this.saveError = null; this.root = null;
    // seq: edits; saves: saves started. A read that raced either is stale: it lends its marks and nothing else.
    this.dirty = false; this.seq = 0; this.saves = 0; this.inflight = null; this.retrying = false;
    // One read at a time; one out for OUTLINE_READ_MS no longer counts, and its late answer is dropped.
    this.busy = 0; this.again = false; this.lastRead = 0;
  }
  pending() { return this.dirty || Boolean(this.inflight); }
  mark() { return this.seq + ":" + this.saves; }
}

export class OutlineTab {
  // host: the panel (its threads, scope, active workspace, receipt line, tone colors and Threads tab).
  constructor(host, cx) {
    this.host = host;
    // sheets: every repo's outline the tab has shown; sheet: the one on screen.
    this.sheets = new Map(); this.sheet = new Sheet(null);
    this.hover = null; this.editing = null; this.editAt = 0; this.send = null;
    this.addInput = InputState.new({ placeholder: "Add an idea…" });
    this.addInput.on("change", (_e, cx) => cx.notify());
    this.addInput.on("submit", (_e, cx) => this.capture(cx));
    this.editInput = InputState.new({});
    this.editInput.on("submit", (_e, cx) => this.endEdit(true, cx));
    // The click that opened a row's field may blur the one it replaced: a blur that soon after keeps the new field open.
    this.editInput.on("blur", (_e, cx) => { if (this.editing && Date.now() - this.editAt < EDIT_SETTLE_MS) this.editInput.focus(); else this.endEdit(true, cx); });
    bindCancel(cx);
    // Never exec in the constructor's turn: a layout switch that builds the panel must not wait on curl.
    if (!checking()) cx.timer.after(0, (cx) => this.follow(cx));
  }

  // The sheet on screen, field by field (what draws and edits reads these).
  get repo() { return this.sheet.repo; }
  get nodes() { return this.sheet.nodes; } set nodes(v) { this.sheet.nodes = v; }
  get via() { return this.sheet.via; } set via(v) { this.sheet.via = v; }
  get error() { return this.sheet.error; } set error(v) { this.sheet.error = v; }
  get saveError() { return this.sheet.saveError; } set saveError(v) { this.sheet.saveError = v; }
  get root() { return this.sheet.root; } set root(v) { this.sheet.root = v; }

  readOnly() { return this.via === "cli"; }
  queued() { return O.queuedCount(this.nodes); }
  find(id) { return (this.nodes ?? []).find((n) => n.id === id) ?? null; }
  pending() { return this.sheet.pending(); }
  stale(now = Date.now()) { return Boolean(this.repo) && now - this.sheet.lastRead > O.OUTLINE_REFRESH_MS; }

  // ── Workspace ─────────────────────────────────────────────────────────────────────────────────────────────────
  want() { return O.outlineRepo({ scope: this.host.repo, workspace: this.host.workspaceRepo(), repos: threadRepos(this.host.threads) }); }
  // Show want()'s outline. The one left behind keeps its line being written and saves whatever it still holds; the new one
  // shows what the tab last held of it at once and reads. true when it switched (the caller redraws).
  follow(cx) {
    const repo = this.want() ?? null, was = this.sheet;
    if (repo === was.repo) return false;
    if (this.editing) this.endEdit(true, cx);
    this.hover = null; this.send = null;
    if (was.dirty) this.save(cx, was);
    if (repo && !this.sheets.has(repo)) this.sheets.set(repo, new Sheet(repo));
    this.sheet = repo ? this.sheets.get(repo) : new Sheet(null);
    this.refresh(cx);
    return true;
  }

  // ── Sync ──────────────────────────────────────────────────────────────────────────────────────────────────────
  refresh(cx) {
    const sh = this.sheet;
    if (checking() || !sh.repo) return;
    const now = Date.now();
    if (sh.busy && now - sh.busy < O.OUTLINE_READ_MS) { sh.again = true; return; }
    const mine = now, before = sh.pending() ? null : sh.mark(), fresh = sh.nodes === null;
    sh.busy = mine; sh.lastRead = mine;
    cx.spawn(async (cx) => {
      try {
        const r = await O.readOutlineVia(exec, this.host.bin(), sh.repo);
        if (sh.busy !== mine) return;
        if (!r.ok) { sh.error = "Outline read failed · " + r.error; cx.notify(); return; }
        const local = sh.nodes, quiet = !sh.pending() && (fresh ? !local : before === sh.mark());
        sh.nodes = !local || quiet ? r.nodes : O.adoptMarks(local, r.nodes);
        sh.via = r.via; sh.error = null;
        this.settle(sh);
        cx.notify();
      } finally {
        if (sh.busy === mine) { sh.busy = 0; if (sh.again && sh === this.sheet) { sh.again = false; this.refresh(cx); } else sh.again = false; }
      }
    });
  }

  // One save at a time per outline, its latest nodes each time; { ok } or { ok: false, error } (dirty stays set for the retry).
  async flush(sh = this.sheet) {
    while (sh.inflight) await sh.inflight;
    if (!sh.dirty) return { ok: true };
    sh.dirty = false; sh.saves++;
    const p = O.saveOutlineVia(exec, sh.repo, sh.nodes ?? []).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    sh.inflight = p;
    const r = await p;
    sh.inflight = null;
    if (r.ok) this.adopt(r.nodes, sh); else sh.dirty = true;
    return r;
  }
  save(cx, sh = this.sheet) {
    cx.spawn(async (cx) => {
      const r = await this.flush(sh);
      if (r.ok) { if (!sh.pending()) sh.saveError = null; }
      else { sh.saveError = "Not saved · " + r.error; this.retry(cx, sh); }
      cx.notify();
    });
  }
  retry(cx, sh = this.sheet) {
    if (sh.retrying) return;
    sh.retrying = true;
    cx.timer.after(O.OUTLINE_RETRY_MS, (cx) => { sh.retrying = false; if (sh.dirty) this.save(cx, sh); });
  }
  adopt(server, sh = this.sheet) { const next = O.adoptMarks(sh.nodes ?? [], server); if (next !== sh.nodes) { sh.nodes = next; this.settle(sh); } }
  // What the nodes no longer hold lets go: a hoist, and on screen an open editor and an open Send drawer.
  settle(sh = this.sheet) {
    sh.root = O.liveRoot(sh.nodes ?? [], sh.root);
    if (sh !== this.sheet) return;
    if (this.editing && !O.editable(this.find(this.editing))) this.editing = null;
    if (this.send && !O.editable(this.find(this.send.id)) && !this.send.busy) this.send = null;
  }

  // An edit from outline.js ({nodes} or null) lands at once and saves.
  apply(r, cx) {
    if (!r || this.readOnly() || this.nodes === null) return false;
    this.nodes = r.nodes; this.sheet.seq++; this.sheet.dirty = true;
    this.settle();
    this.save(cx);
    cx.notify();
    return true;
  }

  // ── Edits ─────────────────────────────────────────────────────────────────────────────────────────────────────
  capture(cx) {
    if (this.apply(O.addNode(this.nodes ?? [], this.root, O.newId(), this.addInput.value()), cx)) this.addInput.set_value("");
  }
  startEdit(id, cx) {
    const n = this.find(id);
    if (!O.editable(n) || this.readOnly()) return;
    if (this.editing && this.editing !== id) this.endEdit(true, cx);
    this.editing = id; this.editAt = Date.now();
    this.editInput.set_value(n.text);
    this.editInput.focus();
    cx.notify();
  }
  // Enter or leaving the field saves the text (an emptied one keeps the old text); Esc drops it.
  endEdit(save, cx) {
    const id = this.editing;
    if (!id) return;
    this.editing = null;
    const text = this.editInput.value();
    this.editInput.blur?.();
    if (save && text.trim()) this.apply(O.setText(this.nodes ?? [], id, text), cx);
    cx.notify();
  }
  indent(id, cx) { this.apply(O.indent(this.nodes ?? [], id), cx); }
  outdent(id, cx) { this.apply(O.outdent(this.nodes ?? [], id, { floor: O.floorOf(this.nodes ?? [], this.root) }), cx); }
  toggle(id, cx) { const n = this.find(id); if (n) this.apply(O.setCollapsed(this.nodes, id, !n.collapsed), cx); }
  remove(id, cx) {
    if (this.send?.id === id) this.send = null;
    if (this.editing === id) this.editing = null;
    this.apply(O.remove(this.nodes ?? [], id), cx);
  }
  hoist(id, cx) {
    if (this.editing) this.endEdit(true, cx);
    this.root = O.liveRoot(this.nodes ?? [], id); this.hover = null;
    cx.notify();
  }

  // ── Send to Lead ──────────────────────────────────────────────────────────────────────────────────────────────
  // Where Send may point: every repo the feed holds, the outline's own among them; it points at the outline's own first.
  repos() { return [...new Set([...threadRepos(this.host.threads), ...(this.repo ? [this.repo] : [])])].sort(); }
  openSend(id, cx) {
    const n = this.find(id);
    if (this.send?.id === id) { if (!this.send.busy) this.send = null; cx.notify(); return; }
    if (!O.editable(n) || this.readOnly() || !this.repo) return;
    this.send = { id, repo: this.repo, withParents: n.depth > 0, busy: null, error: null };
    cx.notify();
  }
  pickRepo(repo, cx) { if (this.send && !this.send.busy) { this.send.repo = repo; this.send.error = null; cx.notify(); } }
  toggleParents(cx) { if (this.send && !this.send.busy) { this.send.withParents = !this.send.withParents; cx.notify(); } }

  // mode now: to the repo's Lead at once (the server strikes it through only after a send that went out); queue: for the
  // idle pull; cancel_queue: unqueue. The outline is saved first, so the server holds the node; the marks shown are the
  // ones the server answers with.
  promote(id, mode, cx) {
    const n = this.find(id), s = this.send?.id === id ? this.send : null, sh = this.sheet;
    if (!n || n.promoted || this.readOnly() || s?.busy || !sh.repo) return;
    const repo = mode === "cancel_queue" ? n.queued?.repo ?? sh.repo : s?.repo;
    if (mode !== "cancel_queue" && (!repo || !n.text.trim())) return;
    if (s) { s.busy = mode; s.error = null; }
    cx.notify();
    cx.spawn(async (cx) => {
      const saved = await this.flush(sh);
      const r = saved.ok ? await O.promoteVia(exec, { repo: sh.repo, nodeId: id, targetRepo: repo, includeAncestors: s?.withParents ?? true, mode }) : saved;
      if (r.ok) {
        this.adopt(r.nodes, sh);
        if (this.send?.id === id) this.send = null;
        const to = repo + (r.delivered?.terminal ? " · " + r.delivered.terminal : "");
        this.host.toast(true, mode === "now" ? (r.alreadyPromoted ? "Already sent · " : "Sent to Lead → ") + to
          : mode === "queue" ? "Queued for idle → " + repo : "Queue cancelled · " + clip(n.text, 24));
        if (mode === "now" && sh === this.sheet) this.refresh(cx);
      } else {
        const msg = saved.ok ? O.promoteError(r.error, repo) : "Not saved · " + r.error;
        if (this.send?.id === id) { this.send.busy = null; this.send.error = msg; }
        this.host.toast(false, msg);
      }
      cx.notify();
    });
  }

  // ── Drawing ───────────────────────────────────────────────────────────────────────────────────────────────────
  key(id, label, tip, on, fn) {
    return flexCenter().id(id).h(22).min_w(22).px(5).rounded(INK.clean ? 7 : 3).text_size(11.5).tooltip(tip)
      .when(on, (el) => el.cursor_pointer().text_color(INK.muted).hover((s) => s.bg(INK.well).text_color(INK.foreground)).on_click(stop(fn)))
      .when(!on, (el) => el.text_color(alpha(INK.dim, "80")))
      .child(label);
  }

  pill(id, label, color, extra = null) {
    return h_flex().id(id).flex_none().h(18).pl(7).pr(extra ? 3 : 7).gap(4).items_center().rounded(INK.clean ? 9 : 3)
      .bg(alpha(color, "1f")).text_size(10.5).font_medium().text_color(color).child(label).when(Boolean(extra), (el) => el.child(extra));
  }

  refChip(c) {
    const color = this.host.toneColor(c.tone), on = c.tone !== "missing";
    return h_flex().id("oref-" + c.thread).flex_none().h(18).px(6).gap(4).items_center().rounded(INK.clean ? 9 : 3)
      .bg(alpha(INK.well, "ff")).tooltip(on ? "Open in Threads" : "Not in the feed")
      .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(INK.hover)).on_click(stop((cx) => this.host.openThread(c.thread, cx))))
      .child(div().size(6).flex_none().rounded_full().bg(color))
      .child(div().text_size(10.5).text_color(INK.muted).child(c.thread))
      .child(div().text_size(10.5).font_medium().text_color(color).child(c.label));
  }

  // Whose outline this is: the workspace it follows.
  repoBar() {
    const clean = INK.clean;
    return h_flex().id("outline-repo").flex_none().px(clean ? 18 : 14).pt(clean ? 2 : 0).pb(clean ? 8 : 0).gap(5).items_center()
      .child(txt("Outline ·", 11.5, INK.dim))
      .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(INK.foreground).child(this.repo));
  }

  captureBar() {
    if (INK.clean) {
      const has = Boolean(this.addInput.value().trim());
      return h_flex().flex_none().px(18).pt(2).pb(10).child(hairline(h_flex().flex_1().h(34).pl(14).pr(5).gap(8).items_center().rounded(17).bg(softFill()))
        .child(txt("+", 14))
        .child(Input.new(this.addInput).flex_1().h(26).bg("#00000000").border_0().text_color(INK.foreground).text_size(12.5))
        .when(has, (el) => el.child(flexCenter().id("outline-add").h(24).px(10).rounded(12).cursor_pointer().bg(INK.foreground).text_color(INK.chrome).text_size(11.5).font_medium()
          .hover((s) => s.opacity(0.88)).on_click(stop((cx) => this.capture(cx))).child("Add"))));
    }
    return div().flex_none().px(14).child(hwGroove(Input.new(this.addInput).h(30).px(10)));
  }

  crumbBar(crumbs) {
    const clean = INK.clean;
    return h_flex().id("outline-crumbs").flex_none().flex_wrap().items_center().gap(2).px(clean ? 16 : 12).pb(clean ? 8 : 0)
      .children(crumbs.flatMap((c, i) => {
        const last = i === crumbs.length - 1;
        const el = div().id("crumb-" + (c.id ?? "top")).px(6).py(2).rounded(clean ? 7 : 3).text_size(11.5).text_color(last ? INK.foreground : INK.dim)
          .when(last, (x) => x.font_medium())
          .when(!last, (x) => x.cursor_pointer().hover((s) => s.bg(INK.hover).text_color(INK.foreground)).on_click((_e, cx) => this.hoist(c.id, cx)))
          .child(c.label);
        return i ? [txt("›", 11.5), el] : [el];
      }));
  }

  statusLine() {
    const clean = INK.clean, ro = this.readOnly(), bad = this.saveError ?? this.error;
    const text = bad ?? "Read-only · start loomr serve to edit and send";
    return h_flex().id("outline-status").flex_none().mx(clean ? 18 : 14).mb(clean ? 8 : 0).items_center().gap(7).px(clean ? 12 : 10).h(clean ? 30 : 26)
      .rounded(clean ? 10 : 4).bg(clean ? softFill() : INK.well)
      .child(div().size(5).flex_none().rounded_full().bg(bad ? INK.blocked : INK.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(bad ? INK.blocked : INK.muted).child(ro && bad ? bad + " · read-only" : text));
  }

  sendDrawer(n, nodes, pad) {
    const s = this.send, clean = INK.clean, repos = this.repos(), ready = Boolean(s.repo) && Boolean(n.text.trim()) && !s.busy;
    const button = (id, label, solid, on, fn) => flexCenter().id(id).h(clean ? 28 : 24).px(clean ? 12 : 10).rounded(clean ? 14 : 4).text_size(12).font_medium()
      .when(on, (el) => el.cursor_pointer().on_click(stop(fn)).hover((x) => x.opacity(0.88)))
      .bg(solid && on ? (clean ? INK.foreground : INK.solid) : clean ? INK.well : INK.surface)
      .text_color(solid && on ? (clean ? INK.chrome : INK.solidForeground) : on ? INK.foreground : INK.dim)
      .child(label);
    const sw = (on) => div().flex_none().relative().w(22).h(12).rounded(6).bg(on ? INK.muted : INK.edge)
      .child(div().absolute().top(2).left(on ? 12 : 2).size(8).rounded_full().bg(INK.chrome));
    return v_flex().id("osend-" + n.id).ml(pad).mr(clean ? 14 : 10).mt(2).mb(8).p(12).gap(10).rounded(clean ? 12 : 4)
      .bg(clean ? softFill() : INK.well).when(!clean, (el) => el.border(1).border_color(INK.edge)).on_click(stopOnly)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().text_color(INK.foreground).child("Send to Lead"))
        .child(txt(O.contextCount(nodes, n.id), 11, INK.dim)))
      .child(h_flex().items_start().gap(8)
        .child(txt("Workspace", 11.5, INK.dim).mt(3))
        .child(repos.length
          ? h_flex().flex_1().min_w(0).flex_wrap().gap(4).children(repos.map((r) => {
            const on = s.repo === r;
            return div().id("osend-repo-" + r).flex_none().h(22).px(9).flex().items_center().rounded(clean ? 11 : 3).cursor_pointer().text_size(11.5)
              .bg(on ? (clean ? INK.foreground : INK.solid) : clean ? INK.chrome : INK.surface).text_color(on ? (clean ? INK.chrome : INK.solidForeground) : INK.muted)
              .when(!on, (el) => el.hover((x) => x.bg(INK.hover).text_color(INK.foreground)))
              .on_click(stop((cx) => this.pickRepo(r, cx))).child(r);
          }))
          : txt("No workspace yet", 11.5, INK.dim)))
      .when(n.depth > 0, (el) => el.child(h_flex().id("osend-parents").self_start().items_center().gap(7).cursor_pointer().text_size(11.5)
        .text_color(s.withParents ? INK.foreground : INK.muted).on_click(stop((cx) => this.toggleParents(cx)))
        .child(sw(s.withParents)).child("Include parent context")))
      .when(Boolean(s.error), (el) => el.child(h_flex().id("osend-error").items_start().gap(6)
        .child(div().size(5).mt(6).flex_none().rounded_full().bg(INK.blocked))
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(11.5).line_height("17px").text_color(INK.blocked).child(s.error))))
      .child(h_flex().items_center().justify_end().gap(6)
        .child(button("osend-cancel", "Cancel", false, !s.busy, (cx) => { this.send = null; cx.notify(); }))
        .child(button("osend-queue", s.busy === "queue" ? "Queuing…" : "Queue for idle", false, ready, (cx) => this.promote(n.id, "queue", cx)))
        .child(button("osend-now", s.busy === "now" ? "Sending…" : "Send now", true, ready, (cx) => this.promote(n.id, "now", cx))));
  }

  row(r, nodes, threads, floor) {
    const n = r.node, id = n.id, clean = INK.clean, sent = O.isSent(n), ro = this.readOnly(), editing = this.editing === id;
    const hot = this.hover === id || this.send?.id === id, base = clean ? 12 : 8, pad = base + r.depth * INDENT;
    const chips = O.refChips(n.text, threads);
    const fold = r.kids
      ? flexCenter().id("ofold-" + id).size(16).mt(2).rounded(4).cursor_pointer().text_size(9.5).text_color(INK.dim).tooltip(n.collapsed ? "Expand" : "Collapse")
        .hover((s) => s.bg(INK.well).text_color(INK.foreground)).on_click(stop((cx) => this.toggle(id, cx))).child(n.collapsed ? "▸" : "▾")
      : div().size(16).flex_none();
    const folded = r.kids && n.collapsed;
    const bullet = flexCenter().id("obullet-" + id).size(16).mt(2).rounded_full().cursor_pointer().tooltip("Focus this item")
      .when(folded, (el) => el.bg(INK.well)).hover((s) => s.bg(INK.hover)).on_click(stop((cx) => this.hoist(id, cx)))
      .child(div().size(6).flex_none().rounded_full().bg(sent ? INK.dim : INK.muted));
    const text = editing
      ? h_flex().id("oedit-" + id).key_context(CONTEXT).on_action(CANCEL, (_e, cx) => this.endEdit(false, cx)).flex_1().min_w(0).h(22).items_center()
        .border_b(1).border_color(INK.foreground).child(Input.new(this.editInput).w_full().h_full().bg("#00000000").border_0().text_size(13).text_color(INK.foreground))
      : div().id("otext-" + id).w_full().whitespace_normal().text_size(13).line_height("20px").text_color(sent ? INK.dim : n.text ? INK.foreground : INK.dim)
        .when(sent, (el) => el.line_through())
        .when(!sent && !ro, (el) => el.cursor_pointer().on_click(stop((cx) => this.startEdit(id, cx))))
        .child(n.text || "Untitled");
    const marks = [
      ...(sent ? [this.pill("osent-" + id, "Sent · " + n.promoted.repo, INK.dim)] : []),
      ...(n.queued && !sent ? [this.pill("oqueued-" + id, "Queued · " + n.queued.repo, INK.muted,
        ro ? null : flexCenter().id("ocancel-" + id).size(14).rounded_full().cursor_pointer().text_size(10).tooltip("Cancel queue")
          .hover((s) => s.bg(INK.hover)).on_click(stop((cx) => this.promote(id, "cancel_queue", cx))).child("×"))] : []),
      ...chips.map((c) => this.refChip(c)),
    ];
    const i = r.index, keys = ro || editing ? [] : sent
      ? [this.key("odel-" + id, "×", "Delete", true, (cx) => this.remove(id, cx))]
      : [
        this.key("oout-" + id, "⇤", "Outdent", n.depth > floor, (cx) => this.outdent(id, cx)),
        this.key("oin-" + id, "⇥", "Indent", O.prevSibling(nodes, i) >= 0, (cx) => this.indent(id, cx)),
        this.key("odel-" + id, "×", "Delete", true, (cx) => this.remove(id, cx)),
        this.key("osendkey-" + id, "Send", "Send to Lead", Boolean(n.text.trim()), (cx) => this.openSend(id, cx)),
      ];
    return v_flex().id("orow-" + id).w_full()
      .child(h_flex().id("oline-" + id).w_full().min_h(clean ? 32 : 28).pl(pad).pr(clean ? 12 : 8).py(4).gap(3).items_start()
        .on_hover((inside, cx) => { const was = this.hover; this.hover = inside ? id : this.hover === id ? null : this.hover; if (was !== this.hover) cx.notify(); })
        .child(fold).child(bullet)
        .child(v_flex().flex_1().min_w(0).gap(4).pl(3).pt(1).child(text)
          .when(marks.length > 0, (el) => el.child(h_flex().flex_wrap().gap(4).items_center().children(marks))))
        .when(hot && keys.length > 0, (el) => el.child(h_flex().flex_none().gap(1).mt(1).items_center().children(keys))))
      .when(this.send?.id === id, (el) => el.child(this.sendDrawer(n, nodes, pad + 38)));
  }

  body() {
    const clean = INK.clean, nodes = this.nodes ?? [], root = O.liveRoot(nodes, this.root), threads = this.host.threads ?? [];
    const rows = O.visibleRows(nodes, root), crumbs = O.breadcrumbs(nodes, root), floor = O.floorOf(nodes, root);
    const ro = this.readOnly(), status = ro || Boolean(this.saveError) || Boolean(this.error);
    const empty = !this.repo ? "No workspace yet · pick a project to open its outline" : this.nodes === null ? (this.error ? "Outline unavailable" : "Loading outline…")
      : root ? "Nothing under this item yet" : ro ? "No ideas yet" : "No ideas yet · add one above";
    return v_flex().id("outline-pane").flex_1().min_h(0).gap(clean ? 0 : 8).when(clean, (el) => el.bg(INK.chrome))
      .when(Boolean(this.repo), (el) => el.child(this.repoBar()))
      .when(!ro && this.nodes !== null, (el) => el.child(this.captureBar()))
      .when(crumbs.length > 0, (el) => el.child(this.crumbBar(crumbs)))
      .when(status, (el) => el.child(this.statusLine()))
      .child(v_flex().id("outline-list").flex_1().min_h(0).overflow_y_scrollbar().pb(20).when(!clean, (el) => el.border_t(1).border_color(INK.hair))
        .when(rows.length === 0, (el) => el.child(div().px(18).child(this.host.empty(empty))))
        .children(rows.map((r) => this.row(r, nodes, threads, floor))));
  }
}
