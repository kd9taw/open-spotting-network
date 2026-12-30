// The window. It shows what the program holds and passes the operator's choices back.
// Everything it shows comes from the `state` command; it makes no network request itself.

const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

let settings = null;
let historyWords = {};
let unitTouched = false;

// The message line of the first-run screen or the section shown at the moment of the call.
// Each action calls it when it starts, so its message goes to where it was started from.
const here = () => document.querySelector("#first-run:not([hidden]) .msg") ?? document.querySelector(".view:not([hidden]) .msg");

function note(el, text, good = false) {
  el.textContent = text;
  el.classList.toggle("good", good);
}

const FOOT = 0.3048;
// United States and Canadian callsigns start in feet; everyone else in metres.
const feetCall = (call) => /^(A[A-L]|[KNW]|V[AEOY])/.test(call ?? "");
const round1 = (x) => Math.round(x * 10) / 10;
const mount = () => document.querySelector("input[name=antenna-mount]:checked")?.value ?? "";
// The height shown, in the unit shown. Kept and sent in metres.
let unit = "m";

function setUnit(next) {
  const h = $("antenna-height").value.trim();
  if (h !== "" && next !== unit) {
    $("antenna-height").value = round1(next === "ft" ? Number(h) / FOOT : Number(h) * FOOT);
  }
  unit = next;
  $("height-unit").value = next;
}

// Shows only the questions that fit the antenna chosen.
function fitQuestions() {
  const kind = $("antenna-kind").value;
  $("antenna-questions").hidden = kind === "";
  for (const el of document.querySelectorAll("#antenna-questions [data-for]")) {
    el.hidden = !el.dataset.for.split(" ").includes(kind);
  }
  const vertical = kind === "vertical";
  // A vertical on the ground has no height to give.
  $("height-row").hidden = vertical && mount() !== "raised";
  $("height-label").textContent = vertical
    ? "Height of its base above ground"
    : kind === "yagi" ? "Height above ground" : "Height of the highest point above ground";
}

function fillForm(s) {
  $("power").value = s.power_w ?? "";
  $("antenna-kind").value = s.antenna_kind;
  $("antenna-note").value = s.antenna_note;
  unit = s.height_unit || unit;
  $("height-unit").value = unit;
  $("antenna-height").value = s.antenna_height_m === null ? "" : round1(unit === "ft" ? s.antenna_height_m / FOOT : s.antenna_height_m);
  $("antenna-direction").value = s.antenna_direction;
  $("antenna-gain").value = s.antenna_gain_dbi ?? "";
  for (const r of document.querySelectorAll("input[name=antenna-mount]")) r.checked = r.value === s.antenna_mount;
  $("antenna-radials").value = s.antenna_radials ?? "";
  fitQuestions();
  $("grid-fine").value = s.grid_fine ?? "";
  $("udp-addr").value = s.udp_addr;
  $("udp-port").value = s.udp_port;
  $("server").value = s.server;
}

// One section of the window at a time, chosen in the side bar.
function showView(name) {
  for (const b of document.querySelectorAll(".side nav button")) {
    if (b.dataset.view === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${name}`;
  fitRows();
}

function setSwitch(id, on) {
  $(id).checked = on;
  $(id).parentElement.querySelector(".state").textContent = on ? "On" : "Off";
}

const hhmm = (t) => new Date(t * 1000).toISOString().slice(11, 16);

// The list shows whole rows only: its height is cut to a whole number of them.
function fitRows() {
  const list = $("rows");
  const row = list.firstElementChild?.getBoundingClientRect().height;
  if (!row) return;
  const room = list.parentElement.clientHeight;
  list.style.maxHeight = `${Math.max(1, Math.floor(room / row)) * row}px`;
}
addEventListener("resize", fitRows);

function show(view) {
  const first = settings === null;
  settings = view.settings;
  if (first) {
    for (const kind of view.antenna_kinds) {
      $("antenna-kind").add(new Option(kind, kind));
    }
    fillForm(settings);
    // Shown once, while sending is on. Nothing is sent until it is answered (decision 102).
    const firstRun = !settings.first_run_seen && settings.send_outcomes;
    $("first-run").hidden = !firstRun;
    $("app").hidden = firstRun;
  }

  // In full only when something is wrong; the status strip says the rest.
  $("listener").textContent = view.listener.ok ? "" : view.listener.text;
  $("listener").hidden = view.listener.ok;
  const strip = (id, text, dot) => {
    $(id).querySelector("span").textContent = text;
    $(id).querySelector(".dot").className = `dot ${dot}`;
    $(id).title = text;
  };
  const hearing = view.listener.ok && view.listener.text.startsWith("Hearing");
  // The clock is behind the moment the first screen was passed: the line above says why.
  const listenerText = view.not_reading ? "Not reading yet" : hearing ? "Hearing WSJT-X" : view.listener.ok ? "Waiting for WSJT-X" : "Not hearing WSJT-X";
  strip("strip-listener", listenerText, hearing ? "ok" : view.listener.ok ? "off" : "");
  $("strip-listener").title = view.listener.text;
  // What is really happening: "Take part in OSN" off stops all three switches.
  const part = settings.take_part !== false;
  const outcomes = part && settings.send_outcomes;
  const scores = part && settings.show_scores;
  // Records off, scores still asked for: never shown as sending nothing.
  const sendingText = outcomes ? "Sending on" : scores ? "Asking for scores only" : "Sending off";
  strip("strip-sending", sendingText, outcomes || scores ? "ok" : "off");
  $("strip-last").textContent = view.last_sent === null ? "No records sent since opened" : `Records last sent ${hhmm(view.last_sent)} UTC`;
  $("listener-full").textContent = view.listener.text;
  const st = view.station;
  // Until the operator picks a unit, go by the callsign once WSJT-X has said it.
  if (settings.height_unit === "" && st?.call && !unitTouched) setUnit(feetCall(st.call) ? "ft" : "m");
  $("sending-notice").hidden = !outcomes;
  $("station").textContent = st ? `WSJT-X reports ${st.call || "no callsign"} in ${st.grid || "no locator"}, ${st.band} ${st.mode}.` : "";

  setSwitch("take-part", part);
  setSwitch("show-scores", settings.show_scores);
  setSwitch("send-outcomes", settings.send_outcomes);
  setSwitch("send-outcomes-top", settings.send_outcomes);

  const rows = view.rows.map((r) => {
    const li = document.createElement("li");
    const call = li.appendChild(document.createElement("span"));
    call.className = "call";
    call.textContent = r.call;
    const score = li.appendChild(document.createElement("span"));
    score.className = "score";
    // A dash for no score and for a withheld one alike.
    score.textContent = r.p === null ? "–" : String(Math.round(r.p * 100));
    return li;
  });
  $("rows").replaceChildren(...rows);
  $("no-rows").hidden = rows.length > 0;
  fitRows();
  // While records are being made, a failed score request means calls make no record, so
  // the operator is told at the top whether or not scores are shown.
  const sending = outcomes;
  $("reach-note").textContent = sending ? view.score_note : "";
  $("score-note").textContent = sending ? "" : view.score_note;
  $("attribution").textContent = view.attribution;

  // The file's text, with a score the operator was not shown masked (decision 123).
  if ($("outbox").textContent !== view.outbox) {
    $("outbox").textContent = view.outbox;
  }
  $("outbox-empty").hidden = view.outbox !== "";
  $("delete-unsent").disabled = view.outbox === "";
  $("upload-note").textContent = view.upload_note;

  // A newer version, offered. Nothing is downloaded until Install is pressed.
  const up = view.update;
  $("update").hidden = up === null;
  if (up) {
    $("update-text").textContent = up.installing ? "Installing…" : `OSN Companion ${up.version} is ready.`;
    $("update-install").hidden = up.installing;
    $("update-note").textContent = up.note;
  }
  // Once, for those who passed the first screen under 0.2.x, until OK is pressed.
  $("upgrade-notice").hidden = !view.upgrade_notice;

  // What the radio decodes. Every word of it comes from the program (src/heard_words.rs).
  const heard = view.heard;
  const words = heard.words;
  if (first) {
    $("first-heard").checked = heard.first_run_ticked;
    $("first-heard-label").textContent = words.first_run_box;
    $("first-heard-text").textContent = words.first_run_text;
    $("heard-top-head").textContent = words.notice_head;
    $("heard-top-text").textContent = words.notice_text;
    $("heard-top-lbl").textContent = words.switch;
    $("heard-lbl").textContent = words.switch;
    $("heard-what").textContent = words.what_is_sent;
    $("heard-notice-text").textContent = words.new_notice;
    $("heard-panel-head").textContent = words.panel_heading;
    $("outcomes-tx").textContent = words.outcomes_tx;
    $("details-power").textContent = words.details_power;
  }
  $("heard-top").hidden = !heard.on;
  // The saved choice, like the other two: with "Take part in OSN" off it can still be changed.
  setSwitch("send-heard", settings.send_heard === true);
  setSwitch("send-heard-top", heard.on);
  // Once, for an install the update turned on, until OK is pressed.
  $("heard-notice").hidden = !heard.notice;
  $("heard-panel").replaceChildren(...heard.panel.flatMap(([label, n]) => {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = String(n);
    return [dt, dd];
  }));
  $("heard-note").textContent = heard.note;

  // The history upload. Every word of it comes from the program (src/history_words.rs).
  const hist = view.history;
  const hw = historyWords = hist.words;
  if (first) {
    $("history-title").textContent = hw.title;
    $("history-text").textContent = hw.text;
    $("history-send").textContent = hw.button;
    $("history-pause").textContent = hw.pause;
    $("history-groups-head").textContent = hw.groups_heading;
    $("history-notice").textContent = hw.notice;
    $("history-locate-head").textContent = hw.locate_heading;
    $("history-locate-text").textContent = hw.locate_text;
    $("history-folder-summary").textContent = hw.folder_summary;
    $("history-folder-text").textContent = hw.folder_text;
    $("history-folder-first-label").textContent = hw.folder_first;
    $("history-folder-last-label").textContent = hw.folder_last;
    $("history-folder-use").textContent = hw.folder_button;
  }
  const running = hist.phase === "reading" || hist.phase === "sending";
  // Usable only while the main switch and the decodes switch are both on.
  $("history-send").disabled = !hist.available || running;
  $("history-pause").hidden = !running;
  $("history-unavailable").textContent = hist.available ? "" : hw.unavailable;
  $("history-line").textContent = hist.line;
  $("history-note").textContent = hist.note;
  // Decision 212: for an install that sent history under 0.4.0, until it presses again.
  $("history-notice").hidden = !hist.notice;
  $("history-groups-head").hidden = hist.groups.length === 0;
  // Built again only when the list changes, so a box is not replaced while it is clicked.
  const groups = JSON.stringify(hist.groups);
  if ($("history-groups").dataset.groups !== groups) {
    $("history-groups").dataset.groups = groups;
    $("history-groups").replaceChildren(...hist.groups.map((g) => {
      const li = document.createElement("li");
      const label = li.appendChild(document.createElement("label"));
      const box = label.appendChild(document.createElement("input"));
      box.type = "checkbox";
      box.checked = g.ticked;
      box.addEventListener("change", () => act("history_tick", { group: g.group, on: box.checked }));
      label.append(` ${g.label}`);
      return li;
    }));
  }
  // Days that show no locator (decision 270): the program lists them between runs only.
  $("history-locate").hidden = hist.locate.length === 0;
  const locate = JSON.stringify(hist.locate);
  if ($("history-locate-rows").dataset.rows !== locate) {
    $("history-locate-rows").dataset.rows = locate;
    $("history-locate-rows").replaceChildren(...hist.locate.map((r) => {
      const form = document.createElement("form");
      form.appendChild(document.createElement("p")).textContent = r.label;
      const line = form.appendChild(document.createElement("p"));
      line.className = "row";
      const field = (type, name, value) => {
        const label = line.appendChild(document.createElement("label"));
        label.append(name, " ");
        const input = label.appendChild(document.createElement("input"));
        input.type = type;
        input.value = value;
        return input;
      };
      const from = field("date", hw.locate_from, r.from);
      const to = field("date", hw.locate_to, r.to);
      const grid = field("text", hw.locate_grid, r.grid);
      const use = line.appendChild(document.createElement("button"));
      use.type = "submit";
      use.textContent = hw.locate_button;
      const said = form.appendChild(document.createElement("p"));
      said.className = "note";
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        note(said, "");
        return act("history_locate", { call: r.call, given: r.given, from: from.value, to: to.value, typed: grid.value }, said);
      });
      return form;
    }));
  }
  $("history-folder-use").disabled = running;
  $("history-folder-now").textContent = hist.folder;
}

// A command whose answer is the new view; a failure is told where it was started from. Says
// whether it worked.
async function act(cmd, args = {}, where = here()) {
  try {
    show(await invoke(cmd, args));
    return true;
  } catch (e) {
    note(where, String(e));
    await refresh();
    return false;
  }
}

// A failed refresh is told on the section open, and cleared by the next one that works.
let refreshFailed = null;

async function refresh() {
  try {
    show(await invoke("state"));
    if (refreshFailed && refreshFailed.el.textContent === refreshFailed.text) note(refreshFailed.el, "");
    refreshFailed = null;
  } catch (e) {
    const el = refreshFailed?.el ?? here();
    note(el, String(e));
    refreshFailed = { el, text: el.textContent };
  }
}

async function save(changed, where) {
  try {
    show(await invoke("save_settings", { settings: { ...settings, ...changed } }));
    return true;
  } catch (e) {
    note(where, String(e));
    await refresh();
    return false;
  }
}

$("take-part").addEventListener("change", (e) => save({ take_part: e.target.checked }, here()));
$("show-scores").addEventListener("change", (e) => save({ show_scores: e.target.checked }, here()));
$("send-outcomes").addEventListener("change", (e) => save({ send_outcomes: e.target.checked }, here()));

$("send-outcomes-top").addEventListener("change", (e) => save({ send_outcomes: e.target.checked }, here()));
$("send-heard").addEventListener("change", (e) => save({ send_heard: e.target.checked }, here()));
$("send-heard-top").addEventListener("change", (e) => save({ send_heard: e.target.checked }, here()));

for (const b of document.querySelectorAll(".side nav button")) b.addEventListener("click", () => showView(b.dataset.view));

// The first-run screen: either answer closes it for this session and is remembered. The
// program decides what each changes: "Stop sending" turns off "Take part in OSN". If the answer
// cannot be saved, the main window says why on "Stations", and its switches and strip show
// what is really happening.
async function answerFirstRun(stop) {
  $("first-run").hidden = true;
  $("app").hidden = false;
  showView("stations");
  const where = here();
  try {
    show(await invoke("answer_first_run", { stop, heard: $("first-heard").checked }));
  } catch (e) {
    note(where, String(e));
    await refresh();
  }
}
$("carry-on").addEventListener("click", () => answerFirstRun(false));
$("first-stop").addEventListener("click", () => answerFirstRun(true));
$("antenna-kind").addEventListener("change", fitQuestions);
for (const r of document.querySelectorAll("input[name=antenna-mount]")) r.addEventListener("change", fitQuestions);
$("height-unit").addEventListener("change", (e) => {
  unitTouched = true;
  setUnit(e.target.value);
});

// Downloads, checks and installs the offered version, then the program starts again.
$("update-install").addEventListener("click", async () => {
  try {
    show(await invoke("install_update"));
  } catch (e) {
    $("update-note").textContent = String(e);
  }
});

$("upgrade-ok").addEventListener("click", async () => {
  try {
    show(await invoke("upgrade_notice_seen"));
  } catch (e) {
    note(here(), String(e));
  }
});

$("heard-ok").addEventListener("click", async () => {
  try {
    show(await invoke("heard_notice_seen"));
  } catch (e) {
    note(here(), String(e));
  }
});

// The folder form as typed, and as last accepted: until both are the same, nothing is sent.
const folderTyped = () => ({ typed: $("history-folder").value, first: $("history-folder-first").value, last: $("history-folder-last").value });
let folderUsed = JSON.stringify(folderTyped());
$("history-send").addEventListener("click", () => {
  const typed = folderTyped();
  const unused = Object.values(typed).some(Boolean) && JSON.stringify(typed) !== folderUsed;
  note($("history-folder-note"), unused ? historyWords.folder_not_used : "");
  if (!unused) return act("history_send");
  $("history-folder-fold").open = true;
});
$("history-pause").addEventListener("click", () => act("history_pause"));
$("history-folder-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const typed = folderTyped();
  note($("history-folder-note"), "");
  if (await act("history_folder", typed, $("history-folder-note"))) folderUsed = JSON.stringify(typed);
});

$("delete-unsent").addEventListener("click", async () => {
  const where = here();
  try {
    show(await invoke("delete_unsent"));
  } catch (e) {
    note(where, String(e));
  }
});

function formValues() {
  const power = $("power").value.trim();
  const grid = $("grid-fine").value.trim();
  const number = (id) => ($(id).value.trim() === "" ? null : Number($(id).value));
  // Only what the form asks about for this antenna is kept; the rest is cleared.
  const kind = $("antenna-kind").value;
  const asked = (id) => kind !== "" && !$(id).closest("[hidden]");
  const height = asked("antenna-height") ? number("antenna-height") : null;
  return {
    power_w: power === "" ? null : Number(power),
    antenna_kind: kind,
    antenna_note: kind === "" ? "" : $("antenna-note").value,
    antenna_height_m: height === null ? null : unit === "ft" ? height * FOOT : height,
    antenna_direction: kind === "vertical" ? "omni" : asked("antenna-direction") ? $("antenna-direction").value : "",
    antenna_gain_dbi: kind === "" ? null : number("antenna-gain"),
    antenna_mount: kind === "vertical" ? mount() : "",
    antenna_radials: kind === "vertical" ? number("antenna-radials") : null,
    height_unit: unitTouched ? unit : settings.height_unit,
    grid_fine: grid === "" ? null : grid,
    udp_addr: $("udp-addr").value.trim(),
    udp_port: Number($("udp-port").value),
    server: $("server").value.trim(),
  };
}


// A field the browser will not accept may be in the other section: show it.
$("details").addEventListener("invalid", (e) => showView(e.target.closest(".view").id.slice("view-".length)), true);

$("details").addEventListener("submit", async (e) => {
  e.preventDefault();
  // The section in use, whichever button (or Enter) sent the form.
  const where = here();
  if ($("view-details").hidden) {
    if (await save(formValues(), where)) {
      fillForm(settings);
      note(where, "Saved on this computer.", true);
    }
    return;
  }
  // On "Station details", Save also sends them while sending is on; the program says which.
  try {
    const [view, saved] = await invoke("save_station", { settings: { ...settings, ...formValues() } });
    show(view);
    fillForm(settings);
    note(where, saved.note, saved.good);
  } catch (e) {
    note(where, String(e));
    await refresh();
  }
});

await refresh();
setInterval(refresh, 2000);
