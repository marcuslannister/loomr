import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { run, readEvents, reduceThreads } from "../cli/feed.js";
import { serve, hostOk, state } from "../cli/serve.js";
import { chatHub, spawnAgent } from "../cli/chat.js";
import { deliverableGroups, quoteTextFor, SNOOZE_1D_MS, SNOOZE_3D_MS, cardStatus, compactRow, isCompactGroup } from "../mods/spec01-panel/panel.js";
import { mergeQuoteText } from "../mods/loomr-flockbook/pure.js";
import { SNOOZE_KEY, snoozeStore } from "../web/src/snooze.js";
import { chatMode, orchLabel, pickOrch, quietText, quietDetail, pendingOf, settled, prunePending, withPending, orchKey, orchNote, orchStale, composing, NO_ECHO, PENDING_TTL_MS } from "../web/src/orch.js";
import { SEND_NOTE } from "../cli/runtime.js";

// hc mock: "ls" lists t9 as live (with `status` when set); "send" fails when sendFails is set, answers sendAnswer when set,
// and calls onSend after it. Every call is recorded.
function fakeHc() {
  const calls = [];
  const box = { calls, sendFails: false, sendAnswer: null, onSend: null };
  box.exec = async (cmd) => {
    calls.push(cmd);
    if (cmd[1] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t9", state: "live", status: box.status }] }), stderr: "" };
    if (cmd[1] === "send" && box.sendFails) return { code: 1, stdout: "", stderr: "no such terminal t9" };
    if (cmd[1] === "send" && box.sendAnswer) return box.sendAnswer;
    if (cmd[1] === "send" && box.onSend) box.onSend(cmd);
    if (cmd[1] === "read") return cmd[2] === "t1" ? { code: 0, stdout: "$ bun test\n 145 pass\n", stderr: "" } : { code: 1, stdout: "", stderr: "no terminal " + cmd[2] };
    return { code: 0, stdout: "", stderr: "" };
  };
  return box;
}

const servers = [];
const hubs = [];
afterAll(async () => { for (const s of servers) s.stop(true); for (const h of hubs) await h.close(); });

async function setup(opts = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "serve-")), "feed-v2.jsonl");
  const hc = fakeHc();
  const env = { FEED_FILE: file, FEED_AUTHOR: "orch", FEED_TERMINAL: "t1" };
  const feed = (args, input = "") => run(args, { env, exec: hc.exec, stdin: () => input });
  await feed(["post", "--repo", "alpha", "--title", "Parent", "--thread", "O1"]);
  await feed(["post", "--repo", "alpha", "--title", "Blocked child", "--thread", "B1", "--parent", "O1", "--body", "-"], "x".repeat(3000) + "\nTAIL");
  await feed(["dispatch", "B1", "--worker", "w1", "--terminal", "t9", "--accept", "go"]);
  await feed(["reply", "B1", "--kind", "blocked", "--blocked-kind", "awaiting_approval", "--option", "A", "--option", "B", "--recommend", "A", "A or B? <script>alert(1)</script>"]);
  await Bun.sleep(3); // beta is the most recently updated repo
  await feed(["post", "--repo", "beta", "--title", "Beta task", "--thread", "L1"]);
  await feed(["post", "--repo", "beta", "--title", "Gone", "--thread", "G1"]);
  await feed(["withdraw", "G1"]);
  const log = join(dirname(file), "stdin.log");
  const chat = chatHub({ dir: join(dirname(file), "chat"), env: { ...process.env, FAKE_LOG: log }, cwdOf: () => dirname(file), brief: async () => "", spawn: (argv, opts) => spawnAgent(["bun", join(import.meta.dir, "fake-agent.js"), ...argv.slice(1)], opts) });
  hubs.push(chat);
  const server = serve({ port: 0, env, exec: hc.exec, chat, ...opts });
  servers.push(server);
  const base = "http://127.0.0.1:" + server.port;
  const post = (body, headers = { "content-type": "application/json" }) => fetch(base + "/api/reply", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const stdinOf = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { file, hc, base, post, stdinOf };
}

test("GET / serves the built web/dist page whole: scripts, styles and fonts inlined, nothing fetched from a static path", async () => {
  const { base } = await setup();
  const r = await fetch(base + "/");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toStartWith("text/html");
  const html = await r.text();
  expect(html).toBe(readFileSync(join(import.meta.dir, "../web/dist/index.html"), "utf8"));
  for (const s of ['<div id="root">', "Inbox", "Threads", "apple-mobile-web-app-capable", "theme-color", "loomr.theme", "data:font/woff2"]) expect(html).toContain(s);
  expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+rel="stylesheet"/);
  expect((await fetch(base + "/panel.js")).status).toBe(404);
});

test("GET /api/state returns non-retired threads, events and repos, with no okr, and ?repo= scopes them", async () => {
  const { base } = await setup();
  const r = await fetch(base + "/api/state");
  expect(r.status).toBe(200);
  const s = await r.json();
  expect(s.threads.map((t) => t.thread).sort()).toEqual(["B1", "L1", "O1"]);
  expect(s.threads[0]).toMatchObject({ thread: "B1", status: "BLOCKED:awaiting_approval", blocked_options: [{ label: "A", recommended: true }, { label: "B", recommended: false }] });
  expect(Object.keys(s.events).sort()).toEqual(["B1", "L1", "O1"]);
  expect(s.events.B1[0].body_ref.bytes).toBeGreaterThan(1024);
  expect(Object.keys(s).sort()).toEqual(["chat_repo", "events", "now", "repo", "repos", "terminals", "threads"]);
  expect(s.repos).toEqual([{ repo: "alpha", blocked: 1 }, { repo: "beta", blocked: 0 }]);
  expect(s.chat_repo).toBe("beta");
  expect(Number.isNaN(Date.parse(s.now))).toBe(false);

  const beta = await (await fetch(base + "/api/state?repo=beta")).json();
  expect(beta.threads.map((t) => t.thread)).toEqual(["L1"]);
  expect(Object.keys(beta.events)).toEqual(["L1"]);
  expect(beta.repos).toEqual(s.repos);

  const etag = r.headers.get("etag");
  expect((await fetch(base + "/api/state", { headers: { "if-none-match": etag } })).status).toBe(304);
});

test("chat_repo is the repo with the most recently updated non-retired thread", async () => {
  const { base, file } = await setup();
  const feed = (args) => run(args, { env: { FEED_FILE: file, FEED_AUTHOR: "orch", FEED_TERMINAL: "t1" }, exec: fakeHc().exec, stdin: () => "" });
  await Bun.sleep(3);
  await feed(["post", "--repo", "aardvark", "--title", "Dusty", "--thread", "D1"]);
  expect((await (await fetch(base + "/api/state")).json()).chat_repo).toBe("aardvark");
  await feed(["withdraw", "D1"]);
  expect((await (await fetch(base + "/api/state")).json()).chat_repo).toBe("beta");
});

test("GET /api/body returns the full text behind a >1KB preview", async () => {
  const { base, file } = await setup();
  const intent = (await readEvents(file)).find((e) => e.thread === "B1" && e.kind === "intent");
  expect(intent.body_ref).not.toBeNull();
  const r = await fetch(base + "/api/body?id=" + intent.id);
  expect(r.status).toBe(200);
  expect((await r.json()).body).toBe("x".repeat(3000) + "\nTAIL");
});

test("POST /api/reply sends to the live terminal first, then records the human reply and unblocks", async () => {
  const { base, file, hc, post } = await setup();
  hc.calls.length = 0;
  const r = await post({ thread: "B1", text: "-h" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, thread: "B1", sent: "t9" });
  const sends = hc.calls.filter((c) => c[1] === "send");
  expect(sends).toEqual([["hc", "send", "t9", "-h"]]);
  const events = await readEvents(file);
  expect(events.at(-1)).toMatchObject({ thread: "B1", kind: "reply", role: "human", body: "-h" });
  expect(hc.calls.indexOf(sends[0])).toBeLessThan(hc.calls.length);
  const b1 = reduceThreads(events, ["t9"]).find((t) => t.thread === "B1");
  expect(b1.status).toBe("LIVE:t9");

  // A thread with no live terminal only gets the recorded reply.
  hc.calls.length = 0;
  expect(await (await post({ thread: "L1", text: "note" })).json()).toEqual({ ok: true, thread: "L1", sent: null });
  expect(hc.calls.some((c) => c[1] === "send")).toBe(false);
});

test("POST /api/reply returns the failed step and writes nothing when send fails", async () => {
  const { file, hc, post } = await setup();
  const before = (await readEvents(file)).length;
  hc.sendFails = true;
  const r = await post({ thread: "B1", text: "A" });
  expect(r.status).toBe(502);
  const j = await r.json();
  expect(j).toMatchObject({ ok: false, step: "send" });
  expect(j.error).toContain("no such terminal t9");
  expect((await readEvents(file)).length).toBe(before);
});

// hc refuses with JSON on stdout and a non-zero exit (9: blocked); a send to an idle agent that never started is {started: false}.
const HC_BLOCKED = { code: 9, stdout: JSON.stringify({ error: { kind: "blocked", message: "t9 is blocked (question): answer it first or pass --force" } }), stderr: "" };
const HC_UNSTARTED = { code: 0, stdout: JSON.stringify({ started: false, status: "idle", turn: 3 }), stderr: "" };

test("POST /api/reply: a blocked or unstarted send is a 409 with its kind and a sentence, never hc's raw JSON, and writes nothing", async () => {
  const { file, hc, post } = await setup();
  const before = (await readEvents(file)).length;
  for (const [answer, kind] of [[HC_BLOCKED, "blocked"], [HC_UNSTARTED, "not_started"]]) {
    hc.sendAnswer = answer;
    const r = await post({ thread: "B1", text: "A" });
    expect(r.status).toBe(409);
    const j = await r.json();
    expect(j).toEqual({ ok: false, step: "send", kind, error: SEND_NOTE[kind]("t9") });
    expect(j.error).not.toContain("{");
  }
  expect((await readEvents(file)).length).toBe(before);
});

test("POST /api/reply: text that reached the terminal but not the log says sent: <terminal>, so the page never resends it", async () => {
  const { file, hc, post } = await setup();
  // The send lands, then the log turns unwritable (a directory where the feed file was).
  hc.onSend = () => { renameSync(file, file + ".kept"); mkdirSync(file); };
  const r = await post({ thread: "B1", text: "A" });
  expect(r.status).toBe(500);
  const j = await r.json();
  expect(j).toMatchObject({ ok: false, step: "reply", sent: "t9" });
  expect(typeof j.error).toBe("string");
  expect(hc.calls.filter((c) => c[1] === "send")).toEqual([["hc", "send", "t9", "A"]]);
  rmdirSync(file); renameSync(file + ".kept", file);
  expect((await readEvents(file)).some((e) => e.kind === "reply" && e.role === "human" && e.body === "A")).toBe(false);
});

test("bad parameters, unknown threads and cross-site requests get 4xx", async () => {
  const { base, post } = await setup();
  expect((await fetch(base + "/api/body")).status).toBe(400);
  expect((await fetch(base + "/api/body?id=nope")).status).toBe(404);
  expect((await fetch(base + "/api/state?repo=nope")).status).toBe(404);
  expect((await fetch(base + "/nope")).status).toBe(404);
  expect((await fetch(base + "/api/reply")).status).toBe(405);
  expect((await post({ thread: "NOPE", text: "hi" })).status).toBe(404);
  expect((await post({ thread: "G1", text: "hi" })).status).toBe(404);
  expect((await post({ thread: "B1", text: "   " })).status).toBe(400);
  expect((await post({ thread: 7, text: "hi" })).status).toBe(400);
  expect((await post("{not json")).status).toBe(400);
  expect((await post({ thread: "B1", text: "hi" }, { "content-type": "text/plain" })).status).toBe(415);
  expect((await post({ thread: "B1", text: "hi" }, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
  expect((await fetch(base + "/api/state", { headers: { host: "evil.example:4200" } })).status).toBe(403);
  expect([hostOk("127.0.0.1:4200"), hostOk("localhost:4200"), hostOk("mac:4200"), hostOk("mac.tail1234.ts.net"), hostOk("[::1]:4200")]).toEqual([true, true, true, true, true]);
  expect([hostOk("evil.example"), hostOk(""), hostOk(null)]).toEqual([false, false, false]);
});

test("loomr serve rejects a bad --port", async () => {
  await expect(run(["serve", "--port", "abc"], { env: {} })).rejects.toThrow("--port must be 0-65535");
});

test("GET /api/state carries each thread's pinned artifacts, and the page renders them safely", async () => {
  const { base, file } = await setup();
  const env = { FEED_FILE: file, FEED_AUTHOR: "w", FEED_TERMINAL: "t2" };
  const feed = (args) => run(args, { env, exec: fakeHc().exec, stdin: () => "" });
  expect((await feed(["reply", "B1", "--kind", "evidence", "--summary", "官网", "--url", "https://ok.example/", "ok"])).code).toBe(0);
  await Bun.sleep(3);
  expect((await feed(["reply", "B1", "--kind", "evidence", "--summary", "<img src=x onerror=alert(1)>", "--url", "javascript:alert(1)", "xss"])).code).toBe(0);
  const s = await (await fetch(base + "/api/state")).json();
  expect(s.threads.find((t) => t.thread === "B1").artifacts.map((a) => [a.url, a.thread])).toEqual([["javascript:alert(1)", "B1"], ["https://ok.example/", "B1"]]);
  expect(await (await fetch(base + "/")).text()).toContain("noopener noreferrer");
});

const until = async (cond, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await cond()) return;
  throw new Error("timed out waiting for " + cond);
};

test("GET / holds the pure Lead chat pane beside the Inbox | Threads workbench (no OKR, no 动态), English UI copy, 3 tabs on a phone and a terminal drawer", async () => {
  const { base } = await setup();
  const html = await (await fetch(base + "/")).text();
  for (const s of ["OKR", "动态", "data-okr-card", "搜索线程"]) expect(html).not.toContain(s);
  for (const s of ["Search threads…", "Live", "Unverified", "Verified", "Nothing live", " older", "Snoozed", "Show more", "Show less", "Unsnooze", "Quote", "Quoted", "Recommended", "No pending decisions", "No threads yet", SNOOZE_KEY]) expect(html).toContain(s);
  for (const s of ["Lead · 1v1", "1v1 · "]) expect(html).not.toContain(s); // bare "1v1" also occurs in SVG paths and font base64
  for (const s of ["Projects", "Live", "Lead", "Show shell", "New", "Connected", "Ask Lead…", "to send", "for newline", "Needs input", "Approval", "Verified", "Re: "]) expect(html).toContain(s);
  for (const s of ["待决", "交付物", "引用", "延后", "编排者", "搜索说过没"]) expect(html).not.toContain(s);
  for (const s of ["Chat", "agy", "/api/chat/stream?repo=", "/api/chat/history?repo=", "/api/chat/", "chat_repo", "loomr.chat.repo", "(min-width: 1024px)", "/api/terminal?id=", "/api/terminal/send", "/api/body?id=", "/api/reply"]) expect(html).toContain(s);
  expect(html).not.toContain("/api/chat/ipc");
});

test("GET / Chat prefers the live Herdr lead: /api/orch/list → /api/orch/feed (ETag) → /api/orch/send, capsules replace claude|agy + New", async () => {
  const { base } = await setup();
  const html = await (await fetch(base + "/")).text();
  for (const s of ["/api/orch/list?repo=", "/api/orch/list", "/api/orch/feed?terminal=", "&limit=", "/api/orch/send", "if-none-match", "visibilitychange", "Live agents", "loomr.orch.", "quiet tool call", "data-quiet", "Looking for a live lead", "Herdr feed unavailable"]) expect(html).toContain(s);
  // the local /api/chat/* session stays as the fallback
  for (const s of ["/api/chat/stream?repo=", "Lead agent", "New session?"]) expect(html).toContain(s);
});

test("web/src/orch.js: a failed poll over a shown conversation is a quiet Retrying status, never the bottom note", () => {
  const err = { note: "", error: "flockbook-modfeed timed out after 15000ms" };
  expect([orchStale(err, 3), orchNote(err, 3)]).toEqual([true, ""]);
  expect([orchStale(err, 0), orchNote(err, 0)]).toEqual([false, "Herdr feed unavailable · flockbook-modfeed timed out after 15000ms"]);
  expect(orchNote({ ...err, note: "Send failed → t1 · x" }, 3)).toBe("Send failed → t1 · x");
  expect([orchStale({ note: "", error: null }, 3), orchNote({ note: "", error: null }, 0)]).toEqual([false, ""]);
});

test("web/src/orch.js: guarded-first pick that sticks, mode gate, quiet chip copy, optimistic sends settled only by a new feed row", () => {
  const list = [{ terminal: "t2rb", agent: "antigravity", guarded: true }, { terminal: "t1fh", agent: "claude-code" }];
  expect(list.map(orchLabel)).toEqual(["t2rb · agy", "t1fh · claude"]);
  expect(pickOrch(list)).toBe("t2rb");
  expect(pickOrch(list, "t1fh", "t2rb")).toBe("t1fh");
  expect(pickOrch(list, "gone", "t1fh")).toBe("t1fh");
  expect(pickOrch([], "t1fh")).toBeNull();
  expect(orchKey("roubao")).toBe("loomr.orch.roubao");
  expect(chatMode({ repo: "", loaded: false, list: [] })).toBe("local");
  expect(chatMode({ repo: "a", loaded: false, list: [] })).toBe("loading");
  expect(chatMode({ repo: "a", loaded: true, list: [] })).toBe("local");
  expect(chatMode({ repo: "a", loaded: true, list })).toBe("herdr");
  expect(quietText({ count: 3, notes: 0, tools: 3 })).toBe("3 quiet tool calls");
  expect(quietText({ count: 4, notes: 2, tools: 4 })).toBe("2 notes · 4 quiet tool calls");
  expect(quietText({ count: 1, notes: 1, tools: 0 })).toBe("1 note");
  expect(quietDetail({ count: 4, notes: 2, tools: 1 })).toEqual(["1 tool call (read, edit, shell…) done without a reply", "2 collaboration notes from <loomr> / <hc> (worker evidence, idle nudges)", "4 folded rows"]);
  // an identical earlier message does not settle a new send; the orchestrator's echo (whitespace-normalized) does
  const rows = [{ id: "u1", k: "user", text: "继续" }, { id: "a1", k: "assistant", text: "好" }];
  const p = pendingOf(rows, " 继续 ", 1000);
  expect(p).toMatchObject({ text: "继续", at: 1000, before: ["u1"] });
  expect(settled(p, rows, 2000)).toBe(false);
  expect(withPending(rows, [p]).map((r) => [r.k, r.text, Boolean(r.pending)])).toEqual([["user", "继续", false], ["assistant", "好", false], ["user", "继续", true]]);
  const echoed = [...rows, { id: "u2", k: "user", text: "继续\n" }];
  expect(settled(p, echoed, 2000)).toBe(true);
  expect(prunePending([p], echoed, 2000)).toEqual([]);
  // No echo within PENDING_TTL_MS: the send turns failed and unconfirmed (Retry), never silently dropped; a late echo still settles it.
  const before = [p];
  expect(prunePending(before, rows, 1000 + PENDING_TTL_MS)).toBe(before);
  const late = prunePending(before, rows, 1000 + PENDING_TTL_MS + 1);
  expect(late).toEqual([{ ...p, failed: true, unconfirmed: true, error: NO_ECHO }]);
  expect(prunePending(late, rows, 1000 + 2 * PENDING_TTL_MS)).toBe(late);
  expect(withPending(rows, late).at(-1)).toMatchObject({ text: "继续", failed: true, unconfirmed: true, error: NO_ECHO });
  expect(prunePending(late, echoed, 1000 + 2 * PENDING_TTL_MS)).toEqual([]);
  // A send the server refused stays failed until Retry or ×, echo or not.
  const refused = [{ ...p, failed: true, error: "t1 is waiting on a question" }];
  expect(prunePending(refused, echoed, 1000 + 2 * PENDING_TTL_MS)).toBe(refused);
});

test("web/src/orch.js: composing() holds Enter while an IME is composing, Safari's keyCode 229 included", () => {
  expect([composing({ isComposing: true, keyCode: 13 }), composing({ isComposing: false, keyCode: 229 }), composing({ isComposing: false, keyCode: 13 }), composing({}), composing(null)]).toEqual([true, true, false, false, false]);
});

test("GET /api/state lists hc's live terminals tied to threads and repos, and degrades to [] when hc fails", async () => {
  const { base, file } = await setup();
  const hcOut = { terminals: [
    { address: "t9", name: "w1", agent: "claude-code", state: "live", status: "working", parent: "t1", cwd: "/x/alpha-wt", where: "other / 1", turn: 3, extra: "dropped" },
    { address: "t1", agent: "antigravity", state: "live", status: "done", cwd: "/x/nawaban", where: "nawaban / 5" },
    { address: "t5", agent: "zsh", state: "live", cwd: "/Users/me/商务中心/roubao" },
    { address: "t6", agent: "zsh", state: "live", cwd: "/x/beta", where: "" },
    { address: "t3", agent: "claude-code", state: "exited", where: "gone / 1" },
  ] };
  const env = { FEED_FILE: file };
  const view = (stdout, code = 0) => state(file, { env, exec: async (cmd) => (cmd[1] === "ls" && cmd[2] === "--json" ? { code, stdout, stderr: "" } : { code: 1, stdout: "", stderr: "" }) });
  const { terminals, known } = await view(JSON.stringify(hcOut));
  expect(terminals).toEqual([
    { address: "t9", name: "w1", agent: "claude-code", state: "live", status: "working", parent: "t1", cwd: "/x/alpha-wt", where: "other / 1", turn: 3, repo: "alpha", workspace: "other", thread: "B1" },
    { address: "t1", name: null, agent: "antigravity", state: "live", status: "done", parent: null, cwd: "/x/nawaban", where: "nawaban / 5", turn: null, repo: "nawaban", workspace: "nawaban", thread: null },
    { address: "t5", name: null, agent: "zsh", state: "live", status: null, parent: null, cwd: "/Users/me/商务中心/roubao", where: null, turn: null, repo: "roubao", workspace: null, thread: null },
    { address: "t6", name: null, agent: "zsh", state: "live", status: null, parent: null, cwd: "/x/beta", where: "", turn: null, repo: "beta", workspace: null, thread: null },
  ]);
  expect(known.has("nawaban")).toBe(true);
  // A withdrawn thread no longer owns its terminal.
  await run(["dispatch", "L1", "--worker", "w2", "--terminal", "t6", "--accept", "go"], { env, exec: async () => ({ code: 0, stdout: "{}", stderr: "" }), stdin: () => "" });
  expect((await view(JSON.stringify(hcOut))).terminals.find((t) => t.address === "t6").thread).toBe("L1");
  await run(["withdraw", "L1"], { env, stdin: () => "" });
  expect((await view(JSON.stringify(hcOut))).terminals.find((t) => t.address === "t6").thread).toBe(null);
  for (const [out, code] of [["not json", 0], [JSON.stringify(hcOut), 1], ["{}", 0], ['{"terminals":{}}', 0]]) expect((await view(out, code)).terminals).toEqual([]);
  expect((await state(file, { env, exec: async () => { throw new Error("spawn hc ENOENT"); } })).terminals).toEqual([]);
  // Over HTTP the field is there, and a repo known only from hc is a valid scope, not a 404.
  const s = await (await fetch(base + "/api/state")).json();
  expect(s.terminals.map((t) => [t.address, t.repo, t.thread])).toEqual([["t9", "alpha", "B1"]]);
});

test("GET /api/terminal returns hc read for a valid id and 400 for an id that could inject", async () => {
  const { base, hc } = await setup();
  hc.calls.length = 0;
  const r = await fetch(base + "/api/terminal?id=t1");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, id: "t1", text: "$ bun test\n 145 pass\n" });
  expect(hc.calls).toEqual([["hc", "read", "t1"]]);
  for (const id of ["t 1", "t1;rm -rf ~", "../t1", "", "a".repeat(33), "block:1"]) expect((await fetch(base + "/api/terminal?id=" + encodeURIComponent(id))).status).toBe(400);
  expect(hc.calls).toHaveLength(1);
  expect((await fetch(base + "/api/terminal?id=t404")).status).toBe(502);
});

test("POST /api/terminal/send sends raw text to an unbound live terminal and writes nothing to the feed", async () => {
  const { base, file, hc } = await setup();
  const send = (body, headers = { "content-type": "application/json" }) => fetch(base + "/api/terminal/send", { method: "POST", headers, body: JSON.stringify(body) });
  const before = (await readEvents(file)).length;
  hc.calls.length = 0;
  const r = await send({ id: "t5", text: "  -h  " });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, id: "t5" });
  expect(hc.calls.filter((c) => c[1] === "send")).toEqual([["hc", "send", "t5", "-h"]]);
  expect((await readEvents(file)).length).toBe(before);

  hc.calls.length = 0;
  for (const id of ["t 1", "t1;rm -rf ~", "../t1", "", "a".repeat(33), 7]) expect((await send({ id, text: "hi" })).status).toBe(400);
  for (const text of ["", "   ", 7, null]) expect((await send({ id: "t5", text })).status).toBe(400);
  expect((await send({ id: "t5", text: "hi" }, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
  expect((await send({ id: "t5", text: "hi" }, { "content-type": "text/plain" })).status).toBe(415);
  expect((await fetch(base + "/api/terminal/send")).status).toBe(405);
  expect(hc.calls.some((c) => c[1] === "send")).toBe(false);

  hc.sendFails = true;
  const failed = await send({ id: "t9", text: "hi" });
  expect(failed.status).toBe(502);
  expect((await failed.json()).error).toContain("no such terminal t9");

  hc.sendFails = false;
  hc.sendAnswer = HC_BLOCKED;
  const blocked = await send({ id: "t9", text: "hi" });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toEqual({ ok: false, id: "t9", kind: "blocked", error: SEND_NOTE.blocked("t9") });
});

test("chat over HTTP: send streams over SSE and persists; ipc reaches stdin but never /api/chat/history; reset clears", async () => {
  const { base, post: _p, stdinOf } = await setup();
  const post = (action, body, headers = { "content-type": "application/json" }) => fetch(base + "/api/chat/" + action, { method: "POST", headers, body: JSON.stringify(body) });
  const ctl = new AbortController();
  const sse = await fetch(base + "/api/chat/stream?repo=alpha", { signal: ctl.signal });
  expect(sse.headers.get("content-type")).toStartWith("text/event-stream");
  const reader = sse.body.getReader();
  let streamed = "";
  const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; streamed += new TextDecoder().decode(value); } } catch {} })();

  expect(await (await post("send", { repo: "alpha", text: "ship it?" })).json()).toEqual({ ok: true, repo: "alpha" });
  await until(() => streamed.includes('"type":"assistant"'));
  const deltas = [...streamed.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1])).filter((m) => m.type === "delta").map((m) => m.text);
  expect(deltas).toEqual([..."echo: ship it?"]);
  expect((await post("ipc", { repo: "alpha", text: "<hc from=t9>noise</hc>" })).status).toBe(200);
  await until(() => stdinOf().includes("noise"));
  await Bun.sleep(100);
  const h = await (await fetch(base + "/api/chat/history?repo=alpha")).json();
  expect(h).toMatchObject({ ok: true, repo: "alpha", agent: "claude", session_id: "sid-1" });
  expect(h.messages.map((m) => [m.role, m.text])).toEqual([["human", "ship it?"], ["assistant", "echo: ship it?"]]);
  expect(streamed).not.toContain("noise");

  const reset = await (await post("reset", { repo: "alpha", agent: "agy" })).json();
  expect(reset).toMatchObject({ ok: true, agent: "agy", session_id: null, messages: [] });
  await until(() => streamed.includes('"type":"reset"'));
  ctl.abort();
  await pump;

  expect((await fetch(base + "/api/chat/history?repo=../x")).status).toBe(400);
  expect((await post("send", { repo: "alpha", text: "  " })).status).toBe(400);
  expect((await post("send", { repo: "a/b", text: "hi" })).status).toBe(400);
  expect((await post("reset", { repo: "alpha", agent: "gpt" })).status).toBe(400);
  expect((await post("send", { repo: "alpha", text: "hi" }, { "content-type": "text/plain" })).status).toBe(415);
  expect((await post("send", { repo: "alpha", text: "hi" }, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
  expect((await fetch(base + "/api/chat/send")).status).toBe(405);
  expect((await fetch(base + "/api/chat/nope")).status).toBe(404);
});

test("GET /api/state caches steady 304 polls, deduplicates hc ls within TTL, isolates ?repo=, and invalidates on feed write", async () => {
  const { base, file, hc } = await setup();
  hc.calls.length = 0;
  const r1 = await fetch(base + "/api/state");
  expect(r1.status).toBe(200);
  const etag = r1.headers.get("etag");
  const d1 = await r1.json();
  const lsCalls = hc.calls.filter((c) => c[1] === "ls").length;
  expect(lsCalls).toBe(1);

  const r2 = await fetch(base + "/api/state", { headers: { "if-none-match": etag } });
  expect(r2.status).toBe(304);
  expect(hc.calls.filter((c) => c[1] === "ls").length).toBe(lsCalls);

  const scoped = await fetch(base + "/api/state?repo=alpha");
  expect(scoped.status).toBe(200);
  expect(scoped.headers.get("etag")).not.toBe(etag);
  expect((await scoped.json()).threads.every((t) => t.repo === "alpha")).toBe(true);

  await run(["reply", "B1", "--kind", "progress", "fresh update"], { env: { FEED_FILE: file, FEED_AUTHOR: "w1", FEED_TERMINAL: "t9", LOOM_NO_NOTIFY: "1" }, exec: hc.exec });
  const r3 = await fetch(base + "/api/state", { headers: { "if-none-match": etag } });
  expect(r3.status).toBe(200);
  expect(r3.headers.get("etag")).not.toBe(etag);
  const d3 = await r3.json();
  expect(d3.events.B1.length).toBe(d1.events.B1.length + 1);
});

// One /api/state/stream reader: `events` are its data messages, stamped on arrival; `ended` is true once the server closed it.
async function listen(base) {
  const ctl = new AbortController(), r = await fetch(base + "/api/state/stream", { signal: ctl.signal });
  const box = { r, events: [], ended: false, stop: () => ctl.abort() };
  (async () => {
    const dec = new TextDecoder();
    let text = "";
    for await (const chunk of r.body) {
      text += dec.decode(chunk, { stream: true });
      for (let at; (at = text.indexOf("\n\n")) >= 0; text = text.slice(at + 2)) if (text.startsWith("data: ")) box.events.push({ at: performance.now(), ...JSON.parse(text.slice(6, at)) });
    }
    box.ended = true;
  })().catch(() => {});
  box.until = async (n, ms = 2000) => { const end = performance.now() + ms; while (box.events.length < n && performance.now() < end) await Bun.sleep(5); return box.events.length; };
  return box;
}
const noNotify = (file) => ({ FEED_FILE: file, FEED_AUTHOR: "w1", FEED_TERMINAL: "t9", LOOM_NO_NOTIFY: "1" });

test("GET /api/state/stream sends the current etag on connect, then a new one within 500 ms of an outside write, a rename over the feed and a /api/reply", async () => {
  const { base, file, hc, post } = await setup();
  const s = await listen(base);
  expect(s.r.status).toBe(200);
  expect(s.r.headers.get("content-type")).toBe("text/event-stream");
  expect(s.r.headers.get("cache-control")).toContain("no-store");
  expect(await s.until(1)).toBe(1);
  const now = async () => { const r = await fetch(base + "/api/state"); return { etag: r.headers.get("etag"), state: await r.json() }; };
  expect(s.events[0].etag).toBe((await now()).etag);

  // Another process appends: the push names the state that holds the event.
  let t0 = performance.now();
  expect(await Bun.spawn(["bun", join(import.meta.dir, "../cli/feed.js"), "reply", "B1", "--kind", "progress", "from outside"], { env: { ...process.env, ...noNotify(file), FEED_LIVE: "" }, stdout: "ignore" }).exited).toBe(0);
  t0 = Math.max(t0, statSync(file).mtimeMs - performance.timeOrigin);
  expect(await s.until(2)).toBe(2);
  expect(s.events[1].at - t0).toBeLessThan(500);
  const outside = await now();
  expect(outside.state.events.B1.at(-1).body).toBe("from outside");
  expect(s.events[1].etag).toBe(outside.etag);

  // A whole new file renamed over the feed, then an append to that one.
  const last = JSON.parse(readFileSync(file, "utf8").trimEnd().split("\n").at(-1));
  writeFileSync(file + ".tmp", readFileSync(file, "utf8") + JSON.stringify({ ...last, id: "renamed", body: "renamed in" }) + "\n");
  t0 = performance.now();
  renameSync(file + ".tmp", file);
  expect(await s.until(3)).toBe(3);
  expect(s.events[2].at - t0).toBeLessThan(500);
  t0 = performance.now();
  await run(["reply", "B1", "--kind", "progress", "after the rename"], { env: noNotify(file), exec: hc.exec });
  expect(await s.until(4)).toBe(4);
  expect(s.events[3].at - t0).toBeLessThan(500);

  const seen = s.events.length;
  t0 = performance.now();
  expect((await post({ thread: "L1", text: "from the page" })).status).toBe(200);
  expect(await s.until(seen + 1)).toBeGreaterThan(seen);
  expect(s.events[seen].at - t0).toBeLessThan(500);
  s.stop();
});

const TICK = { stateTickMs: 200 }, LOOK_MS = 2000; // past the server's 1.5 s hc cache and a tick
test.concurrent("GET /api/state/stream never repeats a state: a touched feed, a write beside it and the ticks push nothing; a terminal's new status does", async () => {
  const { base, file, hc } = await setup(TICK);
  const s = await listen(base), other = await listen(base);
  expect(await s.until(1)).toBe(1);
  const ls = () => hc.calls.filter((c) => c[1] === "ls").length, before = ls();
  utimesSync(file, new Date(), new Date());
  writeFileSync(join(dirname(file), "beside"), "x");
  // The ticks only reach hc again once its cache has aged out: wait for that look, then two more ticks to settle.
  const end = performance.now() + LOOK_MS;
  while (ls() <= before && performance.now() < end) await Bun.sleep(TICK.stateTickMs / 4);
  expect(ls()).toBeGreaterThan(before); // it did look again
  await Bun.sleep(2 * TICK.stateTickMs);
  expect(s.events.length).toBe(1);
  expect(other.events).toMatchObject([{ etag: s.events[0].etag }]);
  // No file tells this one: the tick finds it.
  hc.status = "working";
  expect(await s.until(2, LOOK_MS)).toBe(2);
  expect(s.events[1].etag).not.toBe(s.events[0].etag);
  s.stop(); other.stop();
}, 15_000);

test.concurrent("GET /api/state/stream leaves nothing behind: a gone reader ends the checks, and server.stop closes the open ones so the process can exit", async () => {
  const { base, hc } = await setup(TICK);
  const s = await listen(base);
  expect(await s.until(1)).toBe(1);
  s.stop();
  await Bun.sleep(100);
  const ls = hc.calls.filter((c) => c[1] === "ls").length;
  await Bun.sleep(LOOK_MS);
  expect(hc.calls.filter((c) => c[1] === "ls").length).toBe(ls);

  // A watcher or a timer left open would keep this process alive: nothing in it calls exit.
  const dir = mkdtempSync(join(tmpdir(), "serve-stop-")), script = join(dir, "stop.js");
  writeFileSync(join(dir, "feed-v2.jsonl"), "");
  writeFileSync(script, `import { serve } from ${JSON.stringify(join(import.meta.dir, "../cli/serve.js"))};
const server = serve({ port: 0, env: { FEED_FILE: ${JSON.stringify(join(dir, "feed-v2.jsonl"))} }, exec: async () => ({ code: 0, stdout: "", stderr: "" }), chat: { watch() {} } });
const reader = (await fetch("http://127.0.0.1:" + server.port + "/api/state/stream")).body.getReader();
await reader.read();
server.stop();
while (!(await reader.read()).done);
console.log("closed");`);
  const p = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "inherit" }), timer = setTimeout(() => p.kill(), 5000);
  const text = await new Response(p.stdout).text(), code = await p.exited;
  clearTimeout(timer);
  expect([text.trim(), code]).toEqual(["closed", 0]);
}, 15_000);

// The Inbox | Threads logic the page runs, driven without a browser: web/src/snooze.js over a fake Storage, Herdr's
// deliverableGroups for where a thread lands, and the quote text Quote merges into the 1v1 composer.
test("snooze 1d/3d persists under loomr.snooze, moves an Inbox card to Snoozed, and an expired entry rebounds and is pruned", () => {
  const box = new Map(), storage = { getItem: (k) => box.get(k) ?? null, setItem: (k, v) => box.set(k, String(v)) };
  const store = snoozeStore(storage), t0 = Date.parse("2026-12-10T08:00:00Z");
  const threads = [
    { thread: "P1", title: "Pick A or B", status: "BLOCKED:awaiting_approval", blocked_kind: "awaiting_approval", repo: "alpha", terminal: "t7", updated: "2026-12-10T07:59:00Z", needs: [], needs_open: [] },
    { thread: "P2", title: "Pick C or D", status: "BLOCKED:needs_input", blocked_kind: "needs_input", repo: "alpha", terminal: null, updated: "2026-12-10T07:58:00Z", needs: [], needs_open: [] },
  ];
  const groupOf = (map, now, id) => Object.entries(deliverableGroups(threads, {}, { now, snoozed: map })).find(([, v]) => Array.isArray(v) && v.some((c) => c.thread.thread === id))?.[0];

  expect(store.snooze("P1", SNOOZE_1D_MS, t0)).toEqual({ P1: t0 + 86400000 });
  expect(store.snooze("P2", SNOOZE_3D_MS, t0)).toEqual({ P1: t0 + 86400000, P2: t0 + 3 * 86400000 });
  expect(JSON.parse(box.get(SNOOZE_KEY))).toEqual({ P1: t0 + 86400000, P2: t0 + 3 * 86400000 });
  expect(groupOf(store.read(t0), t0, "P1")).toBe("snoozed");
  expect(groupOf(store.read(t0), t0, "P2")).toBe("snoozed");

  const later = t0 + 86400000 + 1;
  expect(store.prune(later)).toEqual({ P2: t0 + 3 * 86400000 });
  expect(JSON.parse(box.get(SNOOZE_KEY))).toEqual({ P2: t0 + 3 * 86400000 });
  expect(groupOf(store.read(later), later, "P1")).toBe("needsYou");
  expect(groupOf(store.read(later), later, "P2")).toBe("snoozed");

  expect(store.unsnooze("P2", later)).toEqual({});
  expect(groupOf(store.read(later), later, "P2")).toBe("needsYou");
  box.set(SNOOZE_KEY, "{not json");
  expect(store.read(later)).toEqual({});
});

test('Quote quotes a thread as Re: "title" (@terminal|thread): and merges into a draft once', () => {
  const q1 = quoteTextFor({ thread: "WEB-DIST", title: "确认构建产物入库方式", terminal: "t7" });
  const q2 = quoteTextFor({ thread: "WEB-HIST", title: "前十明星候选页", terminal: null });
  expect([q1, q2]).toEqual(['Re: "确认构建产物入库方式" (@t7): ', 'Re: "前十明星候选页" (WEB-HIST): ']);
  expect(mergeQuoteText("", q1)).toBe(q1);
  expect(mergeQuoteText(q1, q1)).toBe(q1);
  expect(mergeQuoteText("先看这个", q2)).toBe("先看这个\n" + q2);
});

test("state() carries hc terminal status, so the Web Threads tab files an idle terminal with handed-in evidence under Unverified", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "serve-idle-")), "feed-v2.jsonl");
  const env = { FEED_FILE: file, FEED_AUTHOR: "orch", FEED_TERMINAL: "t0" };
  await run(["post", "--repo", "r", "--title", "Ship", "--thread", "S"], { env });
  await run(["dispatch", "S", "--worker", "w", "--terminal", "t9", "--accept", "x"], { env, exec: async () => ({ code: 0, stdout: "{}", stderr: "" }) });
  await run(["reply", "S", "--kind", "evidence", "--cmd", "bun test", "--exit", "0", "--head", "abc1234", "done"], { env: { ...env, FEED_AUTHOR: "w", FEED_TERMINAL: "t9" } });
  const at = async (status) => {
    const s = await state(file, { env: {}, hcData: { list: [{ address: "t9", state: "live", status }], sig: status } });
    const t = s.threads.find((x) => x.thread === "S");
    return { t, group: Object.entries(deliverableGroups(s.threads, s.events, {})).find(([, v]) => Array.isArray(v) && v.some((c) => c.thread.thread === "S"))?.[0] };
  };
  const idle = await at("idle");
  expect(idle.t).toMatchObject({ status: "LIVE:t9", terminal_status: "idle" });
  expect(idle.group).toBe("unverified");
  expect((await at("working")).group).toBe("live");
});

test("state() carries hc terminal_status blocked: the thread leaves Live for Unverified and badges a loud Blocked; the built page folds non-Live rows", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "serve-tblocked-")), "feed-v2.jsonl");
  const env = { FEED_FILE: file, FEED_AUTHOR: "orch", FEED_TERMINAL: "t0" };
  await run(["post", "--repo", "r", "--title", "Stuck on trust prompt", "--thread", "K"], { env });
  await run(["dispatch", "K", "--worker", "w", "--terminal", "t9", "--accept", "x"], { env, exec: async () => ({ code: 0, stdout: "{}", stderr: "" }) });
  await run(["reply", "K", "--kind", "progress", "editing"], { env: { ...env, FEED_AUTHOR: "w", FEED_TERMINAL: "t9" } });
  const at = async (status) => {
    const s = await state(file, { env: {}, hcData: { list: [{ address: "t9", state: "live", status }], sig: status } });
    const t = s.threads.find((x) => x.thread === "K"), g = deliverableGroups(s.threads, s.events, {});
    return { t, card: [...g.live, ...g.unverified].find((c) => c.thread.thread === "K"), group: g.live.some((c) => c.thread.thread === "K") ? "live" : "unverified" };
  };
  const stuck = await at("blocked");
  expect(stuck.t).toMatchObject({ status: "LIVE:t9", terminal_status: "blocked" });
  expect(stuck.group).toBe("unverified");
  expect(cardStatus(stuck.card, "unverified")).toEqual({ label: "Blocked", tone: "blocked", terminal: true });
  expect(compactRow(stuck.card, "unverified").label).toBe("Blocked");
  const fine = await at("working");
  expect(fine.group).toBe("live");
  expect(cardStatus(fine.card, "live")).toEqual({ label: "Live", tone: "working" });
  expect(isCompactGroup("live")).toBe(false);
  expect(isCompactGroup("unverified")).toBe(true);
  const html = readFileSync(join(import.meta.dir, "../web/dist/index.html"), "utf8");
  for (const s of ["data-compact-row", "data-row-time", "data-terminal-blocked", "Terminal blocked: @"]) expect(html).toContain(s);
});
