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
    this.children.push(child);
    return child;
  }
  children: El[] = [];
  append() {}
  add() {}
  replaceChildren(...children: El[]) {
    this.children = children;
  }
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
type Locate = { call: string; label: string; from: string; to: string; given: string; grid: string };
let history: { phase: string; groups: Group[]; locate?: Locate[] } = { phase: "idle", groups: [] };

let msg = new El();
let refused = (_: string) => {};

async function openWindow(saved: Saved, more: Record<string, unknown> = {}) {
  calls = [];
  const els = new Map<string, El>();
  const $ = (id: string) => {
    if (!els.has(id)) els.set(id, new El());
    return els.get(id) as El;
  };
  msg = new El();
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
    history: { available: saved.first_run_seen && saved.take_part !== false && saved.send_heard === true, phase: history.phase, line: "", note: "", groups: history.groups, locate: history.locate ?? [], folder: "", unreadable: 0, refused: 0, words: { folder_not_used: "not in use" } },
    ...more,
  });
  let refuse = "";
  const invoke = async (cmd: string, args: { settings?: Saved; stop?: boolean; heard?: boolean; group?: string; on?: boolean; [k: string]: unknown }) => {
    calls.push(cmd === "history_tick" ? `${cmd} ${args.group} ${args.on}` : ["history_locate", "history_folder"].includes(cmd) ? `${cmd} ${JSON.stringify(args)}` : cmd);
    if (refuse && cmd !== "state") throw refuse;
    if (cmd === "history_send") history.phase = "sending";
    if (cmd === "history_pause") history.phase = "paused";
    if (cmd === "history_tick") history.groups = history.groups.map((g) => (g.group === args.group ? { ...g, ticked: Boolean(args.on) } : g));
    if (cmd === "save_settings") Object.assign(saved, args.settings);
    if (cmd === "answer_first_run") Object.assign(saved, { first_run_seen: true, take_part: !args.stop, send_heard: args.heard });
    return view();
  };
  refused = (why) => { refuse = why; };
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

// Decision 270.
describe("the days that show no locator, and the folder", () => {
  const answered = (): Saved => ({ ...newInstall(), first_run_seen: true, take_part: true, send_heard: true });

  it("gives the locator and dates as typed, and sends nothing by itself", async () => {
    const row = { call: "KH1/Q0DX", label: "", from: "2026-11-01", to: "2026-11-05", given: "", grid: "FN31" };
    history = { phase: "done", groups: [], locate: [row] };
    const $ = await openWindow(answered());
    expect($("history-locate").hidden).toBe(false);
    const form = $("history-locate-rows").children[0]!;
    await form.fire("submit");
    expect(calls).toEqual(["state", `history_locate ${JSON.stringify({ call: "KH1/Q0DX", given: "", from: "2026-11-01", to: "2026-11-05", typed: "FN31" })}`]);
    history = { phase: "idle", groups: [] };
    expect((await openWindow(answered()))("history-locate").hidden).toBe(true);
  });

  it("gives the folder and the trip's dates as typed, and none while a run is on", async () => {
    history = { phase: "idle", groups: [] };
    const $ = await openWindow(answered());
    $("history-folder").value = "/trip";
    $("history-folder-first").value = "2026-11-08";
    $("history-folder-last").value = "2026-11-12";
    await $("history-folder-form").fire("submit");
    expect(calls).toEqual(["state", `history_folder ${JSON.stringify({ typed: "/trip", first: "2026-11-08", last: "2026-11-12" })}`]);
    history = { phase: "sending", groups: [] };
    expect((await openWindow(answered()))("history-folder-use").disabled).toBe(true);
  });

  it("keeps the folder form closed at first, the folder in use outside it, and each date with its box", () => {
    const html = readFileSync("companion/ui/index.html", "utf8");
    const fold = html.slice(html.indexOf('<details id="history-folder-fold">'), html.indexOf('id="history-folder-now"'));
    expect(fold).toMatch(/^<details id="history-folder-fold">\s*<summary id="history-folder-summary"><\/summary>\s*<form id="history-folder-form">[^]*<\/form>\s*<\/details>/);
    for (const box of ["first", "last"]) expect(fold).toMatch(new RegExp(`<label><span id="history-folder-${box}-label"></span> <input id="history-folder-${box}" type="date"></label>`));
  });

  it("says a refusal under the folder form, not at the side, until a folder is accepted", async () => {
    history = { phase: "idle", groups: [] };
    const $ = await openWindow(answered());
    refused("no dates");
    await $("history-folder-form").fire("submit");
    expect([$("history-folder-note").textContent, msg.textContent]).toEqual(["no dates", ""]);
    refused("");
    await $("history-folder-form").fire("submit");
    expect($("history-folder-note").textContent).toBe("");
  });

  it("does not count a refused folder as in use", async () => {
    history = { phase: "idle", groups: [] };
    const $ = await openWindow(answered());
    $("history-folder").value = "/trip";
    refused("no dates");
    await $("history-folder-form").fire("submit");
    refused("");
    await $("history-send").fire("click");
    expect(calls).not.toContain("history_send");
    expect($("history-folder-note").textContent).toBe("not in use");
  });

  it("says a wrong locator under its own row, not at the side", async () => {
    const row = { call: "Q0DX", label: "", from: "2026-11-01", to: "2026-11-05", given: "", grid: "AJ1" };
    history = { phase: "done", groups: [], locate: [row, { ...row, call: "Q0RX" }] };
    const $ = await openWindow(answered());
    refused("not a locator");
    const [one, two] = $("history-locate-rows").children;
    await one!.fire("submit");
    expect([one!.children.at(-1)!.textContent, two!.children.at(-1)!.textContent, msg.textContent]).toEqual(["not a locator", "", ""]);
  });

  it("sends nothing while the boxes hold a folder or dates not in use, and says so under them", async () => {
    history = { phase: "idle", groups: [] };
    const $ = await openWindow(answered());
    $("history-folder").value = "/trip";
    await $("history-send").fire("click");
    expect(calls).toEqual(["state"]);
    expect([$("history-folder-note").textContent, ($("history-folder-fold") as unknown as { open: boolean }).open]).toEqual(["not in use", true]);
    await $("history-folder-form").fire("submit");
    $("history-folder-last").value = "2026-11-12";
    await $("history-send").fire("click");
    expect(calls).not.toContain("history_send");
    await $("history-folder-form").fire("submit");
    await $("history-send").fire("click");
    expect(calls).toContain("history_send");
    expect($("history-folder-note").textContent).toBe("");
  });
});

// Option A of the clock message (the owner, 2026-12-20): said, never acted on.
describe("the clock behind the moment the first screen was passed", () => {
  const answered = (): Saved => ({ ...newInstall(), first_run_seen: true, take_part: true, send_heard: true, files_from: 1_796_400_300 });
  const line = "When the Companion first started reading, this computer's clock said 2026-12-04 16:05 UTC. The Companion reads nothing WSJT-X or JTDX wrote before that moment, so nothing is read or sent until then.";

  it("shows the program's line in full and \"Not reading yet\" in the strip, and asks nothing of the program", async () => {
    const saved = answered();
    const $ = await openWindow(saved, { not_reading: true, listener: { ok: false, text: line } });
    expect($("listener").hidden).toBe(false);
    expect($("listener").textContent).toBe(line);
    expect($("strip-listener").querySelector("span").textContent).toBe("Not reading yet");
    expect(calls).toEqual(["state"]);
    expect(saved.files_from).toBe(1_796_400_300);
  });

  it("is gone once the program no longer says it", async () => {
    const $ = await openWindow(answered(), { not_reading: false, listener: { ok: true, text: "Hearing WSJT-X. Reading WSJT-X's files." } });
    expect($("listener").hidden).toBe(true);
    expect($("strip-listener").querySelector("span").textContent).toBe("Hearing WSJT-X");
  });
});
