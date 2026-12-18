// What the offline tests run the plugin against: a fake host, a fake Decaid
// API, and shots made to order.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "shot-check.reaplugin");
const source = readFileSync(join(dir, "plugin.js"), "utf8");
export const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

// The plugin's waits (15 s before it looks for an unannounced shot, 2 to 3 s
// for storage) run 100 times faster here.
export const SPEED = 100;
const fastTimeout = (fn, ms) => setTimeout(fn, ms / SPEED);
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every made shot starts at the same moment, written as Decaid writes it.
const SHOT_START = Date.UTC(2026, 0, 5, 9, 0, 0);
const stamp = (ms) => new Date(SHOT_START + ms).toISOString().replace("Z", "000");

// One stored shot, sampled ten times a second: `prepare` seconds of the
// machine getting ready, then preinfusion, then pouring. `flow` and
// `weightFlow` are functions of the seconds since the pour began.
export function makeShot(options = {}) {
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
    context = {},
  } = options;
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
    workflow: { profile: { title: profile, steps: [] }, context },
    annotations: {},
    stopReason,
  };
}

// The stop reasons of a shot that Decaid itself ended.
const DECAID_STOPS = ["targetWeight", "targetVolume"];

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: "",
  text: async () => JSON.stringify(body),
  json: async () => body,
});

// A grinder Decaid can set, as its /grinder routes show it. `travelMs` is how
// long a move takes; `refuse` is the error text for the next command; `jam`
// makes the next move end in a problem; `stuck` makes it never end.
export function makeGrinder(options = {}) {
  return {
    id: "motor-1", setting: 18, min: 15, max: 23, step: 0.1,
    travelMs: 8, refuse: null, jam: false, stuck: false, state: "idle",
    commands: [],
    ...options,
  };
}

function grinderReply(world, method, path, init) {
  const grinder = world.grinder;
  if (!grinder) return reply(503, { error: "No grinder connected" });
  // A grinder that answers for itself, such as a simulated one.
  if (grinder.answer) return grinder.answer(method, path, init).then(([status, body]) => reply(status, body));
  if (path === "/grinder/info") {
    const control = grinder.min === null
      ? { kind: "opaque" }
      : { kind: "numeric", min: grinder.min, max: grinder.max, step: grinder.step };
    return reply(200, {
      deviceId: grinder.id, capabilities: ["grindSetting"], controls: { grindSetting: control },
    });
  }
  if (path === "/grinder/state") {
    return reply(200, grinder.state === "idle"
      ? { state: "idle", setting: String(grinder.setting) }
      : { state: grinder.state });
  }
  if (path !== "/grinder/setting" || method !== "PUT") return reply(404, {});
  const { setting } = JSON.parse(init.body);
  assert.equal(typeof setting, "string", "Decaid takes the setting as a string");
  grinder.commands.push(setting);
  if (grinder.refuse) return reply(500, { error: grinder.refuse });
  const value = Number(setting);
  if (value < grinder.min || value > grinder.max) return reply(500, { error: "Invalid grind setting" });
  grinder.state = "unknown";
  if (!grinder.stuck) {
    setTimeout(() => {
      if (grinder.jam) {
        grinder.state = "error";
        return;
      }
      grinder.state = "idle";
      grinder.setting = value;
      if (world.follow) world.setTile(value);
    }, grinder.travelMs);
  }
  return reply(200, null);
}

// Loads the plugin against a fake host. `stored` is what Decaid's plugin
// storage already holds; `storage: false` leaves the host without storage.
// `follow` stands in for Streamline's Follow Grinder switch. A test can step in
// while the plugin is busy: `world.onRequest(line)` runs before a request is
// answered, `world.onWrite(data)` before a write is confirmed, and a request
// whose line is in `world.hung` is never answered.
export async function load(settings, options = {}) {
  const kept = options.kept || new Map(Object.entries(options.stored || {}));
  const shots = new Map();
  const world = {
    kept,
    shots,
    emitted: [],
    requests: [],
    puts: [],
    logged: [],
    latest: null,
    workflowTitle: "House espresso",
    context: {},
    profiles: new Map(),
    grinder: options.grinder || null,
    follow: options.follow !== false,
    plugin: null,
    onRequest: null,
    onWrite: null,
    hung: [],
    failing: [],
  };
  const fakeFetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const path = String(url).replace("http://localhost:8080/api/v1", "");
    const line = method + " " + path;
    world.requests.push(line);
    if (world.onRequest) await world.onRequest(line);
    if (world.hung.includes(line)) return new Promise(() => {});
    if (path.startsWith("/grinder/")) return grinderReply(world, method, path, init);
    if (world.failing.includes(line)) return reply(500, { error: "broken" });
    if (method === "PUT" && path.startsWith("/shots/")) {
      const id = decodeURIComponent(path.slice(7));
      const body = JSON.parse(init.body);
      world.puts.push({ id, body });
      // Kept with the shot, as Decaid does, so the list below shows it.
      const shot = shots.get(id);
      const extras = body.annotations && body.annotations.extras;
      if (shot && extras) {
        shots.set(id, {
          ...shot,
          annotations: { ...shot.annotations, extras: { ...(shot.annotations || {}).extras, ...extras } },
        });
      }
      return reply(200, {});
    }
    // The stored shots, newest first and without their curves, as Decaid lists
    // them. `profileTitle` must match exactly; `world.ignoresTitle` is a Decaid
    // that does not know that filter and lists every profile.
    if (method === "GET" && path.startsWith("/shots?")) {
      const query = new URLSearchParams(path.slice(7));
      const limit = Math.min(100, Math.max(1, Number(query.get("limit")) || 20));
      const title = world.ignoresTitle ? null : query.get("profileTitle");
      const items = [...shots.values()].reverse()
        .filter((shot) => title === null || shot.workflow.profile.title === title)
        .slice(0, limit)
        .map(({ measurements, ...rest }) => rest);
      return reply(200, { items, total: items.length, limit, offset: 0 });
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
    if (path === "/workflow") return reply(200, world.workflow());
    if (path.startsWith("/profiles/")) {
      const title = world.profiles.get(decodeURIComponent(path.slice(10)));
      return title ? reply(200, { id: "x", profile: { title } }) : reply(404, {});
    }
    return reply(404, {});
  };
  const host = {
    log: (message) => world.logged.push(String(message)),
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
      } else if (!world.storageBroken) {
        // Stored as JSON, as a real store would: no shared objects.
        kept.set(command.key, JSON.parse(JSON.stringify(command.data)));
        if (world.onWrite) world.onWrite(command.data);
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

  world.workflow = () => ({ profile: { title: world.workflowTitle }, context: { ...world.context } });
  world.changeWorkflow = ({ title, ...context } = {}) => {
    if (title !== undefined) world.workflowTitle = title;
    world.context = { ...world.context, ...context };
    world.plugin.onEvent({ name: "workflowUpdated", payload: world.workflow() });
  };
  world.setTile = (value) => world.changeWorkflow({ grinderSetting: value.toFixed(2) });

  world.plugin.onLoad(settings);
  await pause(5);

  world.call = async (endpoint, { method = "GET", body = null, query = {}, headers = {} } = {}) => {
    const answer = await world.plugin.__httpRequestHandler({
      requestId: "r-" + endpoint, endpoint, method, headers, body, query,
    });
    assert.equal(answer.requestId, "r-" + endpoint, "the answer carries the request id");
    return answer;
  };
  world.json = async (endpoint, callOptions) => {
    const answer = await world.call(endpoint, callOptions);
    return { status: answer.status, body: JSON.parse(answer.body) };
  };
  world.state = async () => (await world.json("state")).body;
  world.skin = async () => (await world.json("skin")).body;
  world.machine = (state, substate = "idle") =>
    world.plugin.onEvent({
      name: "stateUpdate",
      payload: { timestamp: new Date().toISOString(), state: { state, substate }, flow: 0 },
    });
  // An espresso from start to stored record, as Decaid reports it. The shot
  // carries the workflow it was pulled with, unless told otherwise.
  //
  // The order matters. A shot Decaid stops at its weight or volume is stored
  // within a second or so, while a real machine goes on reporting "espresso"
  // for some seconds as it ends the shot. A shot that ends any other way is
  // stored after the machine has said it is done.
  world.pull = async (shotOptions = {}) => {
    world.machine("idle");
    world.machine("espresso", "preparingForShot");
    world.machine("espresso", "pouring");
    const shot = makeShot({ context: { ...world.context }, ...shotOptions });
    shots.set(shot.id, shot);
    world.latest = shot;
    const storedWhileEnding = DECAID_STOPS.includes(shot.stopReason);
    if (!storedWhileEnding) world.machine("idle");
    world.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
    await pause(10);
    if (storedWhileEnding) {
      world.machine("espresso", "pouringDone");
      world.machine("idle");
    }
    return shot;
  };
  // A shot from before, as the list of stored shots shows one that Shot check
  // judged: the number it was ground at and how long it ran, `hoursAgo` before
  // the shots pulled in a test. Call it oldest first.
  world.remember = ({
    grind, seconds, hoursAgo = 1, profile = world.workflowTitle, stopReason = "targetWeight",
    context = {}, judged = true,
  }) => {
    const id = "old-" + (shots.size + 1);
    shots.set(id, {
      id,
      timestamp: stamp(-hoursAgo * 3600 * 1000),
      createdAt: new Date().toISOString(),
      workflow: {
        profile: { title: profile, steps: [] },
        context: { ...world.context, grinderSetting: String(grind), ...context },
      },
      annotations: judged ? { extras: { shotCheck: { version: 1, result: "pass", seconds } } } : {},
      stopReason,
    });
    return id;
  };
  world.verdict = async (shotOptions) => {
    await world.pull(shotOptions);
    return (await world.state()).last;
  };
  return world;
}

export const rule = (time, flow) => ({
  time: { on: true, min: 18, max: 40, idealMin: 25, idealMax: 32, ...time },
  flow: { on: false, min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5, ...flow },
});

export const stripOf = (answer) => answer.surfaces.find((surface) => surface.kind === "shot-strip");
export const ownCells = (answer) => stripOf(answer).cells.filter((cell) => !cell.cell);
