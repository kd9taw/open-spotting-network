// The Companion window's switches, run against a stand-in for the window and the program.
// The switches folded under "Take part in OSN" show what is saved for each, so that with
// the main switch off each can still be seen and changed both ways.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Listener = (e: unknown) => unknown;

class El {
  textContent = "";
  hidden = false;
  checked = false;
  value: unknown = "";
  title = "";
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = { toggle: () => undefined };
  listeners: Record<string, Listener[]> = {};
  private parent: El | null = null;
  private found = new Map<string, El>();
  get parentElement(): El {
    this.parent ??= new El();
    return this.parent;
  }
  querySelector(sel: string): El {
    if (!this.found.has(sel)) this.found.set(sel, new El());
    return this.found.get(sel) as El;
  }
  addEventListener(type: string, f: Listener) {
    (this.listeners[type] ??= []).push(f);
  }
  async fire(type: string) {
    await Promise.all((this.listeners[type] ?? []).map((f) => f({ target: this, preventDefault: () => undefined })));
  }
  appendChild(child: El) {
    return child;
  }
  add() {}
  replaceChildren() {}
  setAttribute() {}
  removeAttribute() {}
  closest() {
    return null;
  }
}

type Saved = { first_run_seen: boolean; send_outcomes: boolean; show_scores: boolean; send_heard: boolean | null; take_part: boolean | null; [k: string]: unknown };

// A new install: nothing answered yet.
function newInstall(): Saved {
  return { first_run_seen: false, send_outcomes: true, show_scores: true, send_heard: null, take_part: null, antenna_height_m: null, height_unit: "", antenna_kind: "", antenna_direction: "", antenna_mount: "", udp_addr: "", udp_port: 2237, server: "" };
}

async function openWindow(saved: Saved) {
  const els = new Map<string, El>();
  const $ = (id: string) => {
    if (!els.has(id)) els.set(id, new El());
    return els.get(id) as El;
  };
  const msg = new El();
  const document = {
    getElementById: $,
    querySelector: (sel: string) => (sel.endsWith(".msg") ? msg : null),
    querySelectorAll: () => [],
    createElement: () => new El(),
  };
  const view = () => ({
    settings: { ...saved },
    antenna_kinds: [],
    listener: { ok: true, text: "Waiting" },
    last_sent: null,
    station: null,
    rows: [],
    score_note: "",
    attribution: "",
    outbox: "",
    upload_note: "",
    update: null,
    upgrade_notice: false,
    heard: {
      on: saved.take_part !== false && saved.send_heard === true,
      first_run_ticked: saved.send_heard !== false,
      notice: false,
      panel: [],
      note: "",
      words: {},
    },
  });
  const invoke = async (cmd: string, args: { settings?: Saved; stop?: boolean; heard?: boolean }) => {
    if (cmd === "save_settings") Object.assign(saved, args.settings);
    if (cmd === "answer_first_run") Object.assign(saved, { first_run_seen: true, take_part: !args.stop, send_heard: args.heard });
    return view();
  };
  const window = { __TAURI__: { core: { invoke } } };
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<void>;
  const run = new AsyncFunction("window", "document", "Option", "addEventListener", "setInterval", readFileSync("companion/ui/app.js", "utf8"));
  await run(window, document, El, () => undefined, () => undefined);
  return $;
}

describe("the switch \"Send what my radio decodes\" under \"Choose what to send\"", () => {
  it("shows the saved choice while \"Take part in OSN\" is off, and changes it both ways", async () => {
    const saved = newInstall();
    const $ = await openWindow(saved);
    expect($("first-run").hidden).toBe(false);
    expect($("first-heard").checked).toBe(true);

    await $("first-stop").fire("click");
    expect(saved).toMatchObject({ take_part: false, send_heard: true });
    expect($("take-part").checked).toBe(false);
    expect($("send-heard").checked).toBe(true);
    expect($("send-heard").parentElement.querySelector(".state").textContent).toBe("On");
    // Nothing is being sent, so the notice at the top is not shown.
    expect($("heard-top").hidden).toBe(true);

    $("send-heard").checked = false;
    await $("send-heard").fire("change");
    expect(saved.send_heard).toBe(false);
    expect($("send-heard").checked).toBe(false);
    expect($("send-heard").parentElement.querySelector(".state").textContent).toBe("Off");

    $("send-heard").checked = true;
    await $("send-heard").fire("change");
    expect(saved.send_heard).toBe(true);
    expect($("send-heard").checked).toBe(true);
  });
});
