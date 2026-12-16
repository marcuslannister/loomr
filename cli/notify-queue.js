// Interrupt-free delivery: a notice (evidence, a human's answer, a worker's blocked) for a lead that is mid-turn
// (hc status "working") waits in a queue beside the feed log; serve flushes it once that terminal is free (see `holds`,
// or the oldest item waited maxWaitMs), merged into one line per terminal. Which Lead a notice goes to is judged at
// delivery and again at flush time (see `liveSnapshot`), so a restarted or handed-over Lead still gets it. A notice
// is dropped only when its repo has no live Lead left, or when it is moot by flush time (see `moot`): it would only wake the lead.
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RUNTIMES, makeRuntime, runtimeOf } from "./runtime.js";

export const queuePath = (file) => join(dirname(file), "notify-queue.jsonl");
export const pidPath = (file) => join(dirname(file), "serve.pid");

const readLines = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const appendItems = (p, items) => items.length && appendFileSync(p, items.map((i) => JSON.stringify(i) + "\n").join(""));

export function serveAlive(file) {
  try { const pid = Number.parseInt(readFileSync(pidPath(file), "utf8"), 10); if (!(pid > 0)) return false; process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}
export const writeServePid = (file) => writeFileSync(pidPath(file), String(process.pid));
export function clearServePid(file) {
  try { if (readFileSync(pidPath(file), "utf8").trim() === String(process.pid)) unlinkSync(pidPath(file)); } catch {}
}

// One O_APPEND write of one line: concurrent writers never interleave.
// kind: evidence | reply | blocked; text: what the notice says after the thread id. role "lead" (the default): `to` is
// only where the notice was headed, and the flush sends it to whichever Lead of `repo` (else of the thread's repo) is live then.
export const enqueueNotification = (file, { to, runtime, thread, repo = null, role = "lead", kind = "evidence", summary, text = `evidence ready (${summary})`, msg, ts = new Date().toISOString() }) =>
  appendItems(queuePath(file), [{ to, runtime, thread, repo, role, kind, summary, text, msg, ts }]);

// Receipts of raw sends that reached their terminal (`send --raw`, then `reply --role human`, are two commands, run by
// serve or by the panel): only a receipt lets the lead's copy say the worker already has the answer. Text is
// kept as a hash; the file starts over at 64 KB, and a lost receipt only makes the copy say "not sent".
const RECEIPT_MS = 60_000;
const receiptPath = (file) => join(dirname(file), "raw-sent.jsonl");
const textHash = (text) => String(Bun.hash(text));
export function recordRawSend(file, to, text, now = Date.now()) {
  try {
    const p = receiptPath(file), line = JSON.stringify({ to, text: textHash(text), ts: now }) + "\n";
    if ((statSync(p, { throwIfNoEntry: false })?.size ?? 0) > 64 * 1024) writeFileSync(p, line); else appendFileSync(p, line);
  } catch {}
}
export function wasRawSent(file, to, text, now = Date.now()) {
  try { const h = textHash(text); return readLines(receiptPath(file)).some((r) => r.to === to && r.text === h && Math.abs(now - r.ts) <= RECEIPT_MS); } catch { return false; }
}

export function formatMergedNotification(items) {
  if (items.some((i) => (i.kind ?? "evidence") !== "evidence")) return formatMixed(items);
  const by = new Map();
  for (const i of items) by.set(i.thread, { summary: i.summary, n: (by.get(i.thread)?.n ?? 0) + 1 });
  const part = ([t, { summary, n }]) => `${t} (${summary})${n > 1 ? " ×" + n : ""}`;
  const all = [...by];
  if (all.length === 1) { const [t, { summary, n }] = all[0]; return `<loomr> ${t} evidence ready (${summary})${n > 1 ? " ×" + n : ""} · loomr show ${t}`; }
  return `<loomr> ${all.length} threads evidence ready: ${all.map(part).join(" · ")} · loomr show <T>`;
}

// Evidence and blocked keep the latest text per thread; every distinct human answer is listed, none hides another.
function formatMixed(items) {
  const by = new Map();
  for (const i of items) {
    const kind = i.kind ?? "evidence", text = i.text ?? `evidence ready (${i.summary})`, k = [i.thread, kind, kind === "reply" ? text : ""].join("\0");
    by.set(k, { thread: i.thread, text, n: (by.get(k)?.n ?? 0) + 1 });
  }
  const parts = [...by.values()], threads = new Set(parts.map((p) => p.thread));
  const lines = parts.map(({ thread, text, n }) => `${thread} ${text}${n > 1 ? " ×" + n : ""}`);
  return `<loomr> ${parts.length > 1 ? parts.length + " notices: " : ""}${lines.join(" | ")} · loomr show ${threads.size === 1 ? parts[0].thread : "<T>"}`;
}

// Thread snapshots by id. feed.js imports this module, so feed.js is loaded lazily here (no import cycle at module
// load). Fails open: with a missing or unreadable log no notice is moot.
export async function feedThreads(file) {
  try {
    if (!existsSync(file)) return new Map();
    const { readEvents, foldThreads } = await import("./feed.js");
    return new Map(foldThreads(await readEvents(file)).map((t) => [t.thread, t]));
  } catch { return new Map(); }
}

const bare = (t) => String(t ?? "").replace(/^hc:/, "");
const mtimeOf = (p) => { try { return statSync(p).mtimeMs; } catch { return Number.NaN; } };

// One look at the live terminals, for one delivery or one flush: a single `hc ls` (another runtime is asked only when a
// terminal of it is named), the Lead lists cached per repo. Nothing here throws on a missing hc or a bad marker.
// lead({ repo, preferred, runtime, since }) → { to, runtime, status } | null, the Lead a notice goes to now:
//   - `preferred` (the thread's dispatcher, or where a queued notice was headed) while it is live and no guarded Lead of
//     the repo started after it did (a restart beside it, `loomr lead --force`);
//   - else the newest live guarded Lead of the repo (latest start first, then listLiveOrchestrators' order);
//   - null when neither exists: nobody to tell.
// Only a guarded Lead (a marker from `loomr lead` or `loomr guard on`) is ever chosen in place of `preferred`: any other
// top-level agent in the repo's checkout may be a person's unrelated session, and a notice typed into it would derail it.
// A Lead's start is its marker's `ts` (the marker's mtime when it has none: a rename rewrites the file, so mtime comes
// second). An unguarded `preferred` has no marker; it was running when it dispatched, so `since` (the dispatch time)
// stands in for its start, and without it nothing supersedes it.
export function liveSnapshot({ file, env = process.env, exec } = {}) {
  const lives = new Map(), leads = new Map();
  let terminals = null, starts = null;
  const bridge = () => import("./orch-bridge.js"); // lazy: orch-bridge imports feed.js, which imports this module
  const hcList = async () => (terminals ??= await (await bridge()).hcTerminals(exec));
  const live = async (runtime) => {
    if (!lives.has(runtime)) lives.set(runtime, runtime === "hc" ? new Map(RUNTIMES.hc.live({ terminals: await hcList() })) : await makeRuntime(runtime, { env, exec }).liveStatus());
    return lives.get(runtime);
  };
  const leadsOf = async (repo) => {
    if (!leads.has(repo)) leads.set(repo, repo ? await (await bridge()).listLiveOrchestrators({ file, env, exec, repo, terminals: await hcList() }) : []);
    return leads.get(repo);
  };
  const startOf = async (id) => {
    if (!starts) {
      starts = new Map();
      try {
        const { markerOf, terminalMarkers } = await import("./guard.js");
        for (const m of terminalMarkers(file)) {
          const t = bare(m.terminal), s = Date.parse(m.ts ?? "") || mtimeOf(markerOf(file, m.terminal));
          if (Number.isFinite(s) && !(starts.get(t) >= s)) starts.set(t, s);
        }
      } catch {}
    }
    return starts.get(bare(id)) ?? null;
  };
  async function lead({ repo = null, preferred = null, runtime = null, since = null } = {}) {
    let newest = null, top = -Infinity;
    for (const l of await leadsOf(repo)) {
      if (!l.guarded) continue;
      const s = (await startOf(l.terminal)) ?? -Infinity;
      if (!newest || s > top) { newest = l; top = s; }
    }
    if (preferred) {
      const rt = runtime ?? runtimeOf(preferred), map = await live(rt), key = [preferred, bare(preferred)].find((k) => map.has(k));
      if (key !== undefined) {
        const own = (await startOf(preferred)) ?? (Date.parse(since ?? "") || Infinity);
        if (!newest || bare(newest.terminal) === bare(preferred) || !(top > own)) return { to: preferred, runtime: rt, status: map.get(key) ?? null };
      }
    }
    return newest ? { to: newest.terminal, runtime: "hc", status: newest.status ?? null } : null;
  }
  return { live, lead };
}

// A terminal that takes no notice now: mid-turn ("working"), or asking a question or a permission ("blocked", where hc
// refuses text and a line typed in would land in that dialog).
export const holds = (status) => status === "working" || status === "blocked";

// Nothing left to act on: the thread is retired, its evidence is verified, or its question is already answered.
// A human's answer on a verified thread still stands.
const moot = (t, kind = "evidence") => Boolean(t && (t.retired || (kind === "evidence" && t.verified) || (kind === "blocked" && !t.blocked_kind)));

export async function flushNotifyQueue({ file, env = process.env, exec, now = Date.now(), maxWaitMs = 5 * 60 * 1000 } = {}) {
  const q = queuePath(file), claim = q + "." + process.pid + ".flushing";
  if (!existsSync(q)) return { sent: 0, dropped: 0, pending: 0 };
  try { renameSync(q, claim); } catch { return { sent: 0, dropped: 0, pending: 0 }; } // claim the batch; new appends start a fresh file
  const items = readLines(claim), groups = new Map(), keep = [];
  let sent = 0, dropped = 0, snap = null;
  const threads = items.length ? await feedThreads(file) : new Map();
  for (const i of items) {
    const t = threads.get(i.thread);
    if (moot(t, i.kind)) { dropped++; continue; }
    // Where it goes now, not where it was headed: a Lead that restarted or was handed over takes its predecessor's queue.
    let dest;
    try {
      snap ??= liveSnapshot({ file, env, exec });
      dest = (i.role ?? "lead") === "lead"
        ? await snap.lead({ repo: i.repo ?? t?.repo ?? null, preferred: i.to, runtime: i.runtime, since: t?.dispatched_at ?? null })
        : (await snap.live(i.runtime)).has(i.to) ? { to: i.to, runtime: i.runtime, status: (await snap.live(i.runtime)).get(i.to) ?? null } : null;
    } catch { keep.push(i); continue; }
    if (!dest) { dropped++; continue; }
    const k = dest.runtime + "\0" + dest.to;
    if (!groups.has(k)) groups.set(k, { dest, items: [] });
    groups.get(k).items.push({ ...i, to: dest.to, runtime: dest.runtime });
  }
  for (const { dest: { to, runtime, status }, items: group } of groups.values()) {
    try {
      const oldest = Math.min(...group.map((i) => Date.parse(i.ts) || now));
      if (holds(status) && now - oldest < maxWaitMs) { keep.push(...group); continue; }
      if ((await makeRuntime(runtime, { env, exec }).send(to, formatMergedNotification(group))).ok) sent += group.length; else keep.push(...group);
    } catch { keep.push(...group); }
  }
  // An append that opened the old path just before the rename landed in the claim file after we read it: keep it too.
  const late = readLines(claim).slice(items.length);
  try { unlinkSync(claim); } catch {}
  appendItems(q, [...keep, ...late]);
  return { sent, dropped, pending: keep.length + late.length };
}
