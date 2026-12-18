// Shot check together with the real grind motor plugin and the real motor
// control code, turning a simulated grinder.
//
//   node scripts/test-with-motor.mjs
//
// Needs the grind motor project (https://github.com/jabclaw1-gif/zd19-grind-motor)
// next to this one, or its folder in GRIND_MOTOR_DIR, and a C++ compiler.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load, ownCells, pause } from "./fake-decaid.mjs";

const motorDir = resolve(
  process.env.GRIND_MOTOR_DIR || fileURLToPath(new URL("../../zd19-grind-motor", import.meta.url)),
);
const scratch = mkdtempSync(join(tmpdir(), "shot-check-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
process.env.GRIND_SIM = join(scratch, "sim");
execFileSync(join(motorDir, "scripts/build-sim.sh"), [process.env.GRIND_SIM], { stdio: "inherit" });

const fromMotor = (path) => import(pathToFileURL(join(motorDir, path)).href);
const { loadPlugin } = await fromMotor("test/helpers.mjs");
const { SimBoard } = await fromMotor("test/sim_board.mjs");

const PROFILE = "House espresso";
const FAST = { seconds: 20.3 };
const SLOW = { seconds: 36.3 };

// The grind motor plugin, connected to the simulated board and set up by its
// own page: 20 to 25, two turns for each number, now at 25.
const board = await SimBoard.start();
const motor = loadPlugin();
await motor.plugin.onLoad({});
const driver = motor.driver();
await driver.connect(board.context);

const motorState = async () => (await motor.request("state")).body;
async function until(what, condition) {
  for (let i = 0; i < 500; i++) {
    const now = await motorState();
    if (condition(now)) return now;
    await pause(10);
  }
  throw new Error("timed out waiting for " + what + ": " + JSON.stringify(await motorState()));
}
async function command(verb, value) {
  const { body } = await motor.request("command", { method: "POST", body: value === undefined ? { verb } : { verb, value } });
  assert.deepEqual(body, { ok: true }, verb);
}
await command("probe");
await until("the direction", (now) => now.direction && now.state !== "moving");
await command("ref", 20);
await command("jog", 3600);
await until("the first move", (now) => now.state !== "moving");
await command("span", 25);

// Decaid's grinder routes in front of it, with Decaid's own checks.
const grinder = {
  async answer(method, path, init) {
    const { grindSetting } = Object.assign({}, ...board.info.map((info) => info.controls));
    if (path === "/grinder/info") {
      return [200, { deviceId: "GrindMotor", capabilities: ["grindSetting"], controls: { grindSetting } }];
    }
    if (path === "/grinder/state") return [200, board.published.at(-1)];
    const { setting } = JSON.parse(init.body);
    const value = Number(setting);
    if (grindSetting.kind === "numeric" && !(value >= grindSetting.min && value <= grindSetting.max)) {
      return [500, { error: "Invalid grind setting" }];
    }
    try {
      await driver.setGrindSetting(setting);
      return [200, null];
    } catch (error) {
      return [500, { error: error.message }];
    }
  },
};

// One step at a time first; a sized change comes at the end.
const t = await load({ GrindAgree: 2, GrindSizing: false }, { grinder });
// Streamline's Follow Grinder: a number the grinder comes to rest at becomes the tile.
let followed = null;
let tiled = t; // the plugin whose Decaid shows the tile
const follow = setInterval(() => {
  const { setting } = board.published.at(-1);
  if (setting === undefined || setting === followed) return;
  followed = setting;
  tiled.setTile(Number(setting));
}, 2);
await pause(20);

const post = (body) => t.json("grind", { method: "POST", body });
const cell = async () => ownCells(await t.skin()).at(-1);
async function shoot(options, plugin = t) {
  await plugin.pull(options);
  for (let i = 0; i < 300; i++) {
    const now = (await plugin.json("grind")).body;
    if (!now.sending) break;
    await pause(10);
  }
  await pause(10);
}

assert.equal((await post({ mode: "auto", profile: PROFILE })).status, 200, "automatic for this profile");

await shoot(FAST);
assert.equal((await motorState()).setting, 25, "one shot moves nothing");
await shoot(FAST);
assert.equal((await motorState()).setting, 24.8, "two that agree turn the shaft one step finer");
assert.equal(t.context.grinderSetting, "24.80", "the tile follows");
assert.deepEqual([(await cell()).label, (await cell()).text], ["Grind set", "25 → 24.8"], "and the row says so");

await shoot(SLOW);
await shoot(SLOW);
assert.equal((await motorState()).setting, 25, "coarser again, past the number and back for the slack");
await shoot(SLOW);
await shoot(SLOW);
assert.equal((await motorState()).setting, 25, "never past the motor's own limit");
assert.match((await t.json("grind")).body.note.text, /highest number the grinder allows \(25\)/, "and says why");

board.world("!jam");
await shoot(FAST);
await shoot(FAST);
const jammed = (await t.json("grind")).body;
assert.match(jammed.paused, /problem|stopped/i, "a jam pauses it: " + jammed.paused);
assert.equal((await motorState()).state, "fault", "the motor switched itself off");
assert.equal((await cell()).label, "Grind paused", "shown on the dashboard");
const sent = board.commands.length;
await shoot(FAST);
await shoot(FAST);
assert.equal(board.commands.length, sent, "no second try against the jam");

board.world("!free");
await command("clear");
const { body: resumed } = await post({ resume: true });
assert.equal(resumed.paused, null, "resumed by a person");
// The jam left the shaft short of its number; the tile followed it there.
await pause(20);
const before = (await motorState()).setting;
await shoot(FAST);
await shoot(FAST);
const after = (await motorState()).setting;
assert.ok(after < before && before - after <= 0.3, "and works again: " + before + " to " + after);

const { body: undone } = await post({ undo: true });
assert.equal(undone.sending, true, "undo goes the same way");
await until("the undo", (now) => now.state === "idle" && Math.abs(now.setting - before) <= 0.05);

// A sized change is a longer trip for the motor: a shot 8 s short of the
// middle of the ideal range asks for the largest change, 1.5 numbers, at once.
t.plugin.onUnload();
const sized = await load({ GrindAgree: 1, GrindReach: 5 }, { grinder });
tiled = sized;
const start = (await motorState()).setting;
sized.setTile(Number(start));
const chosen = await sized.json("grind", { method: "POST", body: { mode: "auto", profile: PROFILE } });
assert.equal(chosen.status, 200, "automatic, with sized changes: " + JSON.stringify(chosen.body));
await shoot(FAST, sized);
const landed = await until("the sized change", (now) => now.state === "idle" && now.setting < start - 1);
assert.ok(Math.abs(landed.setting - (start - 1.5)) <= 0.1, "1.5 numbers finer in one go: " + start + " to " + landed.setting);
assert.equal(ownCells(await sized.skin()).at(-1).label, "Grind set", "and the row says so");
assert.equal(sized.context.grinderSetting, Number(landed.setting).toFixed(2), "the tile follows");

clearInterval(follow);
sized.plugin.onUnload();
board.stop();
console.log("shot-check with the grind motor: OK");
