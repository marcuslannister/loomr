// The one-click Copy on fenced code blocks and command lines. The button answers for itself (a tick, or a cross when the
// clipboard refuses, for FLASH_MS), so it needs no toast and no action bag from the app.
import { createRoot } from "solid-js";
import { copyText } from "./data.js";
import { Check, Copy, X } from "./icons.jsx";
import { cn } from "./ui.jsx";

const FLASH_MS = 1500, timers = new WeakMap();
const LABEL = { "": "Copy", true: "Copied", failed: "Copy failed" };

function flash(btn, state) {
  clearTimeout(timers.get(btn));
  if (state) btn.dataset.copied = state;
  else delete btn.dataset.copied;
  btn.title = LABEL[state];
  if (state) timers.set(btn, setTimeout(() => flash(btn, ""), FLASH_MS));
}

// text() is read at the click: a streaming block copies what it holds by then. what: the accessible name's object.
export const CopyButton = (props) => (
  <button type="button" data-copy={props.what} title="Copy" aria-label={"Copy " + props.what} class={cn("copy-btn", props.class)}
    onClick={(ev) => {
      const btn = ev.currentTarget;
      copyText(props.text()).then(() => flash(btn, "true"), () => flash(btn, "failed"));
    }}>
    <Copy class="copy-idle" /><Check class="copy-ok" /><X class="copy-no" />
  </button>
);

// Each fenced block of rendered Markdown gets its button beside the <pre>, so it stays put while the code scrolls.
// The fence's own closing newline is not part of the code: a pasted command must not run by itself.
export function addCopyButtons(root) {
  for (const pre of root.querySelectorAll("pre")) {
    const box = document.createElement("div");
    box.className = "code-box";
    pre.replaceWith(box);
    // A root of its own: this runs in an effect, which may not own the button's bindings.
    box.append(pre, createRoot(() => <CopyButton what="code" text={() => pre.textContent.replace(/\n$/, "")} />));
  }
}
