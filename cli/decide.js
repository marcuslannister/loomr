// Optional decision model: a closed-set classifier that answers yes/no, choice and score questions in one cheap call.
// Off unless decision.provider (config file) or LOOMR_DECISION_PROVIDER names a provider and its API key is set. Every
// failure (off, no key, network, timeout, non-2xx, a malformed answer) comes back as {ok: false, fallback: true, reason},
// never as a throw, so a caller without a decision model works exactly as before: the agent decides itself.
// This module imports nothing from loomr; a new provider is one more entry in PROVIDERS.

export const DEFAULT_TIMEOUT_MS = 2000;
export const QUESTION_TYPES = ["noul", "choice", "score"];
const ID = /^[A-Za-z0-9_-]{1,64}$/, MAX_QUESTIONS = 1000, MAX_INPUT = 16000;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const isProb = (v) => typeof v === "number" && v >= 0 && v <= 1;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

class Fallback extends Error {}
const off = (reason) => ({ ok: false, fallback: true, reason });

// Questions use the Gemini Decisions shape, loomr's own: {id: {type, instructions, criteria}}.
//   noul: criteria optional, {true_description, false_description} · choice: {option: description} (2+)
//   score: [lowest, ..., highest] (2+)
// null when they are usable, else what is wrong.
export function checkQuestions(questions) {
  if (!isObj(questions)) return "questions must be an object of {id: {type, instructions, criteria}}";
  const ids = Object.keys(questions);
  if (!ids.length || ids.length > MAX_QUESTIONS) return "questions needs 1 to " + MAX_QUESTIONS + " entries";
  for (const id of ids) {
    const q = questions[id];
    if (!ID.test(id)) return "question id " + JSON.stringify(id) + " must be 1-64 of A-Z a-z 0-9 _ -";
    if (!isObj(q) || !QUESTION_TYPES.includes(q.type)) return id + ": type must be " + QUESTION_TYPES.join("|");
    if (!text(q.instructions)) return id + ": instructions must be a non-empty string";
    if (q.type === "choice" && (!isObj(q.criteria) || Object.keys(q.criteria).length < 2 || !Object.values(q.criteria).every((d) => typeof d === "string"))) return id + ": a choice needs criteria {option: description} with 2 or more options";
    if (q.type === "score" && (!Array.isArray(q.criteria) || q.criteria.length < 2 || !q.criteria.every(text))) return id + ": a score needs criteria [lowest, ..., highest] with 2 or more levels";
    if (q.type === "noul" && q.criteria !== undefined && !isObj(q.criteria)) return id + ": a noul's criteria, if any, is {true_description, false_description}";
  }
  return null;
}

// One answer per question, the same shape for every provider: {type, value, confidence, probabilities}.
//   noul: value true|false, probabilities {yes, no} · choice: value the option, probabilities {option: p}
//   score: value the probability-weighted level index (0 = lowest), probabilities {"0": p, ...}
function normalize(raw, questions) {
  if (!isObj(raw) || !isObj(raw.answers)) throw new Fallback("malformed response: no answers object");
  const out = {};
  for (const [id, q] of Object.entries(questions)) {
    const a = raw.answers[id], bad = (why) => new Fallback("malformed response: " + id + " " + why);
    if (!isObj(a) || a.type !== q.type) throw bad("is missing or not a " + q.type);
    if (!isProb(a.confidence)) throw bad("has no confidence in 0..1");
    if (q.type === "noul") {
      if (!isProb(a.noul)) throw bad("has no noul probability");
      out[id] = { type: "noul", value: a.noul >= 0.5, confidence: a.confidence, probabilities: { yes: a.noul, no: 1 - a.noul } };
    } else if (q.type === "choice") {
      if (!Object.hasOwn(q.criteria, a.choice)) throw bad("chose an option that was not offered");
      out[id] = { type: "choice", value: a.choice, confidence: a.confidence, probabilities: isObj(a.probabilities) ? a.probabilities : null };
    } else {
      if (typeof a.score !== "number" || a.score < 0 || a.score > q.criteria.length - 1) throw bad("has no score in range");
      out[id] = { type: "score", value: a.score, confidence: a.confidence, probabilities: isObj(a.probabilities) ? a.probabilities : null };
    }
  }
  return out;
}

async function postJson(fetchFn, url, headers, body, signal) {
  let res;
  try { res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal }); }
  catch (e) { throw new Fallback(e?.name === "AbortError" || e?.name === "TimeoutError" ? "timed out" : "network error: " + clip(String(e?.message ?? e), 160)); }
  if (!res.ok) {
    const detail = await res.text().then((t) => clip(t.replace(/\s+/g, " ").trim(), 160), () => "");
    throw new Fallback("HTTP " + res.status + (detail ? ": " + detail : ""));
  }
  try { return await res.json(); } catch { throw new Fallback("response is not JSON"); }
}

// keyEnv: the variable holding the credential. ask: posts the questions, returns the provider's raw JSON.
export const PROVIDERS = {
  "gemini-decision-2": {
    keyEnv: "GEMINI_API_KEY",
    model: "gemini-decision-2",
    about: "Gemini Decisions API (POST {GEMINI_BASE_URL}/v1beta/decisions)",
    ask: ({ input, questions, key, env, fetch, signal }) => {
      const base = (text(env.GEMINI_BASE_URL) ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
      return postJson(fetch, base + "/v1beta/decisions", { "x-goog-api-key": key }, { model: "gemini-decision-2", input, questions }, signal);
    },
  },
};
export const PROVIDER_NAMES = Object.keys(PROVIDERS);

// Which provider is on, and why not. file is the parsed config file ({} when there is none), from names it.
// {active, provider, from, keyEnv, light_model, heavy_model, reason}. The key itself never leaves env.
export function decisionSettings(env = {}, file = {}, from = "config") {
  const d = isObj(file?.decision) ? file.decision : {}, byEnv = text(env.LOOMR_DECISION_PROVIDER);
  const provider = byEnv ?? text(d.provider), base = { provider, from: byEnv ? "LOOMR_DECISION_PROVIDER" : provider ? from : null, keyEnv: null, light_model: text(d.light_model), heavy_model: text(d.heavy_model) };
  const no = (reason) => ({ active: false, ...base, reason });
  if (!provider || provider === "off") return no("no decision model: set decision.provider or LOOMR_DECISION_PROVIDER");
  const p = PROVIDERS[provider];
  if (!p) return no("unknown decision provider \"" + provider + "\": pick " + PROVIDER_NAMES.join("|"));
  base.keyEnv = p.keyEnv;
  return text(env[p.keyEnv]) ? { active: true, ...base, reason: null } : no(p.keyEnv + " is not set");
}

// {ok: true, fallback: false, provider, model, answers} or {ok: false, fallback: true, reason}. Never throws, and gives
// up after timeoutMs even if a fetch ignores its abort signal.
export async function decide({ input, questions }, { env = {}, settings = decisionSettings(env), fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!settings.active) return off(settings.reason);
  const problem = checkQuestions(questions);
  if (problem) return off(problem);
  if (typeof input !== "string" || !input.trim()) return off("input must be a non-empty string");
  const p = PROVIDERS[settings.provider];
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Fallback("timed out after " + timeoutMs + "ms")), timeoutMs); });
  try {
    const raw = await Promise.race([p.ask({ input, questions, key: text(env[p.keyEnv]), env, fetch, signal: AbortSignal.timeout(timeoutMs) }), late]);
    return { ok: true, fallback: false, provider: settings.provider, model: p.model, answers: normalize(raw, questions) };
  } catch (e) {
    return off(e instanceof Fallback ? (e.message === "timed out" ? "timed out after " + timeoutMs + "ms" : e.message) : "provider failed: " + clip(String(e?.message ?? e), 160));
  } finally { clearTimeout(timer); }
}

// The --launch router: light or heavy worker model for a task. null, and no request at all, unless a provider is
// active and both tiers are set; null on any failure, so the caller keeps its own model.
export const ROUTE_QUESTION = {
  type: "choice",
  instructions: "Which worker model tier fits this software task? Light: a small, well-scoped change. Heavy: complex work that needs deep reasoning.",
  criteria: {
    light: "Docs, copy, config, a one-file fix, a rename or unit tests for existing code",
    heavy: "Architecture or design, cross-module or multi-file changes, debugging an unknown cause, concurrency, security, performance or data migrations",
  },
};
export async function routeModel({ title, body }, { env = {}, settings = decisionSettings(env), fetch, timeoutMs } = {}) {
  if (!settings.active || !settings.light_model || !settings.heavy_model) return null;
  const input = clip(["Title: " + (title ?? ""), body ? "Body:\n" + body : ""].filter(Boolean).join("\n\n"), MAX_INPUT);
  const r = await decide({ input, questions: { tier: ROUTE_QUESTION } }, { env, settings, fetch, timeoutMs });
  if (!r.ok) return null;
  const { value: tier, confidence } = r.answers.tier;
  return { tier, model: settings[tier + "_model"], provider: r.provider, confidence };
}

// loomr decide's arguments: --input <text>|-, then --q <question> repeated, each optionally followed by
// --choice <a,b,...> or --score <lowest,...,highest>; or --questions-json <json>|- for full control. --json.
// {input, questions, json, help} or {error}. input "-" and questionsJson "-" mean stdin, for the caller to read.
export function parseDecideArgs(args) {
  const res = { input: null, questions: null, questionsJson: null, json: false, help: false }, qs = [];
  const err = (error) => ({ error });
  for (let i = 0; i < args.length; i++) {
    const a = args[i], eq = a.indexOf("="), name = a.startsWith("--") ? a.slice(2, eq < 0 ? undefined : eq) : null;
    if (a === "-h" || a === "--help") { res.help = true; continue; }
    if (a === "--json") { res.json = true; continue; }
    if (!["input", "q", "choice", "score", "questions-json"].includes(name)) return err(name ? "unknown option for decide: " + a : "decide takes no positional arguments (got: " + a + ")");
    if (eq < 0 && i + 1 >= args.length) return err("--" + name + " needs a value");
    const val = eq < 0 ? args[++i] : a.slice(eq + 1);
    if (name === "input") res.input = val;
    else if (name === "questions-json") res.questionsJson = val;
    else if (name === "q") qs.push({ type: "noul", instructions: val });
    else {
      const last = qs.at(-1);
      if (!last || last.type !== "noul" || last.criteria) return err("--" + name + " follows the --q it shapes, once");
      const items = val.split(",").map((s) => s.trim()).filter(Boolean);
      if (new Set(items).size !== items.length) return err("--" + name + " values must differ");
      Object.assign(last, name === "choice" ? { type: "choice", criteria: Object.fromEntries(items.map((o) => [o, ""])) } : { type: "score", criteria: items });
    }
  }
  if (res.help) return res;
  if (res.input === null) return err("decide needs --input <text>, or --input - for stdin");
  if (qs.length && res.questionsJson !== null) return err("pass --q or --questions-json, not both");
  if (!qs.length && res.questionsJson === null) return err("decide needs a --q <question> or --questions-json <json>");
  if (res.input === "-" && res.questionsJson === "-") return err("only one of --input and --questions-json can read stdin");
  if (qs.length) res.questions = Object.fromEntries(qs.map((q, i) => ["q" + (i + 1), q]));
  return res;
}

const pct = (p) => (typeof p === "number" ? p.toFixed(2) : "?");
export function formatDecision(r, questions) {
  if (!r.ok) return "fallback: " + r.reason + " · no decision model answered, decide yourself\n";
  const line = (id, a) => {
    const shown = a.type === "noul" ? (a.value ? "yes" : "no") : a.type === "score" ? a.value.toFixed(2) + " of 0-" + (questions[id].criteria.length - 1) : a.value;
    return id + "\t" + shown + "\tconfidence " + pct(a.confidence) + "\t" + clip(questions[id].instructions.replace(/\s+/g, " "), 80);
  };
  return Object.entries(r.answers).map(([id, a]) => line(id, a)).join("\n") + "\n" + "by " + r.provider + "\n";
}
