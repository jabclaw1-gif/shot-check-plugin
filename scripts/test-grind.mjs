// Offline tests for changing the grind: when a shot's advice is offered, when
// it is sent by itself, and everything that must hold it back.
//
//   node scripts/test-grind.mjs

import assert from "node:assert/strict";
import { load, makeGrinder, makeShot, ownCells, pause, stripOf } from "./fake-decaid.mjs";

const PROFILE = "House espresso";
const FAST = { seconds: 20.3 }; // passes, quicker than ideal: grind finer
const SLOW = { seconds: 36.3 }; // passes, slower than ideal: grind coarser
const IDEAL = { seconds: 28 };

// A plugin with a grinder at 18 and the given mode for the profile in use.
// Changes go one step at a time here; the sized ones have their own part below.
async function ready(mode, { settings, grinder = {}, ...options } = {}) {
  const t = await load({ GrindSizing: false, ...settings }, { grinder: makeGrinder(grinder), ...options });
  t.setTile(t.grinder.setting);
  t.post = (body) => t.json("grind", { method: "POST", body });
  t.grind = async (query = {}) => (await t.json("grind", { query })).body;
  t.cell = async () => ownCells(await t.skin()).at(-1);
  // A shot, and the time its change needs to arrive.
  t.shoot = async (options) => {
    const shot = await t.pull(options);
    await pause(30);
    return shot;
  };
  if (mode) {
    const answer = await t.post({ mode, profile: PROFILE });
    assert.equal(answer.status, 200, "mode " + mode + " accepted: " + JSON.stringify(answer.body));
  }
  return t;
}

const commands = (t) => t.grinder.commands;

// --- Off, and choosing a mode ------------------------------------------------

{
  const t = await ready(null);
  await t.shoot(FAST);
  await t.shoot(FAST);
  assert.equal(t.requests.some((line) => line.includes("/grinder/")), false, "off: the grinder is never asked");
  assert.deepEqual(
    [(await t.cell()).label, (await t.cell()).text, (await t.cell()).action.type],
    ["Grind", "Finer", "open"],
    "off: advice only, as before",
  );
  assert.equal((await t.grind()).mode, "off", "a profile starts with advice only");
}

{
  const t = await ready("auto");
  const now = await t.grind();
  assert.equal(now.mode, "auto", "the mode is kept for the profile");
  assert.deepEqual(now.grinder, { setting: 18, min: 15, max: 23 }, "what the grinder reports");
  assert.equal((await t.grind({ profile: "Filter" })).mode, "off", "other profiles stay off");
  assert.equal(t.kept.get("grind").grinderId, "motor-1", "bound to the grinder that was connected");

  for (const body of [{ mode: "always", profile: PROFILE }, { mode: "auto" }, {}, null, { apply: "x" }]) {
    assert.equal((await t.post(body)).status, 400, "refused: " + JSON.stringify(body));
  }
  assert.equal((await t.json("grind", { method: "DELETE" })).status, 405, "GET and POST only");

  await t.post({ mode: "off", profile: PROFILE });
  assert.equal((await t.grind()).mode, "off", "switched off again");
}

// Nothing to bind to.
{
  const t = await ready(null);
  t.grinder = null;
  const answer = await t.post({ mode: "ask", profile: PROFILE });
  assert.equal(answer.status, 409, "needs a grinder");
  assert.match(answer.body.error, /no grinder is connected/i, "and says so");
  t.grinder = makeGrinder({ min: null });
  assert.match((await t.post({ mode: "ask", profile: PROFILE })).body.error, /range/i, "a grinder that is not set up");
  assert.equal((await t.grind()).mode, "off", "the mode did not change");
}

// --- Tap to apply --------------------------------------------------------------

{
  const t = await ready("ask");
  const shot = await t.shoot(FAST);
  const cell = await t.cell();
  assert.deepEqual([cell.label, cell.text], ["Tap to set", "18 → 17.8"], "the new number is offered");
  assert.deepEqual(cell.action, { type: "call", endpoint: "grind", field: "apply", value: 17.8 }, "a tap sends it");
  assert.ok(cell.label.length <= 12 && cell.text.length <= 16, "fits a strip cell");
  assert.ok(stripOf(await t.skin()).cells.length <= 9, "at most 9 cells");
  assert.deepEqual(commands(t), [], "nothing is sent before the tap");

  assert.equal((await t.post({ apply: 17.6 })).status, 409, "only the number on offer can be applied");
  const [first, second] = await Promise.all([t.post({ apply: 17.8 }), t.post({ apply: 17.8 })]);
  assert.deepEqual([first.status, second.status], [200, 409], "a double tap sends once");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Grind", "Setting 17.8"], "while it moves");
  await pause(30);
  assert.deepEqual(commands(t), ["17.8"], "sent as text, once");
  assert.equal(t.grinder.setting, 17.8, "the grinder moved");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Grind set", "18 → 17.8"], "done");
  const saved = t.puts.at(-1);
  assert.equal(saved.id, shot.id, "saved with the shot that asked for it");
  assert.deepEqual(saved.body.annotations.extras.shotCheck.grind, { from: 18, to: 17.8, by: "tap" }, "what changed");
  assert.equal(saved.body.annotations.extras.shotCheck.result, "pass", "next to the verdict");
  assert.equal((await t.post({ apply: 17.8 })).status, 409, "an offer is used up");
}

{
  const t = await ready("ask");
  await t.shoot(SLOW);
  assert.equal((await t.cell()).text, "18 → 18.2", "slower than ideal goes coarser");
  await t.shoot(IDEAL);
  assert.equal((await t.cell()).text, "No change", "an ideal shot offers nothing");
  await t.shoot({ ...FAST, stopReason: "machineEnded" });
  assert.equal((await t.cell()).text, "18 → 17.8", "a person decides, so any stop may be offered");
}

// A dial that runs the other way, a bigger step, and a grinder with whole numbers.
{
  const t = await ready("ask", { settings: { HigherIsCoarser: false, GrindStep: 0.5 } });
  await t.shoot(FAST);
  assert.equal((await t.cell()).text, "18 → 18.5", "finer is a higher number");
  const whole = await ready("ask", { grinder: { setting: 40, min: 1, max: 80, step: 1 } });
  await whole.shoot(FAST);
  assert.equal((await whole.cell()).text, "40 → 39", "never less than the grinder's own step");
  const between = await ready("ask", { grinder: { setting: 17.79 } });
  await between.shoot(FAST);
  assert.equal((await between.cell()).text, "17.79 → 17.6", "lands on the grinder's own steps");
}

// An offer goes stale.
{
  const t = await ready("ask");
  await t.shoot(FAST);
  t.machine("espresso", "pouring");
  assert.equal((await t.post({ apply: 17.8 })).status, 409, "not while a shot is being pulled");
  t.machine("idle");

  for (const [what, change] of [
    ["the profile", { title: "Filter" }], ["the beans", { coffeeName: "Kenya" }], ["the grind", { grinderSetting: "19.00" }],
  ]) {
    const u = await ready("ask");
    await u.shoot(FAST);
    u.changeWorkflow(change);
    assert.notEqual((await u.cell()).label, "Tap to set", "withdrawn when " + what + " changed");
    assert.equal((await u.post({ apply: 17.8 })).status, 409, "and cannot be applied");
  }
  const turned = await ready("ask");
  await turned.shoot(FAST);
  turned.grinder.setting = 19; // by hand, with Follow Grinder off
  const refused = await turned.post({ apply: 17.8 });
  assert.equal(refused.status, 409, "the grinder moved since the offer");
  assert.match(refused.body.error, /changed/i, "and says so");
  assert.deepEqual(commands(turned), [], "nothing sent");
}

// --- Automatic -------------------------------------------------------------------

{
  const t = await ready("auto");
  await t.shoot(FAST);
  assert.deepEqual(commands(t), [], "one shot is not enough");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Grind", "Finer 1 of 2"], "and the row says so");
  const second = await t.shoot(FAST);
  assert.deepEqual(commands(t), ["17.8"], "the second shot that agrees sends it");
  assert.equal((await t.cell()).text, "18 → 17.8", "shown as done");
  assert.deepEqual(t.puts.at(-1).body.annotations.extras.shotCheck.grind, { from: 18, to: 17.8, by: "auto" }, "saved");
  assert.equal(t.puts.at(-1).id, second.id, "with the shot that decided");

  await t.shoot(FAST);
  assert.equal(commands(t).length, 1, "counting starts again at the new number");
  assert.equal((await t.cell()).text, "Finer 1 of 2", "one of two again");
}

// A real machine goes on reporting "espresso" for some seconds while it ends a
// shot, and Decaid has stored the shot by then. That is not a shot being pulled.
{
  const storedWhileEnding = async (t) => {
    t.machine("idle");
    t.machine("espresso", "preparingForShot");
    t.machine("espresso", "pouring");
    const shot = makeShot({ ...FAST, context: { ...t.context } });
    t.shots.set(shot.id, shot);
    t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
    await pause(40);
  };

  const t = await ready("auto", { settings: { GrindAgree: 1 } });
  await storedWhileEnding(t);
  assert.deepEqual(commands(t), ["17.8"], "sent while the machine still ends the shot");
  assert.equal((await t.grind()).note.kind, "done", "and shown as done");
  t.machine("espresso", "pouringDone");
  t.machine("idle");
  assert.equal((await t.cell()).text, "18 → 17.8", "the machine going idle afterwards changes nothing");

  const asked = await ready("ask");
  await storedWhileEnding(asked);
  asked.machine("espresso", "pouringDone");
  assert.equal((await asked.cell()).label, "Tap to set", "the offer is there before the machine is idle");
  assert.equal((await asked.post({ apply: 17.8 })).status, 200, "and a tap sets it then too");
  await pause(30);
  assert.deepEqual(commands(asked), ["17.8"], "sent");

  // The next espresso is a shot being pulled again.
  const next = await ready("ask");
  await storedWhileEnding(next);
  next.machine("espresso", "pouringDone");
  next.machine("idle");
  next.machine("espresso", "preparingForShot");
  assert.equal((await next.post({ apply: 17.8 })).status, 409, "not during the next shot");
}

// What does not count, and what starts the count again.
{
  const t = await ready("auto");
  for (const stopReason of ["machineEnded", "appStop", "apiStop", null]) {
    await t.shoot({ ...FAST, stopReason });
    await t.shoot({ ...FAST, stopReason });
  }
  assert.deepEqual(commands(t), [], "shots not stopped by weight or volume never move the grinder");
  assert.match((await t.grind()).note.text, /weight or volume/, "and the page says why");
  await t.shoot({ ...FAST, stopReason: "targetVolume" });
  await t.shoot(FAST);
  assert.deepEqual(commands(t), ["17.8"], "weight and volume both count");

  const all = await ready("auto", { settings: { CountAllStops: true } });
  await all.shoot({ ...FAST, stopReason: "machineEnded" });
  await all.shoot({ ...FAST, stopReason: "machineEnded" });
  assert.deepEqual(commands(all), ["17.8"], "unless the setting says otherwise");

  for (const between of [IDEAL, SLOW]) {
    const u = await ready("auto");
    await u.shoot(FAST);
    await u.shoot(between);
    await u.shoot(FAST);
    assert.deepEqual(commands(u), [], "a different answer in between starts again: " + between.seconds + " s");
  }
  const beans = await ready("auto");
  await beans.shoot(FAST);
  beans.changeWorkflow({ coffeeName: "Kenya" });
  await beans.shoot(FAST);
  assert.deepEqual(commands(beans), [], "shots of different beans do not add up");

  const eager = await ready("auto", { settings: { GrindAgree: 1 } });
  await eager.shoot(FAST);
  assert.deepEqual(commands(eager), ["17.8"], "one shot is enough if set so");
}

// Time and flow disagree: no advice, so nothing to send.
{
  const t = await ready("auto", { settings: { GrindAgree: 1 } });
  const part = { min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5 };
  await t.json("rules", { method: "POST", body: { profile: PROFILE, rule: {
    time: { on: true, min: 18, max: 40, idealMin: 25, idealMax: 32 }, flow: { on: true, ...part },
  } } });
  await t.shoot({ ...FAST, flow: () => 1.2 });
  assert.equal((await t.state()).last.advice, "check", "they disagree");
  assert.deepEqual(commands(t), [], "nothing sent");
}

// The reach: how far it may go from the number a person last set.
{
  const t = await ready("auto", { settings: { GrindAgree: 1, GrindReach: 0.4 } });
  await t.shoot(FAST);
  await t.shoot(FAST);
  assert.deepEqual(commands(t), ["17.8", "17.6"], "up to the reach by itself");
  await t.shoot(FAST);
  assert.equal(commands(t).length, 2, "not past it");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Tap to set", "17.6 → 17.4"], "it asks instead");
  assert.match((await t.grind()).note.text, /0\.4 from 18/, "and says why");
  await t.post({ apply: 17.4 });
  await pause(30);
  await t.shoot(FAST);
  assert.deepEqual(commands(t).slice(2), ["17.4", "17.2"], "the tap makes 17.4 the number a person chose");

  t.grinder.setting = 20;
  t.setTile(20);
  await t.shoot(SLOW);
  await t.shoot(SLOW);
  await t.shoot(SLOW);
  assert.deepEqual(commands(t).slice(4), ["20.2", "20.4"], "a number set by hand starts the reach again");
}

// The reach survives a restart.
{
  const t = await ready("auto", { settings: { GrindAgree: 1, GrindReach: 0.2 } });
  await t.shoot(FAST);
  const again = await ready(null, { settings: { GrindAgree: 1, GrindReach: 0.2 }, kept: t.kept, grinder: { setting: 17.8 } });
  await again.shoot(FAST);
  assert.deepEqual(commands(again), [], "still measured from 18");
  assert.equal((await again.cell()).label, "Tap to set", "so it asks");
}

// --- What holds a change back ------------------------------------------------------

const eager = { GrindAgree: 1 };

for (const [what, options, change, words] of [
  ["past the lowest number", { grinder: { setting: 15.1 } }, null, /lowest number the grinder allows \(15\)/],
  ["past the highest number", { grinder: { setting: 23 }, shot: SLOW }, null, /highest number the grinder allows \(23\)/],
  ["no grinder", {}, (t) => { t.grinder = null; }, /no grinder is connected/i],
  ["another grinder", {}, (t) => { t.grinder.id = "xbloom"; }, /different grinder/i],
  ["a grinder with a problem", {}, (t) => { t.grinder.state = "error"; }, /problem/i],
  ["a grinder that is moving", {}, (t) => { t.grinder.state = "unknown"; }, /moving|does not know/i],
  ["a tile that says another number", {}, (t) => { t.setTile(19); }, /Follow Grinder/],
  ["a shot without a grind number", { shot: { ...FAST, context: {} } }, null, /no grind number/i],
]) {
  const { shot = FAST, ...setup } = options;
  const t = await ready("auto", { settings: eager, ...setup });
  const { grinder } = t;
  if (change) change(t);
  await t.shoot(shot);
  assert.deepEqual(grinder.commands, [], what + ": nothing sent");
  assert.match((await t.grind()).note.text, words, what + ": says why");
  assert.equal((await t.cell()).label, "Grind", what + ": the advice still shows");
  assert.equal((await t.grind()).paused, null, what + ": not a fault, so not paused");
}

// The recipe changed between the shot and its verdict.
{
  const t = await ready("auto", { settings: eager });
  await t.shoot({ ...FAST, context: { grinderSetting: "18.00", coffeeName: "Kenya" } });
  assert.deepEqual(commands(t), [], "beans changed: nothing sent");
  assert.match((await t.grind()).note.text, /changed after this shot/i, "says why");
}

// The other grinder can be taken over, from scratch.
{
  const t = await ready("auto", { settings: eager });
  await t.shoot(FAST);
  t.grinder = makeGrinder({ id: "motor-2", setting: 20 });
  t.setTile(20);
  assert.equal((await t.grind()).otherGrinder, true, "the page can offer it");
  assert.equal((await t.post({ useGrinder: true })).status, 200, "taken over");
  assert.equal((await t.grind()).otherGrinder, false, "now its own");
  assert.deepEqual(t.kept.get("grind").trails, {}, "numbers of the old grinder are forgotten");
  await t.shoot(FAST);
  assert.deepEqual(commands(t), ["19.8"], "and used");
}

// --- Problems pause it ---------------------------------------------------------------

for (const [what, trouble, words] of [
  ["refused", { refuse: "The motor has no power." }, /no power/i],
  ["a jam", { jam: true }, /problem/i],
  ["never arrives", { stuck: true }, /did not arrive/i],
]) {
  const t = await ready("auto", { settings: eager, grinder: trouble });
  await t.shoot(FAST);
  await pause(what === "never arrives" ? 700 : 0);
  const stopped = await t.grind();
  assert.match(stopped.paused, words, what + ": paused with the reason");
  assert.equal(stopped.sending, false, what + ": not left waiting");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).color], ["Grind paused", "red"], what + ": shown");
  const sent = commands(t).length;
  Object.assign(t.grinder, { refuse: null, jam: false, stuck: false, state: "idle" });
  await t.shoot(FAST);
  await t.shoot(FAST);
  assert.equal(commands(t).length, sent, what + ": no further tries");
  const again = await ready(null, { settings: eager, kept: t.kept });
  assert.match((await again.grind()).paused, words, what + ": still paused after a restart");

  assert.equal((await t.post({ resume: true })).status, 200, "resumed by a person");
  assert.equal((await t.grind()).paused, null, "no longer paused");
  await t.shoot(FAST);
  assert.equal(commands(t).length, sent + 1, what + ": works again");
}

// --- Undo ------------------------------------------------------------------------------

{
  const t = await ready("auto", { settings: eager });
  assert.equal((await t.grind()).undo, null, "nothing to undo yet");
  assert.equal((await t.post({ undo: true })).status, 409, "so it is refused");
  await t.shoot(FAST);
  assert.deepEqual((await t.grind()).undo, { from: 17.8, to: 18 }, "offered after a change");
  assert.equal((await t.post({ undo: true })).status, 200, "undone");
  await pause(30);
  assert.deepEqual(commands(t), ["17.8", "18"], "back to the old number");
  assert.equal((await t.grind()).undo, null, "an undo is not undone");
  assert.deepEqual(t.puts.at(-1).body.annotations.extras.shotCheck.grind, {
    from: 18, to: 17.8, by: "auto", undone: true,
  }, "the shot keeps what was done, and that it was undone");

  await t.shoot(FAST);
  t.grinder.setting = 19;
  t.setTile(19);
  assert.equal((await t.grind()).undo, null, "gone once someone set another number");
  assert.equal((await t.post({ undo: true })).status, 409, "and refused");
}

// --- The tile, storage, and unloading -----------------------------------------------------

{
  const t = await ready("auto", { settings: eager, follow: false });
  await t.shoot(FAST);
  assert.match((await t.grind()).hint, /Follow Grinder/, "the page notices that the tile did not follow");
  await t.shoot(FAST);
  assert.equal(commands(t).length, 1, "and nothing more is sent on a wrong number");
}

{
  const t = await ready("auto", { settings: eager });
  t.storageBroken = true;
  await t.shoot(FAST);
  await pause(60);
  assert.deepEqual(commands(t), [], "a change that cannot be remembered is not made");

  const none = await load(eager, { storage: false, grinder: makeGrinder() });
  const answer = await none.json("grind", { method: "POST", body: { mode: "auto", profile: PROFILE } });
  assert.equal(answer.status, 503, "no storage: no modes");
}

{
  const t = await ready(null, { settings: eager, stored: { grind: {
    grinderId: 7, paused: {}, modes: { [PROFILE]: "always", Filter: "auto" }, trails: { [PROFILE]: "x" },
    streak: { key: 1 }, lastChange: { from: "a" },
  } } });
  assert.equal((await t.grind()).mode, "off", "a damaged mode means advice only");
  assert.equal((await t.grind({ profile: "Filter" })).mode, "auto", "the good entry is kept");
  await t.shoot({ ...FAST, profile: PROFILE });
  assert.deepEqual(commands(t), [], "nothing sent");
}

{
  const t = await ready("auto", { settings: eager, grinder: { stuck: true } });
  await t.pull(FAST);
  t.plugin.onUnload();
  const asked = t.requests.length;
  await pause(60);
  assert.ok(t.requests.length <= asked + 1, "an unloaded plugin stops asking");
  assert.equal(t.kept.get("grind").paused, null, "and does not record a fault");
}

// A new shot withdraws the last one's offer.
{
  const t = await ready("ask");
  await t.shoot(FAST);
  t.machine("espresso", "preparingForShot");
  assert.equal((await t.grind()).note, null, "withdrawn when the next shot starts");
}

// A shot pulled while the grinder still moves does not inherit the last change.
{
  const t = await ready("ask", { grinder: { travelMs: 40 } });
  await t.shoot(FAST);
  await t.post({ apply: 17.8 });
  t.machine("espresso", "pouring");
  await pause(80);
  assert.equal((await t.grind()).note.kind, "done", "it arrived during the shot");
  const shot = makeShot({ ...IDEAL, context: { ...t.context } });
  t.shots.set(shot.id, shot);
  t.machine("idle");
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(20);
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Grind", "No change"], "its own advice");
}

// A grinder that drops its range when it has a problem, as the grind motor does.
{
  const t = await ready("auto", { settings: eager });
  Object.assign(t.grinder, { state: "error", min: null });
  await t.shoot(FAST);
  assert.match((await t.grind()).note.text, /reports a problem/i, "the problem is named, not the range");
}

// --- Things that happen while a change is being prepared --------------------------------

for (const [what, when, act] of [
  ["switched to advice only", "GET /workflow", (t) => t.post({ mode: "off", profile: PROFILE })],
  ["switched to tap to apply", "GET /workflow", (t) => t.post({ mode: "ask", profile: PROFILE })],
  ["the beans changed", "GET /workflow", (t) => t.late({ coffeeName: "Kenya" })],
  ["the profile changed", "GET /workflow", (t) => t.late({ title: "Filter" })],
  // A machine is idle between two shots, however briefly.
  ["the next shot started", "write", (t) => { t.machine("idle"); return t.machine("espresso", "preparingForShot"); }],
  ["the beans changed during the last step", "write", (t) => t.changeWorkflow({ coffeeName: "Kenya" })],
  ["unloaded", "write", (t) => t.plugin.onUnload()],
]) {
  const t = await ready("auto", { settings: eager });
  let done = false;
  // Decaid answered with the old workflow just before the change.
  t.late = (change) => {
    const before = t.workflow;
    const old = before();
    t.changeWorkflow(change);
    t.workflow = () => old;
  };
  const once = (run) => { if (!done) { done = true; return run(); } };
  if (when === "write") {
    t.onWrite = (data) => { if (data.lastChange) once(() => act(t)); };
  } else {
    t.onRequest = (line) => (line === when ? once(() => act(t)) : undefined);
  }
  await t.shoot(FAST);
  assert.ok(done, what + ": it did happen in between");
  assert.deepEqual(commands(t), [], what + ": nothing is sent any more");
  if (what !== "unloaded") assert.equal((await t.grind()).sending, false, what + ": not left waiting");
  assert.equal(t.kept.get("grind").paused, null, what + ": not a fault");
}

// The next shot starts while the last one's record is still being read. That
// record ends the last pull, not the one that has just begun.
{
  const t = await ready("auto", { settings: eager });
  t.machine("idle");
  t.machine("espresso", "pouring");
  const shot = makeShot({ ...FAST, context: { ...t.context } });
  t.shots.set(shot.id, shot);
  let started = false;
  t.onRequest = (line) => {
    if (started || !line.includes("/shots/" + shot.id)) return undefined;
    started = true;
    t.machine("idle");
    return t.machine("espresso", "preparingForShot");
  };
  t.plugin.onEvent({ name: "shotStored", payload: { id: shot.id } });
  await pause(40);
  assert.ok(started, "the next shot did start in between");
  assert.deepEqual(commands(t), [], "nothing is sent during the next shot");
  assert.match((await t.grind()).note.text, /until the shot has finished/i, "and the page says why");
}

// The reach is kept when a change fails halfway or is refused.
for (const trouble of [{ refuse: "no" }, { jam: true }]) {
  const t = await ready("auto", { settings: { GrindAgree: 1, GrindReach: 0.4 } });
  await t.shoot(FAST);
  Object.assign(t.grinder, trouble);
  await t.shoot(FAST);
  assert.ok((await t.grind()).paused, "paused");
  Object.assign(t.grinder, { refuse: null, jam: false, state: "idle" });
  const sent = commands(t).length;
  await t.post({ resume: true });
  await t.shoot(FAST);
  await t.shoot(FAST);
  assert.deepEqual(commands(t).slice(sent), ["17.6"], "still measured from 18, so it stops at 17.6");
  assert.match((await t.grind()).note.text, /0\.4 from 18/, "and asks");
}

// Another profile carries on from the same number a person chose.
{
  const t = await ready("auto", { settings: { GrindAgree: 1, GrindReach: 0.4 } });
  await t.post({ mode: "auto", profile: "Filter" });
  await t.shoot(FAST);
  await t.shoot(FAST);
  t.changeWorkflow({ title: "Filter" });
  await t.shoot({ ...FAST, profile: "Filter" });
  assert.deepEqual(commands(t), ["17.8", "17.6"], "nobody chose 17.6, so it is no new start");
  assert.match((await t.grind()).note.text, /0\.4 from 18/, "it asks");
}

// In a row means in a row, also when another profile is not set up for changes.
{
  const t = await ready("auto");
  await t.shoot(FAST);
  t.changeWorkflow({ title: "Filter" });
  await t.shoot({ ...FAST, profile: "Filter" });
  t.changeWorkflow({ title: PROFILE });
  await t.shoot(FAST);
  assert.deepEqual(commands(t), [], "a shot of another profile starts the count again");
  await t.shoot({ seconds: 2 });
  await t.shoot(FAST);
  assert.deepEqual(commands(t), ["17.8"], "a short purge with the same recipe does not");
}

// Decaid or the grinder stops answering.
{
  const t = await ready("auto", { settings: eager });
  t.hung = ["PUT /grinder/setting"];
  await t.shoot(FAST);
  await pause(700);
  const now = await t.grind();
  assert.match(now.paused, /did not arrive/i, "a command without an answer pauses it");
  assert.equal(now.sending, false, "and is not waited for for ever");

  const u = await ready("ask");
  await u.shoot(FAST);
  u.hung = ["GET /grinder/state"];
  const answer = await u.post({ apply: 17.8 });
  assert.equal(answer.status, 409, "a tap gets an answer");
  assert.match(answer.body.error, /not answering/i, "that says why");
  u.hung = [];
  await u.shoot(FAST);
  assert.equal((await u.post({ apply: 17.8 })).status, 200, "and the next one works");
}

// What a refused request says.
{
  const t = await ready("auto", { settings: eager });
  await t.shoot(FAST);
  Object.assign(t.grinder, { travelMs: 40 });
  await t.post({ undo: true });
  assert.match((await t.post({ undo: true })).body.error, /moving|still being set/i, "undo while it moves");
  assert.match((await t.post({ useGrinder: true })).body.error, /still being set/i, "no other grinder while it moves");
  await pause(80);
  t.grinder.refuse = "no";
  await t.shoot(FAST);
  assert.match((await t.post({ undo: true })).body.error, /paused/i, "undo while paused");
  assert.equal((await t.post({ apply: 17.8 })).status, 409, "tap while paused");
}
{
  const t = await ready(null);
  t.grinder.id = undefined;
  assert.equal((await t.post({ mode: "auto", profile: PROFILE })).status, 409, "a grinder without an id cannot be bound");
}

// --- Sized changes ---------------------------------------------------------------------
//
// Unless it is switched off, how far a change goes comes from the stored shots.
// Here the ideal range is 30 to 34 s, so 32 s is wanted; the starting guess is
// 2.4 s of shot time per number on the dial, and no change is larger than 1.5.

const LIST = "GET /shots?limit=60&profileTitle=" + encodeURIComponent(PROFILE);
const WANTED = { on: true, min: 18, max: 40, idealMin: 30, idealMax: 34 };
const NO_FLOW = { on: false, min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5 };
const QUICK = { seconds: 29.2 }; // 2.8 s short of 32: 1.17 numbers at 2.4 s a number

async function sizing(mode, { settings, rule = { time: WANTED, flow: NO_FLOW }, ...options } = {}) {
  const t = await ready(mode, { settings: { GrindSizing: true, ...settings }, ...options });
  const saved = await t.json("rules", { method: "POST", body: { profile: PROFILE, rule } });
  assert.equal(saved.status, 200, "limits saved: " + JSON.stringify(saved.body));
  t.offer = async (shot) => {
    await t.shoot(shot);
    return (await t.cell()).text;
  };
  return t;
}

// One shot and nothing stored: the miss, at the starting guess.
{
  const t = await sizing("ask");
  assert.equal(await t.offer(QUICK), "18 → 16.8", "2.8 s short is 1.2 numbers finer");
  assert.ok(t.requests.includes(LIST), "the stored shots of the profile were read");
  assert.equal(await t.offer({ seconds: 32 }), "No change", "an ideal shot still offers nothing");
  // Those two are stored shots now, and they count: 19.33 for this shot, 18 and
  // 16.83 for the two before, weighed 1, 0.75 and 0.5625.
  assert.equal(await t.offer({ seconds: 35.2 }), "18 → 18.3", "a long shot after a short one at the same number: hardly any change");

  const long = await sizing("ask");
  assert.equal(await long.offer({ seconds: 35.2 }), "18 → 19.3", "3.2 s long is 1.3 numbers coarser");
  const far = await sizing("ask");
  assert.equal(await far.offer(FAST), "18 → 16.5", "a shot far off goes the largest change, no further");

  const other = await sizing("ask", { settings: { HigherIsCoarser: false } });
  assert.equal(await other.offer(QUICK), "18 → 19.2", "finer is a higher number on a dial that runs the other way");
  const small = await sizing("ask", { settings: { GrindMaxChange: 0.5 } });
  assert.equal(await small.offer(QUICK), "18 → 17.5", "the largest change is a setting");
  const sure = await sizing("ask", { settings: { GrindSecondsPerNumber: 5.6 } });
  assert.equal(await sure.offer(QUICK), "18 → 17.5", "and so is the starting guess");
  const whole = await sizing("ask", { grinder: { setting: 40, min: 1, max: 80, step: 1 } });
  assert.equal(await whole.offer(QUICK), "40 → 39", "on the grinder's own steps");
  const middle = await sizing("ask", {
    settings: { GrindMaxChange: 3 },
    rule: { time: { on: true, min: 25, max: 35, idealMin: null, idealMax: null }, flow: NO_FLOW },
  });
  assert.equal(await middle.offer({ seconds: 24.2 }), "18 → 15.6", "without an ideal range, the middle of the limits is wanted");
}

// The dial's own limits.
{
  const t = await sizing("ask", { grinder: { setting: 15.4 } });
  assert.equal(await t.offer(QUICK), "15.4 → 15", "as far as the dial goes");
  const low = await sizing("ask", { grinder: { setting: 15 } });
  await low.shoot(QUICK);
  assert.match((await low.grind()).note.text, /lowest number the grinder allows \(15\)/, "and no further");
}

// Shots at one number vary by a couple of seconds, so one shot does not decide
// alone: recent shots of the same beans say where the right number is, the
// newest counting most.
{
  const t = await sizing("ask");
  [32, 31, 33, 32, 32].forEach((seconds, index) => t.remember({ grind: 18, seconds, hoursAgo: 5 - index }));
  assert.equal(await t.offer(QUICK), "18 → 17.7", "five good shots at 18 hold one quick shot back");

  const stale = await sizing("ask");
  [32, 31, 33, 32, 32].forEach((seconds, index) => stale.remember({ grind: 18, seconds, hoursAgo: 100 - index }));
  assert.equal(await stale.offer(QUICK), "18 → 16.8", "shots from days ago say nothing about these beans today");

  const many = await sizing("ask");
  // Two days ago these beans wanted about 20; since then, 18.
  for (let index = 0; index < 20; index++) many.remember({ grind: 19, seconds: 34.5, hoursAgo: 60 - index });
  for (let index = 0; index < 8; index++) many.remember({ grind: 18, seconds: 32, hoursAgo: 9 - index });
  assert.equal(await many.offer(QUICK), "18 → 17.7", "only the last few count");
}

// What a stored shot must be to count.
for (const [what, shot, settings] of [
  ["another profile", { profile: "Filter" }],
  ["other beans", { context: { coffeeName: "Kenya" } }],
  ["not stopped by weight or volume", { stopReason: "machineEnded" }],
  ["never judged by Shot check", { judged: false }],
  ["a number that is not on the dial", { grind: 50 }],
  ["a grind that is not a number", { grind: "fine" }],
  ["a time far too long for the grind to explain", { seconds: 79.7 }],
  ["a time far too short", { seconds: 12 }],
  ["further off than one change reaches", { seconds: 37 }],
]) {
  const t = await sizing("ask", { settings });
  for (let index = 0; index < 5; index++) t.remember({ grind: 18, seconds: 32, hoursAgo: 5 - index, ...shot });
  assert.equal(await t.offer(QUICK), "18 → 16.8", "left out: " + what);
}
{
  const t = await sizing("ask", { settings: { CountAllStops: true } });
  for (let index = 0; index < 5; index++) t.remember({ grind: 18, seconds: 32, hoursAgo: 5 - index, stopReason: "machineEnded" });
  assert.equal(await t.offer({ ...QUICK, stopReason: "machineEnded" }), "18 → 17.6", "every stop counts if the setting says so");
}

// How much a number changes the shot time is learned from shots pulled close
// together at different numbers, whatever the beans; where the right number is,
// only from these beans.
{
  const t = await sizing("ask");
  [[18, 32], [17, 37], [18, 32], [17, 37], [18, 32]].forEach(([grind, seconds], index) =>
    t.remember({ grind, seconds, hoursAgo: 5 - index, context: { coffeeName: "Kenya" } }));
  assert.equal(await t.offer(QUICK), "18 → 17.2", "5 s a number in the history makes the same miss a smaller change");
  assert.deepEqual((await t.grind()).sizing, { most: 1.5, perNumber: 3.7, changes: 4 }, "and the page can say what was learned");

  const apart = await sizing("ask");
  [[18, 32], [17, 37], [18, 32], [17, 37]].forEach(([grind, seconds], index) =>
    apart.remember({ grind, seconds, hoursAgo: 75 - 15 * index, context: { coffeeName: "Kenya" } }));
  assert.equal(await apart.offer(QUICK), "18 → 16.8", "shots half a day apart do not show what a change did");
  assert.deepEqual((await apart.grind()).sizing, { most: 1.5, perNumber: 2.4, changes: 0 }, "so the guess stands");

  const wild = await sizing("ask");
  [[18, 32], [17, 20], [18, 32], [17, 20], [18, 32]].forEach(([grind, seconds], index) =>
    wild.remember({ grind, seconds, hoursAgo: 5 - index, context: { coffeeName: "Kenya" } }));
  await wild.shoot(QUICK);
  assert.equal((await wild.grind()).sizing.perNumber, 0.8, "what is learned stays within three times the guess");
}

// Advice that the shot time does not give has no size: one step, as before.
{
  const flow = { on: true, min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5 };
  const t = await sizing("ask", { rule: { time: WANTED, flow } });
  assert.equal(await t.offer({ seconds: 32, flow: () => 3 }), "18 → 17.8", "the ending flow alone asks for finer");
  assert.equal(t.requests.includes(LIST), false, "the stored shots are not read for it");
}

// Without the stored shots there is no size either.
{
  const broken = await sizing("ask");
  broken.failing = [LIST];
  assert.equal(await broken.offer(QUICK), "18 → 17.8", "Decaid cannot list the shots: one step");
  assert.ok(broken.logged.some((line) => /stored shots/.test(line)), "and the log says why");

  const silent = await sizing("ask");
  silent.hung = [LIST];
  await silent.shoot(QUICK);
  await pause(60);
  assert.equal((await silent.cell()).text, "18 → 17.8", "Decaid does not answer: one step, after a short wait");

  const unsaved = await sizing("ask", { settings: { SaveToShot: false } });
  assert.equal(await unsaved.offer(QUICK), "18 → 17.8", "results are not kept with the shots: one step");
  assert.equal(unsaved.requests.includes(LIST), false, "and nothing is read");
  assert.equal((await unsaved.grind()).sizing, null, "the page does not promise sized changes");

  const off = await ready("ask");
  assert.equal((await off.grind()).sizing, null, "nor when sizing is switched off");
}

// Automatic: a sized change goes as far as the reach allows by itself.
{
  const t = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 1 } });
  await t.shoot({ seconds: 26 });
  assert.deepEqual(commands(t), ["17"], "16.5 was wanted; the reach is 1 from 18");
  await t.shoot({ seconds: 26 });
  assert.deepEqual(commands(t), ["17"], "at the reach it does not go on by itself");
  assert.deepEqual([(await t.cell()).label, (await t.cell()).text], ["Tap to set", "17 → 15.5"], "it asks, with the size it wants");
  assert.match((await t.grind()).note.text, /more than 1 from 18/, "and says why");
  assert.equal((await t.post({ apply: 15.5 })).status, 200, "a tap sends it");
  await pause(30);
  assert.deepEqual(commands(t), ["17", "15.5"], "all the way");

  const two = await sizing("auto", { settings: { GrindReach: 2 } });
  await two.shoot(QUICK);
  assert.deepEqual(commands(two), [], "shots in a row must still agree first");
  await two.shoot(QUICK);
  assert.deepEqual(commands(two), ["16.8"], "then both of them say how far");
}

// A grinder that really makes 3 s a number, shots that vary, and the right
// number at 17: the changes find it and stay near it.
{
  const t = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 20 }, grinder: { setting: 20 } });
  const noise = [0.8, -1.4, 1.9, -0.6, -2.3, 1.1, 0.3, 2.4, -1.7, 0.5, -0.9, 1.5];
  const numbers = [];
  for (const extra of noise) {
    numbers.push(t.grinder.setting);
    await t.shoot({ seconds: Math.round((32 - 3 * (t.grinder.setting - 17) + extra) * 10) / 10 });
  }
  const off = numbers.map((number) => Math.abs(number - 17));
  assert.ok(off[3] <= 0.5, "within half a number by the fourth shot: " + numbers.join(", "));
  assert.ok(Math.max(...off.slice(3)) <= 0.6, "and it stays there: " + numbers.join(", "));
}

// A shot that was not stopped at its weight or volume may still be offered for
// a tap, but its time says too little to size by.
{
  const t = await sizing("ask");
  assert.equal(await t.offer({ ...QUICK, stopReason: "machineEnded" }), "18 → 17.8", "one step for a shot stopped another way");
  assert.equal(t.requests.includes(LIST), false, "and the stored shots are not read for it");
}

// The largest change is measured from where the grinder is, also between two
// of its steps, and the arithmetic of tenths does not shorten it.
{
  const between = await sizing("ask", { grinder: { setting: 17.84 } });
  assert.equal(await between.offer(FAST), "17.84 → 16.4", "1.44, not the 1.54 that 16.3 would be");
  const tenths = await sizing("ask", { settings: { GrindMaxChange: 0.3 } });
  assert.equal(await tenths.offer(QUICK), "18 → 17.7", "0.3 is three steps of 0.1");
  const top = await sizing("ask", { grinder: { setting: 22.6 } });
  assert.equal(await top.offer({ seconds: 35.2 }), "22.6 → 23", "as far as the top of the dial");
}

// Stored shots in any order, and one dated after the shot just pulled.
{
  const t = await sizing("ask");
  [[3, 33], [5, 32], [1, 32], [4, 31], [2, 32]].forEach(([hoursAgo, seconds]) => t.remember({ grind: 18, seconds, hoursAgo }));
  assert.equal(await t.offer(QUICK), "18 → 17.7", "they are put in order of time first");
  const later = await sizing("ask");
  for (let index = 0; index < 5; index++) later.remember({ grind: 18, seconds: 32, hoursAgo: -1 - index });
  assert.equal(await later.offer(QUICK), "18 → 16.8", "a shot from after this one says nothing about it");
}

// An older shot that is left out does not make the ones before it count less.
{
  const t = await sizing("ask");
  t.remember({ grind: 18, seconds: 33.9, hoursAgo: 2 });
  t.remember({ grind: 18, seconds: 37, hoursAgo: 1 });
  assert.equal(await t.offer(QUICK), "18 → 17.7", "16.83 for this shot and 18.79, weighed 1 and 0.75");
}

// Decaid lists other profiles too if it does not know the filter.
{
  const t = await sizing("ask");
  t.ignoresTitle = true;
  for (let index = 0; index < 5; index++) t.remember({ grind: 18, seconds: 32, hoursAgo: 5 - index, profile: "Filter" });
  assert.equal(await t.offer(QUICK), "18 → 16.8", "another profile's shots are left out here as well");
}

// What a number is worth, on a dial that runs the other way, at its upper
// bound, and with a shot the grind does not explain.
{
  const other = await sizing("ask", { settings: { HigherIsCoarser: false } });
  [[18, 32], [19, 37], [18, 32], [19, 37], [18, 32]].forEach(([grind, seconds], index) =>
    other.remember({ grind, seconds, hoursAgo: 5 - index, context: { coffeeName: "Kenya" } }));
  await other.shoot(QUICK);
  assert.equal((await other.grind()).sizing.perNumber, 3.7, "a higher number is finer there, and slower");

  const steep = await sizing("ask");
  [[18, 32], [17, 52], [18, 32], [17, 52], [18, 32]].forEach(([grind, seconds], index) =>
    steep.remember({ grind, seconds, hoursAgo: 5 - index, context: { coffeeName: "Kenya" } }));
  await steep.shoot(QUICK);
  assert.equal((await steep.grind()).sizing.perNumber, 7.2, "never more than three times the guess");

  const choked = await sizing("ask", { rule: { time: { ...WANTED, max: 90 }, flow: NO_FLOW } });
  choked.remember({ grind: 19, seconds: 32, hoursAgo: 1 });
  await choked.shoot({ seconds: 70 });
  assert.deepEqual((await choked.grind()).sizing, { most: 1.5, perNumber: 2.4, changes: 0 }, "a shot of 70 s teaches nothing about the dial");
}

// Automatic and the reach, in tenths, upwards, and when there is no size.
{
  const tenths = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 0.3 } });
  await tenths.shoot(QUICK);
  assert.deepEqual(commands(tenths), ["17.7"], "a reach of 0.3 is three steps, sent as a plain number");

  const up = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 1, HigherIsCoarser: false } });
  await up.shoot(QUICK);
  assert.deepEqual(commands(up), ["19"], "finer is upwards on that dial; 19.2 was wanted");

  const plain = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 0.1 } });
  plain.failing = [LIST];
  await plain.shoot(QUICK);
  assert.deepEqual(commands(plain), [], "one step that passes the reach is not sent in part");
  assert.deepEqual([(await plain.cell()).label, (await plain.cell()).text], ["Tap to set", "18 → 17.8"], "it is offered whole");

  // The reach was 2 when 19.5 was reached by itself, and is 0.3 after a restart.
  const far = await sizing("auto", { settings: { GrindAgree: 1, GrindReach: 2 } });
  await far.shoot({ seconds: 36 });
  assert.deepEqual(commands(far), ["19.5"], "coarser by itself, within 2 of 18");
  const back = await sizing(null, {
    settings: { GrindAgree: 1, GrindReach: 0.3 }, kept: far.kept, grinder: { setting: 19.5 },
  });
  await back.shoot({ seconds: 29.6 });
  assert.deepEqual(commands(back), [], "a change that ends outside the reach is not sent, also towards the number a person chose");
  assert.equal((await back.cell()).label, "Tap to set", "it asks");
}

// The page explains it.
{
  const t = await sizing("auto");
  assert.match((await t.call("ui")).body, /sized from your stored shots/, "in the Grinder box");
}

console.log("shot-check grind tests: OK");
