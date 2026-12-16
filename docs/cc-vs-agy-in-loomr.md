# 从 Loomr 源码剖析 CC (Claude Code) 与 AGY (Antigravity CLI) 的工程能力差异

> 本文所有论断与代码片段均基于 Loomr 仓库 commit `44a4332` 的真实实现，涉及 `cli/orch.js`、`cli/launch.js`、`cli/guard.js`、`cli/chat.js`、`cli/feed.js`、`cli/config.js`、`cli/orch-bridge.js` 与 `mods/loomr/agylog.js`。

---

## 一、背景：为什么 Leader / Worker 模式会把 CLI 的“可配置性”撕开

在单人交互场景下，Claude Code（简称 **CC**）和 Antigravity CLI（简称 **AGY**）看上去都是“终端里能读写代码、跑命令的 Coding Agent”，差异似乎只在模型能力和 UI 手感。

一旦把它们放进 **Loomr** 这样的多 Agent 编排系统，差距立刻从“模型层”下沉到了 **CLI 工程接口层**。Loomr 的核心拓扑是 **Leader / Worker 模式**，它对底层 Agent CLI 提出了四项硬需求：

1. **Lead 必须“只编排、不改代码”**：Lead 负责拆 thread、派 worker、审 evidence，不能一时兴起直接动手改仓库代码，但同时必须能正常执行 `loomr`、`git` 等编排和只读命令，且这些限制不能污染用户的全局配置。
2. **Worker 必须“零确认、隔离跑”**：`loomr dispatch --launch` 会为每个 thread 动态 `git worktree add` 一个全新目录，在独立终端里无人值守启动 worker，不能卡在目录信任或权限确认弹窗上。
3. **角色约束与上下文必须抗衰减**：Lead 启动时要注入角色指令与当前仓库的 L0 Brief；对话压缩（`/compact`）或清空（`/clear`）后，护栏和 L0 Brief 不能丢。
4. **编排器需要稳定的协议面与可观测性**：无论是无头流式会话（`loomr chat`），还是 Web / Herdr 侧边栏读取运行中的 Lead 对话流，外围系统都需要可预测的 Session ID、流式协议和日志定位方式。

在把 CC 和 AGY 同时接入 Loomr 的过程中，我们反复撞见同一个分水岭：**很多编排器需要的能力，CC 提供了原生的一等 CLI 配置项或完整生命周期 Hook；而 AGY 缺失对应配置入口，Loomr 只能通过 `--settings` 规则注入、prompt 拼接、运行时 Hook 兜底甚至 `lsof` 进程取证来绕行。**

---

## 二、核心差异全景对照表

| 能力维度 | Loomr 的工程需求 | CC (Claude Code) 原生方案 | AGY (Antigravity CLI) 的限制 | Loomr 源码里的替代/绕行方案 |
| :--- | :--- | :--- | :--- | :--- |
| **Lead 工具裁剪 / 禁写** | 启动时摘除文件编辑能力，保留只读与 `loomr` 命令，不改全局配置 | `--disallowedTools "Edit,Write,NotebookEdit"` 从工具集静态裁剪，再配 `PreToolUse` 拦 `Bash` 绕过 | 无工具裁剪参数，无法从 schema 摘除工具；权限规则中 `edit_file(*)` 和裸工具名均不生效 | 启动时传 `--settings '{"permissions":{"deny":["write_file(*)"]}}'`（仅此一条能同时拦 `edit_file`/`write_file`），再靠 `PreToolUse` hook 兜底 `run_command` |
| **系统提示词注入** | 将 Lead 角色约束 + L0 Brief 注入 system 层，不占 user turn | `--append-system-prompt <prompt>`（交互与 `stream-json` 模式均支持） | 无 `--append-system-prompt` 参数 | `loomr lead` 用 `-i <prompt>` 当首条用户消息发（靠文案嘱咐模型别直接开干）；`loomr chat` 将其暂存为 `s.warm`，首轮发消息时拼成 `<context>...</context>` 前缀 |
| **Worker 零确认与目录信任** | 新建 `git worktree` 后无人值守启动，不弹目录信任确认，不脏全局配置 | `claude [--model <m>] <prompt>`；无头模式 `--permission-mode bypassPermissions` | `--dangerously-skip-permissions` **无法跳过**新目录的 workspace 信任弹窗（`agy 1.5.30`） | 组合 `--settings '{"trustedWorkspaces":["<cwd>"]}'` + `--dangerously-skip-permissions` + `-i <prompt>` 做会话级目录信任 |
| **会话 ID 与护栏锚定** | 即使不在 `hc`/`rex` 终端中启动 Lead，也能精准绑定 guard marker | 启动前支持 `--session-id <uuid>`；会话内暴露 `CLAUDE_CODE_SESSION_ID` 环境变量 | 不支持启动前指定 session ID，也无等价环境变量 | `guardKey()` 在非 `hc`/`rex` 终端下对 AGY 直接返回 `null`（护栏无法武装）；仅在 `hc`/`rex` 下借 `HC_TERMINAL_ID`/`REX_BLOCK` 锚定 |
| **生命周期 Hook 覆盖面** | `PreToolUse`（禁写+信封）、`Stop`（防聊天空等人类拍板）、`SessionStart`（`compact\|clear` 重载 L0 Brief） | 三类 Hook 全部原生支持，统一装入 `~/.claude/settings.json` | Loomr 仅接入 `PreToolUse`（装入 `~/.gemini/config/hooks.json` 的 `"loomr-guard"` 命名空间下） | AGY 缺失 `Stop` 反空等护栏、`SessionStart(compact\|clear)` 自动重载 L0 Brief，以及 `hc send` 信封门禁 |
| **Hook 拒绝协议** | Hook 判定违规时阻止工具执行并向模型反馈原因 | 非零退出码 `exit 2` + stderr 文本 | **忽略非零退出码**，必须 `exit 0` 并在 stdout 输出 `{"decision":"deny","reason":"..."}` | `preToolUse()` 返回 `{ reason, agy }`，`runGuard()` 按 `no.agy` 分叉决定抛 `Exit(2)` 还是输出 JSON + `exit 0` |
| **流式 JSON 协议** | `loomr chat` 长驻进程双向收发、`--resume`、多轮分段 | `-p --input-format stream-json --output-format stream-json --include-partial-messages`，有 `message_start` 分段信号 | 需传 `-p=`；`conversation_id` 散落在三个字段；无 `message_start` 分段信号 | `cli/chat.js` 单独维护两套 `argv`/`input`/`read` 适配器，AGY 侧放弃多轮自动 `\n\n` 分段 |
| **活跃会话日志可观测性** | Web / Herdr 侧边栏通过 `flockbook-modfeed` 实时读取 Lead 对话流 | 单会话日志文件定位稳定 | 进程同时打开主会话与 subagent 的 `brain/<uuid>` 时，`modfeed` 定位失败返回 `path: null` | 专门编写 `mods/loomr/agylog.js`：用 `hc get` + `lsof` 按 `presence/*.lock` → `conversations/*.db` → `--conversation` → `brain/*` 首行 `USER_EXPLICIT` 四级倒推 |

---

## 三、逐项源码级深度拆解

### 1. 工具裁剪与 Lead 禁写：`--disallowedTools` vs `--settings` 规则 + Hook 兜底

Loomr 启动交互式 Lead 的核心命令组装在 `cli/orch.js`：

```js
// cli/orch.js:7-20
export const DENIED = "Edit,Write,NotebookEdit";
// AGY: the one rule that stops both edit_file and write_file (edit_file(*) and bare names match nothing); it is added to
// the user's own permissions for this session only, and run_command stays as it was.
export const AGY_SETTINGS = JSON.stringify({ permissions: { deny: ["write_file(*)"] } });

export const ORCH_AGENTS = {
  claude: ({ model, prompt, session }) => [
    "claude", "--disallowedTools", DENIED,
    ...(model ? ["--model", model] : []),
    ...(session ? ["--session-id", session] : []),
    "--append-system-prompt", prompt,
  ],
  agy: ({ model, prompt }) => [
    "agy", "--settings", AGY_SETTINGS,
    ...(model ? ["--model", model] : []),
    "-i", prompt,
  ],
  // Codex has no flag that takes apply_patch away, and -s read-only stops loomr, hc and git too: its PreToolUse hook blocks
  // the edits, and the role sits in developer_instructions, which compaction keeps. A JSON string is a TOML one.
  // --no-daemon: in the shared background server the hook could not tell this terminal from another.
  codex: ({ model, prompt, role }) => [
    "codex", "--no-daemon", "-c", "developer_instructions=" + JSON.stringify(role),
    ...(model ? ["-m", model] : []), prompt,
  ],
  pi: ({ model, prompt }) => ["pi", ...(model ? ["--model", model] : []), prompt],
};
```

这里能非常清楚地看到三个层次的差距：

- **CC 的做法是“工具集裁剪（Schema-level）”**：`--disallowedTools "Edit,Write,NotebookEdit"` 直接把三个写文件工具从模型可见的工具列表中移除。模型根本不会去尝试调用它们，既省了无效的 tool call 轮次，也不需要跟模型反复拉扯权限拒绝。对于通过 shell 绕过（如 `echo ... > a.js`、`tee`、`sed -i`），Loomr 再用 `PreToolUse` hook 做第二道防线。
- **AGY 的做法是“会话级权限规则 + 运行时 Hook”**：AGY 没有工具裁剪参数，只能通过 `--settings` 传入一个仅对当前会话生效的 JSON 片段（好处是不修改用户的全局配置文件）。但源码第 8 行注释记录了一个非常隐蔽的实测坑点：**在 AGY 的权限匹配器里，`edit_file(*)` 和裸工具名都匹配不到任何东西，唯一能同时拦住 `edit_file` 和 `write_file` 的规则是 `write_file(*)`**。
- **对比 Codex**：Codex 甚至没有局部禁写开关——`-s read-only` 是一刀切沙箱，会把 `loomr`、`hc`、`git` 一起封死，因此 Codex 连文件编辑都只能 100% 依赖 `PreToolUse` hook（并且被迫加 `--no-daemon`，否则共享后台 `codex app-server` 会让 hook 无法分辨当前调用来自哪个终端，见 `cli/guard.js:206-217` 的 `inCodexServer()` 进程树回溯）。

**绕行代价**：权限拦截（deny rule）和 Hook 拦截都发生在模型**已经决定调用工具之后**。模型看到工具定义里明明有 `edit_file`/`write_file`，依然会产生调用冲动，撞墙后再根据报错改道，平白浪费 token 和推理轮次；而且依赖 `write_file(*)` 匹配 `edit_file` 属于对 AGY 内部规则实现的隐式耦合，上游一旦调整匹配语义就会静默失效。

---

### 2. 系统提示词注入：`--append-system-prompt` vs `-i` 与 `<context>` 前缀拼接

Lead 启动时必须拿到两段信息：角色约束（`ORCH_ROLE` / `ROLE`）和当前仓库的 L0 Brief。

- **在交互式 `loomr lead` 中**（`cli/orch.js:11-14`）：
  - CC 直接走 `--append-system-prompt <prompt>`：内容进入 system prompt，不覆盖用户原有配置，也不触发首轮对话，启动后安静等待人类输入。
  - AGY 没有对应的系统提示词追加参数，只能走 `-i <prompt>` 把角色说明和 L0 Brief 当作**第一条用户输入**喂进去。为此 `ORCH_ROLE` 不得不专门补了一句防御性措辞：
    > `The L0 brief below is a map, not a task: wait for the user, then answer in their language.`
    即便如此，AGY 启动后仍然会消耗一次模型回复来“确认收到”。
- **在无头流式 `loomr chat` 中**（`cli/chat.js:7-28, 61-67, 82-88`），差异更加赤裸：

```js
// cli/chat.js:7-21 (精简)
export const AGENTS = {
  claude: {
    system: true,
    argv: (sid, sys) => ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions", "--model", "opus", ...(sys ? ["--append-system-prompt", sys] : []), ...(sid ? ["--resume", sid] : [])],
    // ...
  },
  agy: {
    argv: (sid) => ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions", ...(sid ? ["--resume", sid] : []), "-p="],
    // ...
  },
};

// cli/chat.js:61-67 & 85-87
const pump = (s) => {
  if (s.turn || !s.queue.length || s.dead) return;
  s.turn = { ...s.queue.shift(), text: "" };
  const input = s.warm ? `<context>\n${s.warm}\n</context>\n\n${s.turn.input}` : s.turn.input;
  s.warm = "";
  s.proc.write(JSON.stringify(AGENTS[s.agent].input(input)) + "\n");
};

const sys = (ROLE(repo) + "\n\n" + (await brief(repo).catch(() => ""))).trim();
s.warm = AGENTS[agent].system ? "" : sys;
s.proc = spawn(AGENTS[agent].argv(s.sid, AGENTS[agent].system ? sys : null), { cwd: cwdOf(repo), env: { ...env } });
```

**绕行代价**：
1. **指令层级降级**：system prompt 退化为首轮 user message 里的 `<context>` 块，在多轮长对话中指令权重弱于真正的 system prompt，也更容易在上下文压缩时被摘要掉。
2. **附着对象不可控**：`loomr chat` 里排队的消息有 `human` 和 `ipc`（worker 汇报 evidence）两种来源；如果首条到达队列的是 `ipc` 消息，整个 Lead 角色定义就被贴在了 IPC 通知上。
3. **顺带一提 Codex 的另一种坑**（`cli/orch.js:30-33`）：Codex 虽然有 `-c developer_instructions=...`（且 compaction 会保留它），但 `-c` 是**覆盖**而非追加，Loomr 只好自己先去读 `~/.codex/config.toml` 解析出用户原有的 `developer_instructions` 再手动拼接。可见 `--append-system-prompt` 的“追加语义”本身就是编排器刚需。

---

### 3. Worker 零确认启动与目录信任：`--dangerously-skip-permissions` 不够用

`loomr dispatch --launch` 会通过 `ensureWorktree()` 为每个 thread 创建独立目录 `<repo>-<slug>`，再调用 `cli/launch.js` 里的 `AGENTS` 生成启动命令：

```js
// cli/launch.js:5-12
export const AGENTS = {
  claude: (model, prompt) => ["claude", ...(model ? ["--model", model] : []), prompt],
  codex: (model, prompt) => ["codex", ...(model ? ["-m", model] : []), prompt],
  // AGY asks to trust each new directory, and --dangerously-skip-permissions alone does not answer that (agy 1.5.30).
  // The worktree is trusted through --settings, which lasts for this session and never touches the user's settings.json.
  agy: (model, prompt, cwd) => [
    "agy",
    ...(model ? ["--model", model] : []),
    "--settings", JSON.stringify({ trustedWorkspaces: [cwd] }),
    "--dangerously-skip-permissions",
    "-i", prompt,
  ],
  pi: (model, prompt) => ["pi", ...(model ? ["--model", model] : []), prompt],
};
```

这里的工程发现很具体：
- **AGY 的双层确认陷阱**：在 `agy 1.5.30` 中，即使显式传了 `--dangerously-skip-permissions`，只要进入一个新创建的 `git worktree` 目录，AGY 依然会停下来询问用户是否信任该工作区。对于无人值守派发的 worker，这意味着进程直接卡死在首屏。
- **Loomr 的解法**：利用 `--settings` 的会话级覆盖能力，动态把当前 `cwd` 塞进 `trustedWorkspaces: [cwd]`。这样既跳过了信任弹窗，又避免了把成百上千个临时 worktree 路径永久写进用户的 `settings.json`。
- **CC 侧的一个配置差异**（`cli/feed.js:652`）：Loomr 对 CC worker 额外加了一条硬校验——`--launch with claude needs --model <m>`，未指定模型（且未配置 `worker.model`）时拒绝启动；而 AGY/Codex/Pi 允许缺省走 CLI 自身默认模型。此外在 `cli/config.js:8-9` 中，Loomr 默认 `lead` 优先顺序是 `["agy", "claude", "codex", "pi"]`，而 `worker` 优先顺序是 `["claude", "codex", "agy", "pi"]`。

---

### 4. 会话标识（Session ID）与护栏锚定：为什么 AGY 在外部终端里无法武装 Hook

Loomr 的 Lead 护栏通过 `.state/orchestrators/<key>` 里的 marker 文件来判断“当前这个调用是不是来自受保护的 Lead 会话”。问题在于：**启动前如何给即将启动的 Agent 进程分配一个 Hook 运行时也能认出来的 `<key>`？**

看 `cli/orch.js:22-28`：

```js
// Guard key: the terminal the lead runs in (hc or rex, which Herdr pins by the marker's terminal);
// outside a terminal claude gets a fresh --session-id to key the marker; agy and codex take no id, so nothing arms their hook there.
export function guardKey(agent, env, uuid = () => crypto.randomUUID()) {
  const terminal = env.HC_TERMINAL_ID || env.REX_BLOCK || null;
  if (terminal) return { session: terminal, terminal, own: false };
  return agent === "claude" ? { session: uuid(), terminal: null, own: true } : null;
}
```

以及 `cli/feed.js:606`：

```js
const session = v.session ?? env.CLAUDE_CODE_SESSION_ID ?? env.HC_TERMINAL_ID ?? env.REX_BLOCK;
```

- **CC 的闭环设计**：
  1. 启动前，编排器可以自己生成一个 UUID，通过 `--session-id <uuid>` 注入给 CC，并立刻用这个 UUID 写好 marker 文件；
  2. 运行中，CC 在每次 Hook 回调的 JSON 里传回同一个 `session_id`，同时在子命令环境里暴露 `CLAUDE_CODE_SESSION_ID`，让 `loomr guard on/off/status` 零参数即可自定位。
- **AGY 的缺口**：
  - AGY 不支持启动时外部指定 session ID，也不向 shell 环境注入当前会话 ID。
  - 因此在 Herdr（`HC_TERMINAL_ID`）或 Rex（`REX_BLOCK`）托管的终端里，Loomr 只能退而求其次用**终端 ID**做代理 key；而一旦用户在普通终端（如 iTerm2 / Ghostty / tmux）里直接跑 `loomr lead --agent agy`，`guardKey()` 直接返回 `null`——**AGY 的 `PreToolUse` hook 根本无法被武装**，此时 Lead 禁写就只剩下 `--settings` 里的 `write_file(*)`，而 `run_command` 里的代码改写将完全失去护栏。

---

### 5. 生命周期 Hook：覆盖面、Payload、拒绝协议与配置文件的四重分裂

这是 `cli/guard.js` 与 `cli/feed.js` 里适配代码最密集的区域。

#### (1) Hook 事件覆盖面：3 个 vs 1 个

看 `cli/guard.js:332-358` 与 `cli/feed.js:589-599`：

```js
// cli/guard.js:332-342 (CC 安装逻辑)
export function install(settingsPath, bin) {
  const doc = readHooks(settingsPath), settings = doc.json;
  settings.hooks ??= {};
  for (const [event, sub, extra, timeout] of [
    ["PreToolUse", "guard", { matcher: HOOK_MATCHER }, 5],
    ["Stop", "guard stop", {}, 5],
    ["SessionStart", "guard brief", { matcher: BRIEF_MATCHER }, 10],
  ]) {
    // ...
  }
}

// cli/guard.js:8-11 & 346-358 (AGY / Codex 仅装 PreToolUse)
export const AGENT_HOOKS = {
  agy: { key: "loomr-guard", matcher: "edit_file|write_file|run_command" },
  codex: { key: "hooks", matcher: "apply_patch|Bash" },
};
```

CC 原生提供了编排器最关键的三个生命周期切面，而 AGY 在 Loomr 中只覆盖了第一个：

1. **`PreToolUse`**：两边都有，但 CC 侧额外承担了 `envelopeVerdict()`（`cli/guard.js:196-204`），强制拦截裸 `hc send` 并要求加 `<hc>` / `<loomr>` 信封；AGY 和 Codex 侧未启用信封门禁（`cli/guard.js:221`），且 AGY/Codex 的护栏会连同其 subagent 一起拦截，而 CC 通过 `if (!input || input.agent_id) return null` 精确区分了主会话和 subagent（`cli/guard.js:191`）。
2. **`Stop`（AGY 缺失）**：`stopHook()`（`cli/guard.js:234-240`）用正则 `ASKS` 检测 Lead 最后一条回复是否在聊天里问人类拍板（如“等你拍板”、“选 A 还是 B”、“your call”、“should I”），如果过去 10 分钟（`STOP_WINDOW_MS = 600_000`）内 Inbox 里并没有未结案的 `blocked` 事件，就用 `exit 2` 把 Lead 打回去继续干活或先发正式的 `blocked` 事件。**没有 `Stop` hook，AGY 作为 Lead 一旦在聊天里随口问一句“要不要我继续？”，整条流水线就会静默停摆，且 Inbox 里毫无记录。**
3. **`SessionStart(compact|clear)`（AGY 缺失）**：`briefHook()`（`cli/guard.js:242-262`）在 CC 执行 `/compact` 或 `/clear` 后自动触发，把最新的 L0 Brief 通过 `hookSpecificOutput.additionalContext` 塞回上下文；遇到 `/clear` 换新 `session_id` 时，还会通过 `inherit()` 自动把旧 marker 重命名迁移到新会话。**AGY 缺失这个切面，意味着长会话压缩或清空后，L0 Brief 不会自动重载，Lead 容易“失忆”。**

#### (2) Payload 结构与拒绝协议：`exit 2` vs `exit 0 + JSON`

```js
// cli/guard.js:219-232
// AGY names the call in `toolCall` and is refused by JSON on stdout (it ignores a non-zero exit);
// Claude and Codex by exit 2.
export function preToolUse(text, feedFile, home, env = {}, agent = null, shared = inCodexServer) {
  let input = null;
  try { input = JSON.parse(text); } catch {}
  const call = input?.toolCall, agy = Boolean(call) || agent === "agy";
  if (!agy && agent !== "codex") { const reason = hook(text, feedFile, home, env); return reason && { reason, agy }; }
  if (!input) return null;
  const on = (...keys) => keys.some((k) => isOrchestrator(feedFile, k));
  if (!on(input.session_id, input.conversationId, input.rootConversationId) && !(on(env.HC_TERMINAL_ID, env.REX_BLOCK) && (agy || !shared()))) return null;
  const reason = verdict(agy ? { tool_name: call?.name, tool_input: call?.args, cwd: input.cwd } : input, home);
  return reason && { reason, agy };
}

// cli/feed.js:566-570
if (!sub || sub === "check") {
  const no = guardMod.preToolUse(await stdin(), file, home, env, v.agent);
  if (no && !no.agy) throw new Exit(2, no.reason);
  return { code: 0, out: no ? JSON.stringify({ decision: "deny", reason: no.reason }) + "\n" : "" };
}
```

两者的协议差异一目了然：
- **字段命名**：CC 扁平使用 `tool_name` / `tool_input`（参数 `file_path`、`command`）；AGY 嵌套在 `toolCall: { name, args }` 中，工具名是 snake_case（`edit_file`、`write_file`、`run_command`），参数名却是 PascalCase（`Path`、`CommandLine`，见 `cli/guard.js:172, 175`）。
- **拒绝信号**：CC（以及 Codex）遵循 Unix 惯例，以 `exit 2` 表示拒绝、stderr 传原因；AGY **直接忽略非零退出码**，必须 `exit 0` 并在 stdout 输出 `{"decision":"deny","reason":"..."}`。如果编排器不知道这一点而按常规抛非零退出码，AGY 会把违规工具直接放行。
- **配置文件组织**（`cli/guard.js:346-367`）：CC 把 hook 写在 `~/.claude/settings.json` 的顶层 `hooks` 里；AGY 单独放在 `~/.gemini/config/hooks.json`，且支持按自定义顶层 key（`"loomr-guard"`）做命名空间隔离。客观说，AGY 的**独立文件 + 命名空间 key** 在多工具共存和干净卸载（`uninstall`）上反而比 CC 混在全局 `settings.json` 里更清爽，但这也迫使 Loomr 维护两套安装/卸载读写逻辑。

---

### 6. 流式 JSON 协议（`stream-json`）：同名的参数，不同的线协议

在 `cli/chat.js` 中，CC 和 AGY 都宣称支持 `--input-format stream-json --output-format stream-json` 与 `--resume <sid>`，但实际线协议（wire protocol）几乎没有重合字段：

```js
// cli/chat.js:7-28
export const AGENTS = {
  claude: {
    system: true,
    argv: (sid, sys) => ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions", "--model", "opus", ...(sys ? ["--append-system-prompt", sys] : []), ...(sid ? ["--resume", sid] : [])],
    input: (text) => ({ type: "user", message: { role: "user", content: text } }),
    read: (o) => ({
      session: o.session_id ?? null,
      delta: o.type === "stream_event" && o.event?.type === "content_block_delta" && o.event.delta?.type === "text_delta" ? o.event.delta.text : null,
      next: o.type === "stream_event" && o.event?.type === "message_start",
      done: o.type === "result" ? { text: typeof o.result === "string" ? o.result : "", error: o.is_error ? o.result || o.subtype || "error" : null } : null,
    }),
  },
  agy: {
    argv: (sid) => ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions", ...(sid ? ["--resume", sid] : []), "-p="],
    input: (text) => ({ event: "user", message: { content: text } }),
    read: (o) => ({
      session: o.conversation_id ?? o.step_update?.conversation_id ?? o.result?.conversation_id ?? null,
      delta: o.event === "step_update" && o.step_update?.step_type === "agent_response" ? o.step_update.text_delta ?? null : null,
      done: o.event === "result" ? { text: o.result?.response ?? "", error: o.result?.status === "SUCCESS" ? null : o.result?.error || o.result?.status || "error" } : null,
    }),
  },
};
```

三个值得注意的工程细节：
1. **怪异的 `-p=`**：AGY 进入 stdin 流式模式时，必须传带等号的空值 `-p=`，而不是标准的 `-p`。
2. **分散的会话 ID**：CC 的每条事件都稳定在顶层 `o.session_id`；AGY 的 `conversation_id` 可能出现在顶层、`step_update` 内或 `result` 内，解析器必须三处兜底。
3. **缺少消息边界事件**：CC 在一轮包含多次 tool call 的回复中，每次模型重新开始输出文本都会发 `message_start`（映射为 `r.next`），Loomr 借此在前端流式渲染时自动补 `\n\n`（`cli/chat.js:73`）；AGY 只有扁平的 `step_update.text_delta`，多段文本之间没有原生边界信号。

---

### 7. 可观测性盲区：为了找回 AGY 日志而写的 `lsof` 进程考古

在 Loomr 的 Web 端（`cli/orch-bridge.js`）和 Herdr 侧边栏里，用户需要实时查看正在运行的 Lead 终端的对话记录，底层依赖 `flockbook-modfeed`。

对于 CC，日志定位非常直接；但对于 AGY，一旦 Lead 派发过 subagent，同一个 AGY 进程会同时打开多个会话的目录句柄，`flockbook-modfeed` 无法判断哪个才是当前展示给用户的主会话，只能返回 `{ type: "log", agent: "agy", path: null }`。

为了修补这个体验黑洞，Loomr 不得不专门写了 111 行的 `mods/loomr/agylog.js`（并在 `cli/orch-bridge.js:144-160` 触发重试）：

```js
// mods/loomr/agylog.js:87-96 (精简)
const got = await out(["hc", "get", terminal, "--json"], (text) => Number.isInteger(pidOf(text)));
if (!got) return null;
const info = JSON.parse(got), lsof = await out(["lsof", "-nP", "-Fn", "-p", String(pidOf(got))]);
const named = conversationOf(info.foreground?.argv) ?? conversationOf(info.argv);
for (const ids of [presentConversations(lsof), openConversations(lsof), named ? [named] : []]) {
  const [path] = await logs(ids);
  if (path) return { info, path };
}
const [path] = await persons(await logs(openBrains(lsof)));
return path ? { info, path } : null;
```

这段代码的四级探测顺序本身就是一份极好的“工程辛酸史”：
1. 先从 `lsof` 里找 `~/.gemini/antigravity-cli/presence/<uuid>.lock`（AGY 空闲时会关闭 SQLite，但会保留当前展示会话的 presence 锁，且 `/new` 切换后也会更新它）；
2. 找不到再找打开的 `conversations/<uuid>.db`（以及 `-wal`/`-shm`）；
3. 再找启动参数里的 `--conversation <uuid>`；
4. 最后扫描所有打开的 `brain/<uuid>` 目录，对每个 `transcript_full.jsonl` 用 `head -c 400` 读出首条记录的 `"source"` 字段，**过滤掉 `"SYSTEM"`（subagent），只留下 `"USER_EXPLICIT"`（人类主会话）**。

此外，在技能发现目录上也能看到类似的配置分散（`cli/skills.js:5-6`）：CC 只有 `.claude/skills`，而 AGY 的用户级技能分散在 `.gemini/config/skills`、`.gemini/antigravity-cli/skills`、`.gemini/antigravity-cli/builtin/skills` 三个路径。

---

## 四、差距到底有多大：从“配完就跑”到“处处打补丁”

把上面七个维度摊开来看，会发现一件很有意思的事：CC 和 AGY 在纸面能力清单上其实非常接近——都能读写代码、跑 shell、支持 `stream-json`、也都有 Hook 和会话级参数。但真把它们放进 Loomr 的日常编排里，两者的工程体感差距远比纸面上大。

拉开这个距离的，不是某个宏大的架构概念，而是 **CC 在细节上提前想透、且真正在编排现场极其有用的那一批“小东西”**：

1. **工具裁剪前移到决策之前**：`--disallowedTools` 看着只是个启动参数，但它让 Lead 从根本上看不到写文件工具，省去了无数次无效 tool call 和权限拉扯。AGY 少了这一步，Loomr 就得依赖 `--settings` 里那条隐晦的 `write_file(*)` 规则，再配 `PreToolUse` 事后拦截——既浪费推理轮次，又和上游内部匹配规则隐式耦合。
2. **“追加”且“在 system 层”的提示词注入**：`--append-system-prompt` 同时踩中了“不覆盖用户配置”和“留在 system 通道”两个关键点。少了它，AGY 侧只能把角色约束和 L0 Brief 降级成 `-i` 首条用户消息或 `<context>` 前缀：启动多耗一轮无意义回复、长对话权重衰减，在 `loomr chat` 里甚至可能贴到一条 IPC 通知上。
3. **真正自洽的零确认启动**：同样是无人值守拉起临时 worktree，CC 一条命令就能跑起来；AGY 在 `--dangerously-skip-permissions` 之外还留了一道新目录信任弹窗，逼得 Loomr 必须再套一层 `--settings '{"trustedWorkspaces":[cwd]}'`，worker 才不会卡死在首屏。
4. **启动前可控、运行中透出的会话标识**：`--session-id` 加上 `CLAUDE_CODE_SESSION_ID`，看起来只是个不起眼的 ID 透传，却直接决定了护栏能不能独立闭环。AGY 没有这套机制，在 `hc`/`rex` 里还能借终端 ID 顶着，一旦换到普通终端，`guardKey()` 直接返回 `null`，`run_command` 的禁写护栏彻底失去锚点。
5. **覆盖长跑会话全周期的 Hook 细节**：`PreToolUse` 只是起点，真正让 Lead 在多轮编排里稳得住的，是 `Stop`（拦住模型随口问人类导致的静默停摆）、`SessionStart(compact|clear)`（压缩清空后自动续上 L0 Brief 并迁移 marker）、`agent_id`（区分主会话和 subagent），以及符合 Unix 直觉的 `exit 2` 拒绝信号。AGY 侧不仅缺了后两个切面，连 `PreToolUse` 都得专门适配“忽略非零退出码、必须 `exit 0` 输出 JSON”的规则。
6. **省掉逆向取证的协议与可观测性**：`stream-json` 里一个固定的顶层 `session_id`、一个 `message_start` 分段事件，加上主会话日志的直接可定位，省掉的是三处字段兜底、前端丢失多轮分段，以及整整 111 行靠 `hc get` + `lsof` 翻 `.lock`/`.db`/`brain/*` 倒推主会话的 `agylog.js`。

当然，这并不是说 AGY 在每个细节上都落于下风。比如它的 `--settings <json>` 会话级配置覆盖（不污染用户全局文件），以及 `~/.gemini/config/hooks.json` 的独立文件加命名空间 key（`"loomr-guard"`），在多工具共存和干净卸载上反而比 CC 混在 `~/.claude/settings.json` 里更利落。

但把所有细节叠加在一起看，体感上的落差依然非常直观：

- **在 CC 这边，基本是“配完就跑”**。Loomr 侧的适配代码很薄，大多数时候只是把意图声明清楚——禁掉哪几个工具、追加哪段系统提示词、绑哪个 session ID、挂哪三个 hook——剩下的闭环由 CLI 自己接住。
- **在 AGY 这边，则几乎处处都在“打补丁”**。单看任何一个缺口，似乎都能绕过去：缺工具裁剪就写一条特殊 deny 规则，缺系统提示词就拼个 `<context>`，弹窗卡住就动态塞 `trustedWorkspaces`，日志找不到就上 `lsof`。可当这六七层绕行叠在同一个编排器里，适配代码的复杂度、脆弱性和功能折损（普通终端无护栏、无反空等、压缩不重载 L0 Brief、流式无分段）就会成倍放大。

回头看 Loomr 这份源码，CC 和 AGY 之间最真实的差距，并不体现在“能不能写代码”的宏大能力上，而恰恰藏在这些单看毫不起眼、真到多 Agent 编排现场却处处救命的工程细节里。
