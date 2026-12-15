// Offline tests for the Shot check plugin: no Decaid, no machine, no
// dependencies. The plugin is loaded against a fake host and a fake Decaid
// API, and judged through the same events and endpoints Decaid uses.
//
//   node scripts/test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "shot-check.reaplugin");
const source = readFileSync(join(dir, "plugin.js"), "utf8");
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

// The plugin's waits (15 s before it looks for an unannounced shot, 2 to 3 s
// for storage) run 100 times faster here.
const SPEED = 100;
const fastTimeout = (fn, ms) => setTimeout(fn, ms / SPEED);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- A fake Decaid -----------------------------------------------------------

// One stored shot, sampled ten times a second: `prepare` seconds of the
// machine getting ready, then preinfusion, then pouring. `flow` and
// `weightFlow` are functions of the seconds since the pour began.
function makeShot(options = {}) {
  const {
    id = "shot-" + Math.random().toString(16).slice(2, 10),
    seconds = 28,
    prepare = 2,
    preinfusion = 0,
    flow = () => 2,
    weightFlow = () => 1.8,
    scale = true,
    profile = "House espresso",
    stopReason = "targetWeight",
    createdAt = new Date().toISOString(),
  } = options;
  const start = Date.UTC(2026, 0, 5, 9, 0, 0);
  const stamp = (ms) => new Date(start + ms).toISOString().replace("Z", "000");
  const measurements = [];
  const total = Math.round((prepare + seconds) * 10);
  for (let i = 0; i <= total; i++) {
    const at = i / 10;
    const pouring = at - prepare;
    let substate = "preparingForShot";
    if (pouring >= 0) substate = pouring < preinfusion ? "preinfusion" : "pouring";
    measurements.push({
      machine: {
        timestamp: stamp(i * 100),
        state: { state: "espresso", substate },
        flow: pouring >= 0 ? flow(pouring) : 4.6,
        pressure: 8,
      },
      scale: scale
        ? { timestamp: stamp(i * 100), weight: 0, weightFlow: pouring >= 0 ? weightFlow(pouring) : 0 }
        : null,
      volume: 0,
    });
  }
  return {
    id,
    timestamp: stamp(0),
    createdAt,
    updatedAt: createdAt,
    measurements,
    workflow: { profile: { title: profile, steps: [] }, context: {} },
    annotations: {},
    stopReason,
  };
}

// Loads the plugin against a fake host. `stored` is what Decaid's plugin
// storage already holds; `storage: false` leaves the host without storage.
async function load(settings, options = {}) {
  const kept = options.kept || new Map(Object.entries(options.stored || {}));
  const shots = new Map();
  const world = {
    kept,
    shots,
    emitted: [],
    requests: [],
    puts: [],
    latest: null,
    workflowTitle: "House espresso",
    profiles: new Map(),
    plugin: null,
  };
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
  const fakeFetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const path = String(url).replace("http://localhost:8080/api/v1", "");
    world.requests.push(method + " " + path);
    if (method === "PUT" && path.startsWith("/shots/")) {
      world.puts.push({ id: decodeURIComponent(path.slice(7)), body: JSON.parse(init.body) });
      return reply(200, {});
    }
    if (path === "/shots/latest") {
      if (!world.latest) return reply(404, { error: "none" });
      const { measurements, ...rest } = world.latest;
      return reply(200, rest);
    }
    if (path.startsWith("/shots/")) {
      const shot = shots.get(decodeURIComponent(path.slice(7)));
      return shot ? reply(200, shot) : reply(404, { error: "none" });
    }
    if (path === "/workflow") return reply(200, { profile: { title: world.workflowTitle } });
    if (path.startsWith("/profiles/")) {
      const title = world.profiles.get(decodeURIComponent(path.slice(10)));
      return title ? reply(200, { id: "x", profile: { title } }) : reply(404, {});
    }
    return reply(404, {});
  };
  const host = {
    log: () => {},
    emit: (name, payload) => world.emitted.push({ name, payload }),
    devices: {},
  };
  if (options.storage !== false) {
    host.storage = (command) => {
      if (command.type === "read") {
        const value = kept.has(command.key) ? kept.get(command.key) : null;
        queueMicrotask(() =>
          world.plugin.onEvent({ name: "storageRead", payload: { key: command.key, value } }),
        );
      } else {
        // Stored as JSON, as a real store would: no shared objects.
        kept.set(command.key, JSON.parse(JSON.stringify(command.data)));
        queueMicrotask(() =>
          world.plugin.onEvent({ name: "storageWrite", payload: command.data }),
        );
      }
    };
  }
  const createPlugin = new Function(
    "fetch", "setTimeout", "clearTimeout",
    source + "; return createPlugin;",
  )(fakeFetch, fastTimeout, clearTimeout);
  world.plugin = createPlugin(host);
  world.plugin.onLoad(settings);
  await pause(5);

  world.call = async (endpoint, { method = "GET", body = null, query = {}, headers = {} } = {}) => {
    const answer = await world.plugin.__httpRequestHandler({
      requestId: "r-" + endpoint, endpoint, method, headers, body, query,
    });
    assert.equal(answer.requestId, "r-" + endpoint, "the answer carries the request id");
    return answer;
  };
  world.json = async (endpoint, options) => {
    const answer = await world.call(endpoint, options);
    return { status: answer.status, body: JSON.parse(answer.body) };
  };
  world.state = async () => (await world.json("state")).body;
  world.skin = async () => (await world.json("skin")).body;
  world.machine = (state, substate = "idle") =>
    world.plugin.onEvent({
      name: "stateUpdate",
      payload: { timestamp: new Date().toISOString(), state: { state, substate }, flow: 0 },
    });
  // An espresso from start to stored record, as Decaid reports it.
  world.pull = async (shotOptions) => {
    world.machine("idle");
    world.machine("espresso", "preparingForShot");
    world.machine("espresso", "pouring");
    const shot = makeShot(shotOptions);
    shots.set(shot.id, shot);
    world.latest = shot;
    world.machine("idle");
    world.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
    await pause(10);
    return shot;
  };
  world.verdict = async (shotOptions) => {
    await world.pull(shotOptions);
    return (await world.state()).last;
  };
  return world;
}

const rule = (time, flow) => ({
  time: { on: true, min: 18, max: 40, idealMin: 25, idealMax: 32, ...time },
  flow: { on: false, min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5, ...flow },
});

const stripOf = (answer) => answer.surfaces.find((surface) => surface.kind === "shot-strip");
const ownCells = (answer) => stripOf(answer).cells.filter((cell) => !cell.cell);

// --- The manifest ------------------------------------------------------------

{
  assert.equal(manifest.id, "shot-check.reaplugin", "plugin id");
  assert.deepEqual(
    manifest.permissions,
    ["log", "api", "emit", "pluginStorage", "events.machine", "events.shots", "events.workflow"],
    "permissions: only ones Decaid 0.9.2 knows (an unknown one stops the plugin loading)",
  );
  const endpoints = manifest.api.map((entry) => entry.id + ":" + entry.type);
  assert.deepEqual(
    endpoints,
    ["skin:http", "ui:http", "state:http", "rules:http", "check:http", "changed:websocket"],
    "declared endpoints",
  );
  for (const [key, setting] of Object.entries(manifest.settings)) {
    assert.ok(setting.label && setting.description, key + " has a label and a description");
    assert.ok(["boolean", "number", "enum", "string"].includes(setting.type), key + " type");
  }
}

// --- Before any shot ---------------------------------------------------------

{
  const t = await load();
  const state = await t.state();
  assert.equal(state.phase, "none", "nothing judged yet");
  assert.equal(state.last, null, "no last result");
  assert.equal(state.flowUnit, "ml/s", "machine flow by default");

  const answer = await t.skin();
  assert.equal(answer.version, 1, "skin answer version");
  assert.deepEqual(answer.live, { endpoint: "changed" }, "live updates on the changed socket");
  assert.equal(answer.settingsOpen.presentation, "overlay", "Settings opens the page as an overlay");
  const strip = stripOf(answer);
  assert.equal(strip.show, "always", "the row stays up");
  assert.equal(strip.layout, "row", "laid out like the stock row");
  assert.deepEqual(
    strip.cells.map((cell) => cell.cell || "own"),
    ["waterTemp", "steamTemp", "tank", "clock", "own", "weight"],
    "the stock readings, with the result before Weight",
  );
  assert.ok(strip.cells.length <= 9, "at most 9 cells");
  const [cell] = ownCells(answer);
  assert.equal(cell.label, "Shot check", "label before any shot");
  assert.equal(cell.text, "No shot yet", "text before any shot");
  assert.equal(cell.action.type, "open", "the result cell opens the page");
  assert.equal(
    answer.surfaces.some((surface) => surface.kind === "header-button"),
    false,
    "no header button unless asked for: the skin draws only one across all plugins",
  );
  const menus = answer.surfaces.filter((surface) => surface.kind === "menu-item");
  assert.deepEqual(
    menus.map((item) => item.menu + ":" + item.action.view),
    ["profile:limits", "shot-history:shot"],
    "menu entries for a profile's limits and for a past shot",
  );
  // The skin's limits on text lengths and ids.
  for (const surface of answer.surfaces) {
    assert.match(surface.id, /^[A-Za-z0-9_-]{1,40}$/, "surface id");
    if (surface.label) assert.ok(surface.label.length <= 40, "label length");
  }
}

// The two display settings.
{
  const t = await load({ ShowInInfoRow: false, HeaderButton: true });
  const answer = await t.skin();
  assert.equal(stripOf(answer), undefined, "info row left alone when switched off");
  const button = answer.surfaces.find((surface) => surface.kind === "header-button");
  assert.equal(button.label, "Shot check", "header button when asked for");
  assert.equal(button.text, "No shot yet", "header button text");
}

// --- A shot, from start to result --------------------------------------------

{
  const t = await load();
  t.machine("idle");
  assert.equal(t.emitted.length, 0, "idle changes nothing");

  t.machine("espresso", "preparingForShot");
  assert.equal((await t.state()).phase, "running", "espresso started");
  assert.equal(ownCells(await t.skin())[0].text, "Checking…", "the row says a shot is being checked");
  assert.deepEqual(t.emitted.at(-1), { name: "changed", payload: { what: "skin" } }, "the skin is told");
  const afterStart = t.emitted.length;
  t.machine("espresso", "pouring");
  t.machine("espresso", "pouring");
  assert.equal(t.emitted.length, afterStart, "samples during the shot are not announced");

  const shot = makeShot({ seconds: 28, flow: () => 2 });
  t.shots.set(shot.id, shot);
  t.latest = shot;
  t.machine("idle");
  assert.equal((await t.state()).phase, "waiting", "ended, record not judged yet");
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(10);

  const state = await t.state();
  assert.equal(state.phase, "result", "judged");
  assert.equal(state.last.shotId, shot.id, "the stored shot was judged");
  assert.equal(state.last.result, "pass", "28 s passes 18 to 40");
  assert.equal(state.last.seconds, 28, "shot time");
  assert.equal(state.last.endFlow, 2, "ending flow is measured even when not checked");
  assert.equal(state.last.advice, "none", "28 s is ideal");
  assert.deepEqual(state.last.lines, ["Shot time 28 s: ideal (25 to 32 s)."], "what the page says");
  assert.equal(state.last.profile, "House espresso", "the shot's profile");
  assert.equal(state.last.ownLimits, false, "judged by the default limits");

  const cells = ownCells(await t.skin());
  assert.deepEqual(
    cells.map((cell) => [cell.label, cell.text, cell.color]),
    [["Shot PASS", "28 s", "ongoing"], ["Grind", "No change", "ongoing"]],
    "the row shows the verdict and the grind advice",
  );
  for (const cell of cells) {
    assert.ok(cell.label.length <= 12 && cell.text.length <= 16, "fits a strip cell");
  }

  assert.equal(t.puts.length, 1, "the result is saved with the shot");
  assert.equal(t.puts[0].id, shot.id, "on the right shot");
  assert.deepEqual(
    t.puts[0].body,
    {
      annotations: {
        extras: {
          shotCheck: {
            version: 1, result: "pass", advice: "none", seconds: 28, endFlow: 2,
            flowUnit: "ml/s", profile: "House espresso",
          },
        },
      },
    },
    "what is saved with the shot",
  );
  assert.equal(t.kept.get("last").shotId, shot.id, "the last result is kept across a reload");

  // The same shot announced twice is judged once.
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(10);
  assert.equal(t.puts.length, 1, "no second save");
}

// --- The shot time against the limits ----------------------------------------

{
  const cases = [
    [10, "fail", "finer", "Shot FAIL", "red", "Shot time 10 s: too short (limit 18 to 40 s)."],
    [18, "pass", "finer", "Shot PASS", "amber", "Shot time 18 s: within the limit, shorter than ideal (25 to 32 s)."],
    [25, "pass", "none", "Shot PASS", "ongoing", "Shot time 25 s: ideal (25 to 32 s)."],
    [32, "pass", "none", "Shot PASS", "ongoing", "Shot time 32 s: ideal (25 to 32 s)."],
    [36, "pass", "coarser", "Shot PASS", "amber", "Shot time 36 s: within the limit, longer than ideal (25 to 32 s)."],
    [40, "pass", "coarser", "Shot PASS", "amber", "Shot time 40 s: within the limit, longer than ideal (25 to 32 s)."],
    [45, "fail", "coarser", "Shot FAIL", "red", "Shot time 45 s: too long (limit 18 to 40 s)."],
  ];
  const t = await load();
  for (const [seconds, result, advice, label, color, line] of cases) {
    const verdict = await t.verdict({ seconds });
    assert.equal(verdict.result, result, seconds + " s result");
    assert.equal(verdict.advice, advice, seconds + " s advice");
    assert.deepEqual(verdict.lines, [line], seconds + " s sentence");
    const [cell, grind] = ownCells(await t.skin());
    assert.deepEqual([cell.label, cell.text, cell.color], [label, seconds + " s", color], seconds + " s row");
    assert.equal(
      grind.text,
      { finer: "Finer", coarser: "Coarser", none: "No change" }[advice],
      seconds + " s grind cell",
    );
  }
  assert.equal((await t.state()).last.adviceText, "Grind coarser.", "advice in words");
}

// The time the machine spends getting ready is not part of the shot, and
// preinfusion is.
{
  const t = await load();
  const verdict = await t.verdict({ prepare: 9, preinfusion: 6, seconds: 27 });
  assert.equal(verdict.seconds, 27, "counted from the start of preinfusion");
}

// Without an ideal range there is no grind advice.
{
  const t = await load();
  const saved = await t.json("rules", {
    method: "POST",
    body: { profile: null, rule: rule({ idealMin: null, idealMax: null }) },
  });
  assert.equal(saved.status, 200, "default limits without an ideal range accepted");
  const verdict = await t.verdict({ seconds: 20 });
  assert.equal(verdict.result, "pass", "20 s passes");
  assert.equal(verdict.advice, null, "no advice without an ideal range");
  assert.deepEqual(verdict.lines, ["Shot time 20 s: within the limit (18 to 40 s)."], "sentence");
  const cells = ownCells(await t.skin());
  assert.equal(cells.length, 1, "no Grind cell without advice");
  assert.equal(cells[0].color, "ongoing", "a plain pass");
}

// --- The ending flow ---------------------------------------------------------

{
  const t = await load();
  await t.json("rules", { method: "POST", body: { profile: null, rule: rule({}, { on: true }) } });

  // Only the last 3 seconds count: 8 ml/s early on does not matter.
  let verdict = await t.verdict({ seconds: 28, flow: (at) => (at < 24.95 ? 8 : 2) });
  assert.equal(verdict.endFlow, 2, "average over the last 3 s");
  assert.equal(verdict.result, "pass", "2 ml/s passes 1 to 3.5");
  assert.equal(verdict.advice, "none", "time and flow both ideal");
  assert.deepEqual(
    verdict.lines,
    ["Shot time 28 s: ideal (25 to 32 s).", "Ending flow 2 ml/s: ideal (1.5 to 2.5 ml/s)."],
    "one sentence each",
  );

  verdict = await t.verdict({ seconds: 28, flow: () => 4.2 });
  assert.equal(verdict.result, "fail", "4.2 ml/s is over the limit");
  assert.equal(verdict.advice, "finer", "a fast ending flow means finer");
  assert.equal(verdict.lines[1], "Ending flow 4.2 ml/s: too fast (limit 1 to 3.5 ml/s).", "sentence");
  let [cell] = ownCells(await t.skin());
  assert.deepEqual([cell.label, cell.text], ["Shot FAIL", "4.2 ml/s"], "the row shows the number that failed");

  verdict = await t.verdict({ seconds: 28, flow: () => 0.6 });
  assert.equal(verdict.result, "fail", "0.6 ml/s is under the limit");
  assert.equal(verdict.advice, "coarser", "a slow ending flow means coarser");

  verdict = await t.verdict({ seconds: 28, flow: () => 3 });
  assert.equal(verdict.result, "pass", "3 ml/s passes");
  assert.equal(verdict.advice, "finer", "faster than ideal: finer");

  // Time says finer (short), flow says coarser (slow): no blind advice.
  verdict = await t.verdict({ seconds: 20, flow: () => 1.2 });
  assert.equal(verdict.result, "pass", "both inside their limits");
  assert.equal(verdict.advice, "check", "time and flow disagree");
  assert.match(verdict.adviceText, /disagree/, "says so");
  const cells = ownCells(await t.skin());
  assert.deepEqual([cells[1].label, cells[1].text, cells[1].color], ["Grind", "Check", "amber"], "grind cell");

  // Both failing: the row shows the shot time.
  verdict = await t.verdict({ seconds: 10, flow: () => 5 });
  [cell] = ownCells(await t.skin());
  assert.equal(cell.text, "10 s", "time shown when both fail");
}

// Flow checked alone.
{
  const t = await load();
  await t.json("rules", {
    method: "POST",
    body: { profile: null, rule: rule({ on: false }, { on: true }) },
  });
  const verdict = await t.verdict({ seconds: 60, flow: () => 2 });
  assert.equal(verdict.result, "pass", "time is not checked, so 60 s is fine");
  assert.equal(verdict.time, null, "no time judgement");
  assert.equal(ownCells(await t.skin())[0].text, "2 ml/s", "the row shows the flow");
}

// The scale's flow, when chosen.
{
  const t = await load({ FlowSource: "Scale (g/s)" });
  assert.equal((await t.state()).flowUnit, "g/s", "scale flow is in g/s");
  await t.json("rules", { method: "POST", body: { profile: null, rule: rule({}, { on: true }) } });

  let verdict = await t.verdict({ seconds: 28, flow: () => 9, weightFlow: () => 2.2 });
  assert.equal(verdict.endFlow, 2.2, "the scale's flow, not the machine's");
  assert.equal(verdict.result, "pass", "2.2 g/s passes");
  assert.equal(verdict.lines[1], "Ending flow 2.2 g/s: ideal (1.5 to 2.5 g/s).", "sentence in g/s");

  // No scale on this shot: the time is still judged.
  verdict = await t.verdict({ seconds: 28, scale: false });
  assert.equal(verdict.result, "pass", "judged by time alone");
  assert.equal(verdict.endFlow, null, "no ending flow");
  assert.equal(verdict.flow.where, "missing", "flow marked as not read");
  assert.equal(verdict.lines[1], "Ending flow: no scale reading, so it was not checked.", "says so");
}

// --- Shots that are not judged -----------------------------------------------

{
  const t = await load();
  let verdict = await t.verdict({ seconds: 3 });
  assert.equal(verdict.result, "skipped", "a 3 s shot is not judged");
  assert.deepEqual(verdict.lines, ["The shot was shorter than 5 s (3 s)."], "and says why");
  let cells = ownCells(await t.skin());
  assert.deepEqual([cells.length, cells[0].label, cells[0].text], [1, "Shot check", "Not checked"], "row");
  assert.equal(t.puts.length, 0, "nothing is saved with a shot that was not judged");

  verdict = await t.verdict({ seconds: 28, stopReason: "error" });
  assert.equal(verdict.result, "skipped", "a shot that ended with an error is not judged");

  verdict = await t.verdict({ seconds: 28, stopReason: "disconnected" });
  assert.equal(verdict.result, "skipped", "nor one that lost the machine");

  await t.json("rules", {
    method: "POST",
    body: { profile: null, rule: rule({ on: false }, { on: false }) },
  });
  verdict = await t.verdict({ seconds: 28 });
  assert.equal(verdict.result, "skipped", "nothing switched on, nothing judged");
  assert.deepEqual(verdict.lines, ["No limits are switched on for this profile."], "and says why");
}

// The shortest shot judged is a setting.
{
  const t = await load({ MinShotSeconds: 2 });
  assert.equal((await t.verdict({ seconds: 3 })).result, "fail", "3 s is judged when the setting says 2");
  const clamped = await load({ MinShotSeconds: 500, EndWindowSeconds: 0 });
  const state = await clamped.state();
  assert.equal(state.minShotSeconds, 30, "the setting is held to 30 s");
  assert.equal(state.endWindowSeconds, 0.5, "the averaging window is held to 0.5 s");
}

// A record with no pouring in it.
{
  const t = await load();
  t.machine("espresso");
  const shot = makeShot();
  shot.measurements = shot.measurements.filter(
    (sample) => sample.machine.state.substate === "preparingForShot",
  );
  t.shots.set(shot.id, shot);
  t.machine("idle");
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(10);
  assert.equal((await t.state()).last.result, "skipped", "no pouring data, not judged");
}

// Saving with the shot can be switched off.
{
  const t = await load({ SaveToShot: false });
  await t.pull({ seconds: 28 });
  assert.equal((await t.state()).last.result, "pass", "still judged");
  assert.equal(t.puts.length, 0, "but not written to the shot");
}

// --- Shots that were not just pulled -----------------------------------------

// An imported shot arrives as a stored shot too. No espresso was seen, so it
// is not even read.
{
  const t = await load();
  const shot = makeShot({ seconds: 10 });
  t.shots.set(shot.id, shot);
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(10);
  assert.equal((await t.state()).phase, "none", "an import is not judged");
  assert.equal(t.requests.length, 0, "and not fetched");
}

// An espresso Decaid did not store: the newest stored shot is an older one,
// and it must not be shown as this espresso's result.
{
  const t = await load();
  await t.pull({ seconds: 28 });
  const before = (await t.state()).last.shotId;
  const old = makeShot({ seconds: 10, createdAt: new Date(Date.now() - 3600000).toISOString() });
  t.shots.set(old.id, old);
  t.latest = old;
  const saves = t.puts.length;

  t.machine("espresso", "pouring");
  assert.equal((await t.state()).phase, "running", "a new espresso");
  t.machine("idle");
  assert.equal((await t.state()).phase, "waiting", "waiting for its record");
  await pause(15000 / SPEED + 60);
  const state = await t.state();
  assert.equal(state.phase, "result", "gave up waiting");
  assert.equal(state.last.shotId, before, "the previous result is back, not the older shot");
  assert.equal(t.puts.length, saves, "the older shot was not written to");

  // The same older record announced directly is refused as well.
  t.machine("espresso", "pouring");
  t.machine("idle");
  t.plugin.onEvent({ name: "shotStored", payload: { id: old.id } });
  await pause(10);
  assert.equal((await t.state()).last.shotId, before, "an old record is not this espresso's shot");
}

// Decaid stored the shot but never announced it: it is found after the wait.
{
  const t = await load();
  t.machine("espresso", "pouring");
  const shot = makeShot({ seconds: 45 });
  t.shots.set(shot.id, shot);
  t.latest = shot;
  t.machine("idle");
  assert.equal((await t.state()).phase, "waiting", "waiting");
  await pause(15000 / SPEED + 60);
  const state = await t.state();
  assert.equal(state.last.shotId, shot.id, "the unannounced shot was found");
  assert.equal(state.last.result, "fail", "and judged");
}

// With nothing stored at all, the row goes back to where it was.
{
  const t = await load();
  t.machine("espresso", "pouring");
  t.machine("idle");
  await pause(15000 / SPEED + 60);
  assert.equal((await t.state()).phase, "none", "no shot, no result");
  assert.equal(ownCells(await t.skin())[0].text, "No shot yet", "row");
}

// A shot record that cannot be read does not leave the row stuck.
{
  const t = await load();
  t.machine("espresso", "pouring");
  t.machine("idle");
  t.plugin.onEvent({ name: "shotStored", payload: { id: "missing" } });
  await pause(10);
  assert.equal((await t.state()).phase, "none", "back to nothing");
}

// --- Limits per profile ------------------------------------------------------

{
  const t = await load();
  let answer = await t.json("rules");
  assert.equal(answer.status, 200, "limits can be read");
  assert.equal(answer.body.profile, "House espresso", "for the profile in use");
  assert.equal(answer.body.own, false, "which starts on the default limits");
  assert.deepEqual(answer.body.rule, answer.body.default, "the default limits");
  assert.deepEqual(
    answer.body.default.time,
    { on: true, min: 18, max: 40, idealMin: 25, idealMax: 32 },
    "built-in default: 18 to 40 s, ideal 25 to 32 s",
  );
  assert.equal(answer.body.default.flow.on, false, "ending flow is off until switched on");

  // A profile gets its own limits.
  const turbo = rule({ min: 10, max: 20, idealMin: 13, idealMax: 17 });
  answer = await t.json("rules", { method: "POST", body: { profile: " Turbo ", rule: turbo } });
  assert.equal(answer.status, 200, "own limits saved");
  assert.equal(answer.body.profile, "Turbo", "the title is trimmed");
  assert.equal(answer.body.own, true, "the profile has its own limits now");
  assert.deepEqual(t.kept.get("rules").profiles.Turbo.time, turbo.time, "and they are stored");

  let verdict = await t.verdict({ seconds: 15, profile: "Turbo" });
  assert.equal(verdict.result, "pass", "15 s passes Turbo's 10 to 20 s");
  assert.equal(verdict.ownLimits, true, "judged by its own limits");
  verdict = await t.verdict({ seconds: 15, profile: "House espresso" });
  assert.equal(verdict.result, "fail", "15 s fails the default 18 to 40 s");
  assert.equal(verdict.ownLimits, false, "judged by the default limits");

  // Read by title, and by the id the skin's profile menu passes.
  answer = await t.json("rules", { query: { profile: "Turbo" } });
  assert.equal(answer.body.rule.time.max, 20, "read by title");
  t.profiles.set("profile:abc123", "Turbo");
  answer = await t.json("rules", { query: { profileId: "profile:abc123" } });
  assert.equal(answer.body.profile, "Turbo", "read by profile id");
  assert.equal(answer.body.own, true, "its own limits");
  answer = await t.json("rules", { query: { profileId: "profile:unknown" } });
  assert.equal(answer.status, 404, "an unknown profile id is refused");

  // Changing the default leaves the profile's own limits alone.
  answer = await t.json("rules", {
    method: "POST",
    body: { profile: null, rule: rule({ min: 20, max: 35, idealMin: 24, idealMax: 30 }) },
  });
  assert.equal(answer.body.default.time.min, 20, "default changed");
  assert.equal((await t.json("rules", { query: { profile: "Turbo" } })).body.rule.time.min, 10, "Turbo kept");

  // Removing a profile's own limits puts it back on the default.
  answer = await t.json("rules", { method: "POST", body: { profile: "Turbo", rule: null } });
  assert.equal(answer.body.own, false, "back on the default");
  assert.equal(answer.body.rule.time.min, 20, "which is the changed default");
  assert.equal(t.kept.get("rules").profiles.Turbo, undefined, "removed from storage");

  // A reload reads the same limits back.
  const again = await load(undefined, { kept: t.kept });
  assert.equal((await again.json("rules")).body.default.time.min, 20, "limits survive a reload");
}

// What is refused, and that a refusal changes nothing.
{
  const t = await load();
  const bad = [
    [rule({ min: 40, max: 18 }), /lowest first/],
    [rule({ min: 0 }), /between 1 and 300/],
    [rule({ max: 301 }), /between 1 and 300/],
    [rule({ min: null }), /enter both limits/],
    [rule({ min: "abc" }), /enter both limits/],
    [rule({ idealMin: null }), /both ideal values/],
    [rule({ idealMin: 10 }), /inside the limits/],
    [rule({ idealMin: 32, idealMax: 25 }), /inside the limits/],
    [rule({}, { on: true, max: 25 }), /Ending flow.*between 0.1 and 20/],
  ];
  for (const [candidate, message] of bad) {
    const answer = await t.json("rules", { method: "POST", body: { profile: null, rule: candidate } });
    assert.equal(answer.status, 400, "refused: " + message);
    assert.match(answer.body.error, message, "with a reason");
  }
  assert.equal(t.kept.has("rules"), false, "nothing was stored");
  assert.equal((await t.json("rules")).body.default.time.min, 18, "the default is unchanged");
  const noProfile = await t.json("rules", { method: "POST", body: { profile: "", rule: null } });
  assert.equal(noProfile.status, 400, "removing needs a profile");
  assert.equal((await t.call("rules", { method: "DELETE" })).status, 405, "GET or POST only");
}

// Stored limits that are damaged are dropped; the rest is kept.
{
  const t = await load(undefined, {
    stored: {
      rules: {
        default: rule({ min: 50, max: 10 }),
        profiles: { Good: rule({ min: 20, max: 30, idealMin: null, idealMax: null }), Bad: { time: 5 } },
      },
    },
  });
  const body = (await t.json("rules", { query: { profile: "Good" } })).body;
  assert.equal(body.default.time.min, 18, "a damaged default falls back to the built-in one");
  assert.equal(body.own, true, "a good profile entry is kept");
  assert.equal((await t.json("rules", { query: { profile: "Bad" } })).body.own, false, "a bad one is dropped");
}

// Without storage the limits cannot be saved, and the plugin says so.
{
  const t = await load(undefined, { storage: false });
  const answer = await t.json("rules");
  assert.equal(answer.status, 503, "limits need storage");
  assert.match(answer.body.error, /storage/i, "and says so");
  assert.equal((await t.verdict({ seconds: 28 })).result, "pass", "shots are still judged, by the built-in limits");
}

// A save Decaid never confirms is reported, and undone in memory.
{
  const t = await load();
  const real = t.plugin.onEvent;
  t.plugin.onEvent = (event) => {
    if (event.name !== "storageWrite") real.call(t.plugin, event);
  };
  const answer = await t.json("rules", {
    method: "POST",
    body: { profile: null, rule: rule({ min: 20 }) },
  });
  assert.equal(answer.status, 503, "an unconfirmed save fails");
  assert.match(answer.body.error, /did not confirm/, "and says so");
  assert.equal((await t.json("rules")).body.default.time.min, 18, "the change was undone");
}

// --- The last result survives a reload ---------------------------------------

{
  const first = await load();
  const shot = await first.pull({ seconds: 45 });
  const second = await load(undefined, { kept: first.kept });
  const state = await second.state();
  assert.equal(state.phase, "result", "result restored");
  assert.equal(state.last.shotId, shot.id, "the same shot");
  assert.equal(ownCells(await second.skin())[0].label, "Shot FAIL", "shown again");
}

// --- Checking a past shot on request -----------------------------------------

{
  const t = await load();
  await t.pull({ seconds: 28 });
  const shown = (await t.state()).last.shotId;
  const past = makeShot({ seconds: 12 });
  t.shots.set(past.id, past);
  const emitted = t.emitted.length;

  let answer = await t.json("check", { query: { shotId: past.id } });
  assert.equal(answer.status, 200, "a past shot can be checked");
  assert.equal(answer.body.result, "fail", "and is judged");
  assert.equal((await t.state()).last.shotId, shown, "without changing what the dashboard shows");
  assert.equal(t.emitted.length, emitted, "or telling the skin anything");
  assert.equal(t.puts.length, 1, "or writing to that shot");

  answer = await t.json("check", { method: "POST", body: {} });
  assert.equal(answer.body.shotId, t.latest.id, "no id means the newest shot");
  answer = await t.json("check", { query: { shotId: "nope" } });
  assert.equal(answer.status, 404, "an unknown shot is refused");
}

// --- The page ----------------------------------------------------------------

{
  const t = await load();
  const page = await t.call("ui");
  assert.equal(page.status, 200, "page served");
  assert.match(page.headers["Content-Type"], /^text\/html/, "as html");
  assert.equal(page.headers["Content-Security-Policy"], undefined, "no framing header without an origin");
  for (const id of [
    "card", "headline", "lines", "advice", "tab-profile", "tab-default", "save", "remove", "close", "note",
    "time-on", "time-min", "time-max", "time-idealMin", "time-idealMax",
    "flow-on", "flow-min", "flow-max", "flow-idealMin", "flow-idealMax",
  ]) {
    assert.ok(page.body.includes('id="' + id + '"'), "page has #" + id);
  }
  assert.doesNotMatch(page.body, /color-scheme/, "no colour scheme: the skin needs a transparent page");
  assert.match(page.body, /streamline:ready/, "tells the skin it is ready");
  assert.match(page.body, /streamline:size/, "and how big it is");
  // The page's script must at least parse.
  const script = /<script>([\s\S]*?)<\/script>/.exec(page.body)[1];
  assert.doesNotThrow(() => new Function(script), "the page script parses");

  const light = (await t.call("ui", { query: { theme: "light" } })).body;
  const dark = (await t.call("ui", { query: { theme: "dark" } })).body;
  assert.notEqual(light, dark, "light and dark differ");
  assert.equal((await t.call("ui", { query: { theme: "<script>" } })).body, light, "an unknown theme is light");

  // A skin on another origin may frame the page; the origin is validated.
  const framed = await t.call("ui", { headers: { Origin: "http://localhost:8044" } });
  assert.equal(
    framed.headers["Content-Security-Policy"],
    "frame-ancestors 'self' http://localhost:8044",
    "frame-ancestors for the skin's origin",
  );
  const referred = await t.call("ui", { headers: { referer: "http://192.168.1.20:3000/index.html?x=1" } });
  assert.equal(
    referred.headers["Content-Security-Policy"],
    "frame-ancestors 'self' http://192.168.1.20:3000",
    "from the Referer when there is no Origin",
  );
  for (const hostile of ["javascript:alert(1)", "http://a b", "http://x; script-src *", "null"]) {
    const answer = await t.call("ui", { headers: { Origin: hostile } });
    assert.equal(answer.headers["Content-Security-Policy"], undefined, "refused origin: " + hostile);
  }

  const unknown = await t.call("nope");
  assert.equal(unknown.status, 404, "unknown endpoint");
}

// --- Unloading ---------------------------------------------------------------

{
  const t = await load();
  t.machine("espresso", "pouring");
  t.machine("idle");
  t.plugin.onUnload();
  await pause(15000 / SPEED + 60);
  assert.deepEqual(t.requests, [], "an unloaded plugin does not go looking for the shot");
}

console.log("shot-check tests: OK");
