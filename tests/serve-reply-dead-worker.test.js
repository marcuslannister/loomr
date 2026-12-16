import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, readEvents, reduceThreads } from "../cli/feed.js";
import { serve } from "../cli/serve.js";

// Answering a BLOCKED thread from the web page when its worker terminal may be gone. The hc mock lists t9 as live only
// while box.live is set, answers every send with box.sendAnswer (default: ok), and records every call.
function fakeHc() {
  const calls = [];
  const box = { calls, live: true, sendAnswer: { code: 0, stdout: "", stderr: "" } };
  box.exec = async (cmd) => {
    calls.push(cmd);
    if (cmd[1] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: box.live ? [{ address: "t9", state: "live", status: "blocked" }] : [] }), stderr: "" };
    if (cmd[1] === "send") return box.sendAnswer;
    return { code: 0, stdout: "", stderr: "" };
  };
  return box;
}
const HC_NOT_FOUND = { code: 1, stdout: JSON.stringify({ error: { kind: "not_found", message: "no terminal t9" } }), stderr: "" };
const HC_DENIED = { code: 1, stdout: "", stderr: "hc: permission denied" };
const quietChat = { watch() {}, history: () => ({}), subscribe: () => () => {}, running: () => false };

const servers = [];
afterAll(() => { for (const s of servers) s.stop(true); });

async function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "serve-dead-")), "feed-v2.jsonl");
  const hc = fakeHc();
  const env = { FEED_FILE: file, FEED_AUTHOR: "orch", FEED_TERMINAL: "t1", LOOM_NO_NOTIFY: "1" };
  const feed = (args) => run(args, { env, exec: hc.exec, stdin: () => "" });
  await feed(["post", "--repo", "alpha", "--title", "Blocked", "--thread", "B1"]);
  await feed(["dispatch", "B1", "--worker", "w1", "--terminal", "t9", "--accept", "go"]);
  await feed(["reply", "B1", "--kind", "blocked", "--blocked-kind", "awaiting_approval", "--option", "A", "--option", "B", "--recommend", "A", "A or B?"]);
  const server = serve({ port: 0, env, exec: hc.exec, chat: quietChat, nudgeEveryMs: 0, notifyFlushMs: 0, outlineFlushMs: 0 });
  servers.push(server);
  const post = (body) => fetch("http://127.0.0.1:" + server.port + "/api/reply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  hc.calls.length = 0;
  return { file, hc, post };
}
const sends = (hc) => hc.calls.filter((c) => c[1] === "send");
const lastHuman = async (file) => (await readEvents(file)).filter((e) => e.thread === "B1" && e.kind === "reply" && e.role === "human").at(-1)?.body;
const unblocked = async (file) => !reduceThreads(await readEvents(file)).find((t) => t.thread === "B1").blocked_kind;

test("POST /api/reply on a BLOCKED thread with a live worker checks liveness, sends to the terminal and records the answer", async () => {
  const { file, hc, post } = await setup();
  const r = await post({ thread: "B1", text: "A" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, thread: "B1", sent: "t9" });
  expect(hc.calls.some((c) => c[1] === "ls")).toBe(true);
  expect(sends(hc)).toEqual([["hc", "send", "t9", "A"]]);
  expect(await lastHuman(file)).toBe("A");
  expect(await unblocked(file)).toBe(true);
});

test("POST /api/reply on a BLOCKED thread whose worker is gone records the answer without a send, 200 sent null", async () => {
  const { file, hc, post } = await setup();
  hc.live = false;
  const r = await post({ thread: "B1", text: "B" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, thread: "B1", sent: null });
  expect(sends(hc)).toEqual([]);
  expect(await lastHuman(file)).toBe("B");
  expect(await unblocked(file)).toBe(true);
});

test("POST /api/reply: a worker that dies between the liveness check and the send (not_found) still gets the answer recorded", async () => {
  const { file, hc, post } = await setup();
  hc.sendAnswer = HC_NOT_FOUND;
  const r = await post({ thread: "B1", text: "A" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, thread: "B1", sent: null });
  expect(sends(hc)).toEqual([["hc", "send", "t9", "A"]]);
  expect(await lastHuman(file)).toBe("A");
  expect(await unblocked(file)).toBe(true);
});

test("POST /api/reply: any other send failure on a live worker still fails at the send step and records nothing", async () => {
  const { file, hc, post } = await setup();
  const before = (await readEvents(file)).length;
  hc.sendAnswer = HC_DENIED;
  const r = await post({ thread: "B1", text: "A" });
  expect(r.status).toBe(502);
  expect(await r.json()).toEqual({ ok: false, step: "send", error: "hc: permission denied" });
  expect((await readEvents(file)).length).toBe(before);
  expect(await unblocked(file)).toBe(false);
});
