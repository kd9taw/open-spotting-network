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
  disabled = false;
  type = "";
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
  append() {}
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

type Group = { group: string; label: string; ticked: boolean };
let calls: string[] = [];
let history: { phase: string; groups: Group[] } = { phase: "idle", groups: [] };

async function openWindow(saved: Saved) {
  calls = [];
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
    history: { available: saved.first_run_seen && saved.take_part !== false && saved.send_heard === true, phase: history.phase, line: "", note: "", groups: history.groups, unreadable: 0, refused: 0, words: {} },
  });
  const invoke = async (cmd: string, args: { settings?: Saved; stop?: boolean; heard?: boolean; group?: string; on?: boolean }) => {
    calls.push(cmd === "history_tick" ? `${cmd} ${args.group} ${args.on}` : cmd);
    if (cmd === "history_send") history.phase = "sending";
    if (cmd === "history_pause") history.phase = "paused";
    if (cmd === "history_tick") history.groups = history.groups.map((g) => (g.group === args.group ? { ...g, ticked: Boolean(args.on) } : g));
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

describe("the history button (decisions 165 and 167 e)", () => {
  const answered = (on: boolean): Saved => ({ ...newInstall(), first_run_seen: true, take_part: true, send_heard: on });

  it("cannot be used while \"Send what my radio decodes\" or \"Take part in OSN\" is off", async () => {
    history = { phase: "idle", groups: [] };
    for (const saved of [answered(false), { ...answered(true), take_part: false }]) {
      const $ = await openWindow(saved);
      expect($("history-send").disabled).toBe(true);
    }
    const $ = await openWindow(answered(true));
    expect($("history-send").disabled).toBe(false);
  });

  it("sends only when pressed, offers Pause while running, and ticks a callsign's days", async () => {
    history = { phase: "idle", groups: [{ group: "Q0OLD", label: "Q0OLD: 1 day(s), 2026-11-06 to 2026-11-06", ticked: false }] };
    const $ = await openWindow(answered(true));
    expect(calls).toEqual(["state"]);
    expect($("history-pause").hidden).toBe(true);
    await $("history-send").fire("click");
    expect(calls).toEqual(["state", "history_send"]);
    expect([$("history-send").disabled, $("history-pause").hidden]).toEqual([true, false]);
    await $("history-pause").fire("click");
    expect(calls.at(-1)).toBe("history_pause");
    expect($("history-send").disabled).toBe(false);
  });
});
