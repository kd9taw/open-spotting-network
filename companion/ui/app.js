// The window. It shows what the program holds and passes the operator's choices back.
// Everything it shows comes from the `state` command; it makes no network request itself.

const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

let settings = null;
let unitTouched = false;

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

function show(view) {
  const first = settings === null;
  settings = view.settings;
  if (first) {
    for (const kind of view.antenna_kinds) {
      $("antenna-kind").add(new Option(kind, kind));
    }
    fillForm(settings);
  }

  $("listener").textContent = view.listener.text;
  $("listener").classList.toggle("bad", !view.listener.ok);
  const st = view.station;
  // Until the operator picks a unit, go by the callsign once WSJT-X has said it.
  if (settings.height_unit === "" && st?.call && !unitTouched) setUnit(feetCall(st.call) ? "ft" : "m");
  $("sending-notice").hidden = !settings.send_outcomes;
  $("station").textContent = st ? `WSJT-X reports ${st.call || "no callsign"} in ${st.grid || "no locator"}, ${st.band} ${st.mode}.` : "";

  $("show-scores").checked = settings.show_scores;
  $("send-outcomes").checked = settings.send_outcomes;

  const rows = view.rows.map((r) => {
    const tr = document.createElement("tr");
    tr.insertCell().textContent = r.call;
    // A dash for no score and for a withheld one alike.
    tr.insertCell().textContent = r.p === null ? "–" : String(Math.round(r.p * 100));
    return tr;
  });
  $("rows").replaceChildren(...rows);
  $("no-rows").hidden = rows.length > 0;
  // While records are being made, a failed score request means calls make no record, so
  // the operator is told at the top whether or not scores are shown.
  const sending = settings.send_outcomes && view.sent_counted < view.cap;
  $("reach-note").textContent = sending ? view.score_note : "";
  $("score-note").textContent = sending ? "" : view.score_note;
  $("attribution").textContent = view.attribution;

  // The file's text, untouched.
  if ($("outbox").textContent !== view.outbox) {
    $("outbox").textContent = view.outbox;
  }
  $("outbox-empty").hidden = view.outbox !== "";
  $("delete-unsent").disabled = view.outbox === "";
  $("sent-count").textContent =
    view.sent_counted >= view.cap
      ? `${view.sent_counted} of ${view.cap} counted records sent. Sending has stopped.`
      : `${view.sent_counted} of ${view.cap} counted records sent so far.`;
  $("upload-note").textContent = view.upload_note;
  $("send-station").disabled = !settings.send_outcomes;
}

async function refresh() {
  try {
    show(await invoke("state"));
  } catch (e) {
    $("listener").textContent = String(e);
    $("listener").classList.add("bad");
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

$("show-scores").addEventListener("change", (e) => save({ show_scores: e.target.checked }, $("score-note")));
$("send-outcomes").addEventListener("change", (e) => save({ send_outcomes: e.target.checked }, $("upload-note")));

$("stop-sending").addEventListener("click", () => save({ send_outcomes: false }, $("upload-note")));
$("antenna-kind").addEventListener("change", fitQuestions);
for (const r of document.querySelectorAll("input[name=antenna-mount]")) r.addEventListener("change", fitQuestions);
$("height-unit").addEventListener("change", (e) => {
  unitTouched = true;
  setUnit(e.target.value);
});

$("delete-unsent").addEventListener("click", async () => {
  try {
    show(await invoke("delete_unsent"));
  } catch (e) {
    note($("upload-note"), String(e));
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

$("details").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (await save(formValues(), $("form-note"))) {
    fillForm(settings);
    note($("form-note"), "Saved on this computer.", true);
  }
});

$("send-station").addEventListener("click", async () => {
  // What is sent is what is saved, so save what is in the form first.
  if (!(await save(formValues(), $("form-note")))) return;
  fillForm(settings);
  try {
    await invoke("send_station");
    note($("form-note"), "Station details sent.", true);
  } catch (e) {
    note($("form-note"), String(e));
  }
});

await refresh();
setInterval(refresh, 2000);
