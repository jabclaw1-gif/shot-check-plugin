// Shot check: a Decaid plugin that judges every espresso against limits set
// per profile, by shot time and by the flow at the end of the shot, and says
// whether the grind should change. For the profiles where someone switched it
// on, it also sets a connected grinder to match, by an amount worked out from
// the shots Decaid has stored.
//
// It reads the shot Decaid has stored, decides, and offers the result to the
// Streamline skin through that skin's plugin-surfaces protocol (the `skin`
// endpoint) and to its own page (the `ui` endpoint). The grinder is set through
// Decaid, whichever plugin drives it. It never touches the machine and never
// changes a profile.

function createPlugin(host) {
  const ID = "shot-check.reaplugin";
  const VERSION = "0.3.0";
  const API = "http://localhost:8080/api/v1";
  const RULES_KEY = "rules";
  const LAST_KEY = "last";
  const GRIND_KEY = "grind";

  // A shot Decaid stores counts as "just pulled" only if this plugin saw the
  // machine in espresso this recently. Imports and restored backups also
  // arrive as stored shots, and those must not be judged or shown.
  const LIVE_SHOT_MS = 180000;
  // If Decaid has not announced the shot this long after the machine left
  // espresso, the newest stored shot is looked at once.
  const FALLBACK_MS = 15000;

  function log(message) {
    if (host && typeof host.log === "function") host.log("[shot-check] " + message);
  }

  // --- Settings (per plugin, from the manifest) ------------------------------

  const settings = {
    infoRow: true,
    headerButton: false,
    flowSource: "machine", // or "scale"
    endWindow: 3,
    minShot: 5,
    saveToShot: true,
    grindStep: 0.2,
    grindSizing: true,
    grindSecondsPerNumber: 2.4,
    grindMaxChange: 1.5,
    grindAgree: 2,
    grindReach: 1,
    countAllStops: false,
    higherIsCoarser: true
  };

  function clampNumber(value, fallback, min, max) {
    const number = Number(value);
    if (value === null || value === undefined || value === "" || !isFinite(number)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, number));
  }

  function readSettings(raw) {
    const given = raw && typeof raw === "object" ? raw : {};
    if (typeof given.ShowInInfoRow === "boolean") settings.infoRow = given.ShowInInfoRow;
    if (typeof given.HeaderButton === "boolean") settings.headerButton = given.HeaderButton;
    if (typeof given.SaveToShot === "boolean") settings.saveToShot = given.SaveToShot;
    settings.flowSource =
      typeof given.FlowSource === "string" && /^scale/i.test(given.FlowSource)
        ? "scale"
        : "machine";
    settings.endWindow = clampNumber(given.EndWindowSeconds, 3, 0.5, 10);
    settings.minShot = clampNumber(given.MinShotSeconds, 5, 0, 30);
    settings.grindStep = clampNumber(given.GrindStep, 0.2, 0.05, 10);
    settings.grindSizing = given.GrindSizing !== false;
    settings.grindSecondsPerNumber = clampNumber(given.GrindSecondsPerNumber, 2.4, 0.1, 60);
    settings.grindMaxChange = clampNumber(given.GrindMaxChange, 1.5, 0.05, 20);
    settings.grindAgree = Math.round(clampNumber(given.GrindAgree, 2, 1, 5));
    settings.grindReach = clampNumber(given.GrindReach, 1, 0, 20);
    settings.countAllStops = given.CountAllStops === true;
    settings.higherIsCoarser = given.HigherIsCoarser !== false;
  }

  function flowUnit() {
    return settings.flowSource === "scale" ? "g/s" : "ml/s";
  }

  // --- Limits ----------------------------------------------------------------

  // A rule is what one profile is judged by: for the shot time and for the
  // ending flow, whether it is checked, the range that passes, and optionally
  // an ideal range inside it. Outside the ideal range the shot still passes,
  // with grind advice.
  const KINDS = {
    time: { name: "Shot time", lowest: 1, highest: 300 },
    flow: { name: "Ending flow", lowest: 0.1, highest: 20 }
  };

  const BUILT_IN_RULE = {
    time: { on: true, min: 18, max: 40, idealMin: 25, idealMax: 32 },
    flow: { on: false, min: 1, max: 3.5, idealMin: 1.5, idealMax: 2.5 }
  };

  let rules = { default: copyRule(BUILT_IN_RULE), profiles: {} };
  let rulesLoaded = false;

  function copyRule(rule) {
    return {
      time: Object.assign({}, rule.time),
      flow: Object.assign({}, rule.flow)
    };
  }

  function round1(number) {
    return Math.round(number * 10) / 10;
  }

  function optionalNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    return Number(value);
  }

  // Validates one half of a rule. Throws an Error whose message can be shown
  // to the person typing the numbers.
  function cleanPart(kind, input) {
    const limits = KINDS[kind];
    const given = input && typeof input === "object" ? input : {};
    const min = optionalNumber(given.min);
    const max = optionalNumber(given.max);
    const idealMin = optionalNumber(given.idealMin);
    const idealMax = optionalNumber(given.idealMax);
    if (min === null || max === null || !isFinite(min) || !isFinite(max)) {
      throw new Error(limits.name + ": enter both limits.");
    }
    if (min < limits.lowest || max > limits.highest || min >= max) {
      throw new Error(
        limits.name + ": the limits must be between " + limits.lowest + " and " +
        limits.highest + ", lowest first."
      );
    }
    if ((idealMin === null) !== (idealMax === null)) {
      throw new Error(limits.name + ": enter both ideal values, or leave both empty.");
    }
    if (idealMin !== null) {
      if (!isFinite(idealMin) || !isFinite(idealMax) ||
          idealMin < min || idealMax > max || idealMin >= idealMax) {
        throw new Error(
          limits.name + ": the ideal range must sit inside the limits, lowest first."
        );
      }
    }
    return {
      on: given.on === true,
      min: round1(min),
      max: round1(max),
      idealMin: idealMin === null ? null : round1(idealMin),
      idealMax: idealMax === null ? null : round1(idealMax)
    };
  }

  function cleanRule(input) {
    const given = input && typeof input === "object" ? input : {};
    return { time: cleanPart("time", given.time), flow: cleanPart("flow", given.flow) };
  }

  function cleanTitle(value) {
    return typeof value === "string" ? value.trim().slice(0, 200) : "";
  }

  // What was stored is validated again on the way in; a damaged entry is
  // dropped and the rest is kept.
  function adoptStoredRules(stored) {
    const next = { default: copyRule(BUILT_IN_RULE), profiles: {} };
    if (stored && typeof stored === "object") {
      try {
        if (stored.default) next.default = cleanRule(stored.default);
      } catch (error) {
        log("stored default limits ignored: " + error.message);
      }
      const profiles = stored.profiles && typeof stored.profiles === "object"
        ? stored.profiles : {};
      for (const title of Object.keys(profiles)) {
        try {
          const name = cleanTitle(title);
          if (name) next.profiles[name] = cleanRule(profiles[title]);
        } catch (error) {
          log("stored limits for \"" + title + "\" ignored: " + error.message);
        }
      }
    }
    rules = next;
  }

  function ruleFor(title) {
    const name = cleanTitle(title);
    const own = name && Object.prototype.hasOwnProperty.call(rules.profiles, name);
    return { own: !!own, rule: own ? rules.profiles[name] : rules.default };
  }

  // --- Storage ---------------------------------------------------------------

  // host.storage answers through events: a read comes back as `storageRead`
  // with its key, a write as `storageWrite` in the order the writes were sent.
  const pendingReads = new Map();
  const pendingWrites = [];

  function storageRead(key) {
    if (!host || typeof host.storage !== "function") return Promise.resolve(undefined);
    return new Promise(function (resolve) {
      const entry = { resolve: resolve, timer: null };
      entry.timer = setTimeout(function () {
        const waiting = pendingReads.get(key) || [];
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        // `undefined` means "no answer", which is not the same as "nothing stored".
        resolve(undefined);
      }, 2000);
      if (!pendingReads.has(key)) pendingReads.set(key, []);
      pendingReads.get(key).push(entry);
      host.storage({ type: "read", key: key, namespace: ID });
    });
  }

  function storageWrite(key, data) {
    if (!host || typeof host.storage !== "function") {
      return Promise.reject(new Error("Storage is not available."));
    }
    return new Promise(function (resolve, reject) {
      const entry = { resolve: resolve, reject: reject, timer: null };
      entry.timer = setTimeout(function () {
        const index = pendingWrites.indexOf(entry);
        if (index >= 0) pendingWrites.splice(index, 1);
        reject(new Error("Decaid did not confirm the save."));
      }, 3000);
      pendingWrites.push(entry);
      host.storage({ type: "write", key: key, namespace: ID, data: data });
    });
  }

  async function loadRules() {
    const stored = await storageRead(RULES_KEY);
    if (stored === undefined) return false;
    adoptStoredRules(stored);
    rulesLoaded = true;
    return true;
  }

  // Saving replaces everything stored, so it must start from what is stored.
  async function saveRules() {
    await storageWrite(RULES_KEY, rules);
  }

  // --- Judging a shot --------------------------------------------------------

  // Decaid writes shot timestamps as local time without a zone. Only
  // differences between them are used, so they are read as if they were UTC.
  function parseTime(text) {
    const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?/.exec(String(text));
    if (!match) return NaN;
    const fraction = match[7] ? Number("0." + match[7]) * 1000 : 0;
    return Date.UTC(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6])
    ) + fraction;
  }

  // The shot time runs from the first sample of preinfusion or pouring to the
  // last one: Decaid starts recording while the machine is still preparing,
  // and that wait is not part of the shot. The ending flow is the average over
  // the last seconds before the stop.
  function measure(shot) {
    const samples = shot && Array.isArray(shot.measurements) ? shot.measurements : [];
    const pour = [];
    for (const sample of samples) {
      const machine = sample && sample.machine;
      if (!machine || !machine.state || machine.state.state !== "espresso") continue;
      const substate = machine.state.substate;
      if (substate !== "preinfusion" && substate !== "pouring") continue;
      const time = parseTime(machine.timestamp);
      if (!isFinite(time)) continue;
      pour.push({
        time: time,
        machine: Number(machine.flow),
        scale: sample.scale ? Number(sample.scale.weightFlow) : NaN
      });
    }
    if (pour.length < 2) return null;
    const end = pour[pour.length - 1].time;
    const from = end - settings.endWindow * 1000;
    let sum = 0;
    let count = 0;
    for (const point of pour) {
      const flow = point[settings.flowSource];
      if (point.time >= from && isFinite(flow)) {
        sum += flow;
        count += 1;
      }
    }
    return {
      seconds: round1((end - pour[0].time) / 1000),
      endFlow: count > 0 ? round1(sum / count) : null
    };
  }

  // Where a value sits against one half of a rule.
  function place(value, part) {
    if (value < part.min) return "low";
    if (value > part.max) return "high";
    if (part.idealMin === null) return "ok";
    if (value < part.idealMin) return "under";
    if (value > part.idealMax) return "over";
    return "ideal";
  }

  // A short shot ran too fast, so the grind goes finer; a fast ending flow
  // means the same. "none" is an opinion (it is ideal); null is no opinion.
  function opinion(kind, where) {
    if (where === "ideal") return "none";
    const fast = kind === "time"
      ? where === "low" || where === "under"
      : where === "high" || where === "over";
    const slow = kind === "time"
      ? where === "high" || where === "over"
      : where === "low" || where === "under";
    if (fast) return "finer";
    if (slow) return "coarser";
    return null;
  }

  function show(number) {
    return String(round1(number));
  }

  function range(part, unit, ideal) {
    return ideal
      ? show(part.idealMin) + " to " + show(part.idealMax) + " " + unit
      : show(part.min) + " to " + show(part.max) + " " + unit;
  }

  function sentence(kind, value, part, where, unit) {
    const words = kind === "time"
      ? { low: "too short", high: "too long", under: "shorter than ideal", over: "longer than ideal" }
      : { low: "too slow", high: "too fast", under: "slower than ideal", over: "faster than ideal" };
    const start = KINDS[kind].name + " " + show(value) + " " + unit + ": ";
    if (where === "low" || where === "high") {
      return start + words[where] + " (limit " + range(part, unit, false) + ").";
    }
    if (where === "under" || where === "over") {
      return start + "within the limit, " + words[where] +
        " (" + range(part, unit, true) + ").";
    }
    if (where === "ideal") return start + "ideal (" + range(part, unit, true) + ").";
    return start + "within the limit (" + range(part, unit, false) + ").";
  }

  const ADVICE_TEXT = {
    finer: "Grind finer.",
    coarser: "Grind coarser.",
    none: "No grind change needed.",
    check: "Time and flow disagree: check the dose and the puck before changing the grind."
  };

  function skipped(base, why) {
    return Object.assign(base, {
      result: "skipped",
      headline: "Not checked",
      lines: [why],
      advice: null,
      adviceText: null
    });
  }

  // Judges one stored shot. Always returns a verdict; `result` is "pass",
  // "fail" or "skipped".
  function judge(shot) {
    const profile = cleanTitle(
      shot && shot.workflow && shot.workflow.profile && shot.workflow.profile.title
    );
    const chosen = ruleFor(profile);
    const unit = flowUnit();
    const base = {
      shotId: shot && typeof shot.id === "string" ? shot.id : null,
      profile: profile,
      ownLimits: chosen.own,
      seconds: null,
      endFlow: null,
      flowUnit: unit,
      time: null,
      flow: null
    };
    if (shot && (shot.stopReason === "error" || shot.stopReason === "disconnected")) {
      return skipped(base, "The shot ended with a machine error or a lost connection.");
    }
    const measured = measure(shot);
    if (!measured) return skipped(base, "The shot has no pouring data.");
    base.seconds = measured.seconds;
    base.endFlow = measured.endFlow;
    if (measured.seconds < settings.minShot) {
      return skipped(
        base,
        "The shot was shorter than " + show(settings.minShot) + " s (" +
        show(measured.seconds) + " s)."
      );
    }
    const rule = chosen.rule;
    if (!rule.time.on && !rule.flow.on) {
      return skipped(base, "No limits are switched on for this profile.");
    }

    const lines = [];
    const opinions = [];
    let failed = false;
    let judged = 0;
    if (rule.time.on) {
      const where = place(measured.seconds, rule.time);
      base.time = { where: where, limits: Object.assign({}, rule.time) };
      lines.push(sentence("time", measured.seconds, rule.time, where, "s"));
      opinions.push(opinion("time", where));
      if (where === "low" || where === "high") failed = true;
      judged += 1;
    }
    if (rule.flow.on) {
      if (measured.endFlow === null) {
        base.flow = { where: "missing", limits: Object.assign({}, rule.flow) };
        lines.push("Ending flow: no scale reading, so it was not checked.");
      } else {
        const where = place(measured.endFlow, rule.flow);
        base.flow = { where: where, limits: Object.assign({}, rule.flow) };
        lines.push(sentence("flow", measured.endFlow, rule.flow, where, unit));
        opinions.push(opinion("flow", where));
        if (where === "low" || where === "high") failed = true;
        judged += 1;
      }
    }
    if (judged === 0) {
      return skipped(base, "Ending flow: no scale reading, and the shot time is not checked.");
    }

    let advice = null;
    const finer = opinions.indexOf("finer") >= 0;
    const coarser = opinions.indexOf("coarser") >= 0;
    if (finer && coarser) advice = "check";
    else if (finer) advice = "finer";
    else if (coarser) advice = "coarser";
    else if (opinions.indexOf("none") >= 0) advice = "none";

    return Object.assign(base, {
      result: failed ? "fail" : "pass",
      headline: failed ? "FAIL" : "PASS",
      lines: lines,
      advice: advice,
      adviceText: advice ? ADVICE_TEXT[advice] : null
    });
  }

  // --- What is on show -------------------------------------------------------

  // "none": nothing judged yet. "running": an espresso is being pulled.
  // "waiting": it ended and its record has not been judged yet. "result":
  // `last` is the verdict of the most recent shot.
  let phase = "none";
  let last = null;
  let currentProfile = "";
  let machineState = "";
  // Whether an espresso is being pulled. Not the same as the machine reporting
  // "espresso": it goes on doing so for some seconds while it ends a shot, and
  // Decaid has stored the shot by then. The stored shot ends the pull too.
  let pulling = false;
  let pullsSeen = 0; // espressos seen starting: tells one pull from the next
  let lastEspressoAt = 0;
  let espressoStartedAt = 0;
  let lastJudgedId = null;
  let fallbackTimer = null;

  function changed() {
    if (host && typeof host.emit === "function") {
      try {
        host.emit("changed", { what: "skin" });
      } catch (error) {
        log("emit failed: " + error);
      }
    }
  }

  function setPhase(next) {
    if (phase === next) return;
    phase = next;
    changed();
  }

  function showVerdict(verdict) {
    last = verdict;
    phase = "result";
    changed();
    storageWrite(LAST_KEY, verdict).catch(function (error) {
      log("could not keep the last result: " + error.message);
    });
  }

  async function getJson(path) {
    const response = await fetch(API + path);
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }

  // What a shot keeps about the change it led to, also once that is undone.
  function grindRecord(change) {
    return change.by === "undo"
      ? { from: change.to, to: change.from, by: change.undoes, undone: true }
      : { from: change.from, to: change.to, by: change.by };
  }

  // `change` is the grind change this shot led to, if any.
  async function saveToShot(verdict, change) {
    if (!settings.saveToShot || !verdict.shotId || verdict.result === "skipped") return;
    const shotCheck = {
      version: 1,
      result: verdict.result,
      advice: verdict.advice,
      seconds: verdict.seconds,
      endFlow: verdict.endFlow,
      flowUnit: verdict.flowUnit,
      profile: verdict.profile
    };
    if (change) shotCheck.grind = grindRecord(change);
    const body = { annotations: { extras: { shotCheck: shotCheck } } };
    try {
      const response = await fetch(API + "/shots/" + encodeURIComponent(verdict.shotId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
    } catch (error) {
      log("could not save the result with the shot: " + error.message);
    }
  }

  // Whether a stored shot was recorded after the espresso this plugin last saw
  // start. Decaid does not store every espresso (an aborted one is dropped),
  // so the newest stored shot can be an older one. `createdAt` is UTC; a
  // record without a usable one is not trusted.
  function recordedSinceStart(shot) {
    const created = shot && typeof shot.createdAt === "string" ? shot.createdAt : "";
    if (!/Z$/.test(created)) return false;
    const at = parseTime(created);
    return isFinite(at) && espressoStartedAt > 0 && at >= espressoStartedAt - 5000;
  }

  // A shot that was just pulled: judge it, show it, keep it with the shot.
  async function judgeLiveShot(shotId) {
    if (!shotId || shotId === lastJudgedId) return;
    lastJudgedId = shotId;
    const announcedDuring = pullsSeen;
    try {
      if (!rulesLoaded) await loadRules();
      const shot = await getJson("/shots/" + encodeURIComponent(shotId));
      if (!recordedSinceStart(shot)) {
        log("shot " + shotId + " was not recorded by the espresso just pulled; left alone");
        return;
      }
      // The record ends the pull it was announced in. If the next espresso
      // started while it was being read, that one is still being pulled.
      if (pullsSeen === announcedDuring) pulling = false;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      const verdict = judge(shot);
      verdict.checkedAt = Date.now();
      showVerdict(verdict);
      log(verdict.headline + " " + shotId + " (" + verdict.lines.join(" ") + ")");
      await saveToShot(verdict);
      await considerGrind(verdict, shot);
    } catch (error) {
      lastJudgedId = null;
      log("could not check shot " + shotId + ": " + error.message);
      if (phase === "waiting" || phase === "running") setPhase(last ? "result" : "none");
    }
  }

  // Decaid did not announce the shot: look at the newest one, once. If that is
  // not this espresso's shot, nothing was stored, and the display goes back to
  // the last result.
  async function fallbackCheck() {
    fallbackTimer = null;
    if (phase !== "waiting") return;
    try {
      const latest = await getJson("/shots/latest");
      if (latest && typeof latest.id === "string" && latest.id !== lastJudgedId &&
          (!last || latest.id !== last.shotId)) {
        await judgeLiveShot(latest.id);
      }
    } catch (error) {
      log("fallback check failed: " + error.message);
    }
    if (phase === "waiting") setPhase(last ? "result" : "none");
  }

  function onMachineState(payload) {
    const state = payload && payload.state && payload.state.state;
    if (typeof state !== "string" || state === machineState) {
      if (state === "espresso") lastEspressoAt = Date.now();
      return;
    }
    const before = machineState;
    machineState = state;
    pulling = state === "espresso";
    if (state === "espresso") {
      pullsSeen += 1;
      lastEspressoAt = Date.now();
      espressoStartedAt = lastEspressoAt;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (!sending) grindNote = null; // the last shot's offer is out of date
      setPhase("running");
    } else if (before === "espresso") {
      lastEspressoAt = Date.now();
      if (phase === "running") {
        setPhase("waiting");
        fallbackTimer = setTimeout(fallbackCheck, FALLBACK_MS);
      }
    }
  }

  function onShotStored(payload) {
    const shotId = payload && payload.id;
    if (typeof shotId !== "string" || !shotId) return;
    if (Date.now() - lastEspressoAt > LIVE_SHOT_MS) return; // an import, not a pull
    judgeLiveShot(shotId);
  }

  // --- Changing the grind ----------------------------------------------------

  // What a shot's advice may do is chosen per profile. "off": advice only.
  // "ask": the dashboard offers the new number and a tap sends it. "auto": it
  // is sent once enough shots agree, within reach of the number a person chose.
  const MODES = ["off", "ask", "auto"];
  // The stops that make a shot's time mean something: the app ended it at the
  // planned weight or volume.
  const PLANNED_STOPS = ["targetWeight", "targetVolume"];
  // Whether a shot that stopped this way counts, for Automatic and for sizing.
  function stopCounts(stopReason) {
    return settings.countAllStops || PLANNED_STOPS.indexOf(stopReason) >= 0;
  }
  const DEFAULT_GRINDER_STEP = 0.1;
  const ARRIVAL_POLL_MS = 500;
  const ARRIVAL_LIMIT_MS = 60000;
  const ANSWER_LIMIT_MS = 4000; // the skin gives up on a tap after 5 s

  let grind = {
    grinderId: null,   // the one grinder this plugin may set
    paused: null,      // why changes stopped, until a person resumes
    modes: {},         // profile title -> "ask" or "auto"
    trails: {},        // profile title -> { anchor: what a person chose, from, at: the last change }
    streak: null,      // { key, advice, count }: shots in a row that agree
    lastChange: null   // { from, to, by, profile, shotId }
  };
  let grindLoaded = false;
  let grindLoading = null;
  let grindSaves = Promise.resolve();
  // What became of the last shot's advice: { kind, from, to, text, ... }, with
  // kind "count", "offer", "sending", "done" or "held".
  let grindNote = null;
  let sending = false;
  let unloaded = false;
  let liveRecipe = null; // of the last workflow Decaid announced

  function isNumber(value) {
    return typeof value === "number" && isFinite(value);
  }

  function round2(number) {
    return Math.round(number * 100) / 100;
  }

  // A grind setting is text; only a plain number can be stepped.
  function settingNumber(value) {
    const text = String(value === undefined || value === null ? "" : value).trim();
    return /^\d+(\.\d+)?$/.test(text) ? Number(text) : null;
  }

  // The same position, as far as a grinder with this step can tell.
  function near(a, b, step) {
    return isNumber(a) && isNumber(b) && Math.abs(a - b) <= step / 2 + 0.001;
  }

  function entryOf(map, key) {
    return key && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  }

  function modeOf(profile) {
    return entryOf(grind.modes, profile) || "off";
  }

  function isChange(value) {
    return !!value && typeof value === "object" && isNumber(value.from) && isNumber(value.to) &&
      typeof value.by === "string" && typeof value.profile === "string";
  }

  // A damaged entry is dropped and the rest is kept, as with the limits. What
  // is dropped always means less is done, never more.
  function adoptStoredGrind(stored) {
    const given = stored && typeof stored === "object" ? stored : {};
    const modes = {};
    const trails = {};
    for (const title of Object.keys(given.modes || {})) {
      if (MODES.indexOf(given.modes[title]) > 0) modes[title] = given.modes[title];
    }
    for (const title of Object.keys(given.trails || {})) {
      const trail = given.trails[title];
      if (trail && isNumber(trail.anchor) && isNumber(trail.from) && isNumber(trail.at)) {
        trails[title] = { anchor: trail.anchor, from: trail.from, at: trail.at };
      }
    }
    const streak = given.streak;
    grind = {
      grinderId: typeof given.grinderId === "string" ? given.grinderId : null,
      paused: typeof given.paused === "string" ? given.paused : null,
      modes: modes,
      trails: trails,
      streak: streak && typeof streak.key === "string" && isNumber(streak.count) ? streak : null,
      lastChange: isChange(given.lastChange) ? given.lastChange : null
    };
  }

  function loadGrind() {
    if (grindLoaded) return Promise.resolve(true);
    if (!grindLoading) {
      grindLoading = storageRead(GRIND_KEY).then(function (stored) {
        grindLoading = null;
        if (stored === undefined) return false;
        adoptStoredGrind(stored);
        grindLoaded = true;
        return true;
      });
    }
    return grindLoading;
  }

  // Changes what is remembered, one change after the other. It only counts once
  // Decaid has stored it. `update` gets the current values and returns new ones.
  function keepGrind(update) {
    const save = grindSaves.then(async function () {
      const next = Object.assign({}, grind, update(grind));
      await storageWrite(GRIND_KEY, next);
      grind = next;
    });
    grindSaves = save.catch(function () {});
    return save;
  }

  // Gives up on work that takes too long. Nothing else would: a request to
  // Decaid has no time limit of its own.
  function withLimit(work, ms, message) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error(message)); }, ms);
      work.then(resolve, reject).then(function () { clearTimeout(timer); });
    });
  }

  function showGrind(note) {
    grindNote = note;
    changed();
  }

  async function grinderJson(path) {
    const response = await fetch(API + path);
    if (response.status === 503) throw new Error("No grinder is connected.");
    if (!response.ok) throw new Error("Decaid could not read the grinder (HTTP " + response.status + ").");
    return response.json();
  }

  // The connected grinder: its range, and the number it is at, or null while it
  // moves or does not know. Throws an Error whose message can be shown.
  async function readGrinder() {
    const info = await grinderJson("/grinder/info");
    const snapshot = await grinderJson("/grinder/state");
    if (snapshot && snapshot.state === "error") throw new Error("The grinder reports a problem.");
    const control = info && info.controls && info.controls.grindSetting;
    if (!control || control.kind !== "numeric" || !isNumber(control.min) || !isNumber(control.max)) {
      throw new Error("The grinder has not told Decaid its range. Finish setting it up first.");
    }
    if (typeof info.deviceId !== "string" || !info.deviceId) {
      throw new Error("Decaid does not say which grinder is connected.");
    }
    return {
      id: info.deviceId,
      min: control.min,
      max: control.max,
      step: isNumber(control.step) && control.step > 0 ? control.step : DEFAULT_GRINDER_STEP,
      setting: snapshot && snapshot.state === "idle" ? settingNumber(snapshot.setting) : null
    };
  }

  async function readOwnGrinder() {
    const now = await withLimit(readGrinder(), ANSWER_LIMIT_MS, "The grinder is not answering.");
    if (now.id !== grind.grinderId) {
      throw new Error("A different grinder is connected than the one Shot check was set up with.");
    }
    if (now.setting === null) throw new Error("The grinder is moving or does not know its number.");
    return now;
  }

  // What a grind number belongs to.
  function recipeOf(workflow) {
    const context = (workflow && workflow.context) || {};
    return {
      profile: cleanTitle(workflow && workflow.profile && workflow.profile.title),
      beans: JSON.stringify([
        context.beanBatchId || null, context.coffeeRoaster || null, context.coffeeName || null
      ]),
      grind: settingNumber(context.grinderSetting)
    };
  }

  // One step in the direction of the advice, on the grinder's own steps.
  function stepFrom(setting, advice, grinderStep) {
    const steps = Math.max(1, Math.round(settings.grindStep / grinderStep));
    const up = (advice === "coarser") === settings.higherIsCoarser;
    return round2((Math.round(setting / grinderStep) + (up ? steps : -steps)) * grinderStep);
  }

  // --- Sizing a change from the stored shots -----------------------------------

  // How far a change goes is worked out from the shots Decaid has stored for
  // the profile: how much one number on the dial changes the shot time, and
  // where recent shots of the same beans put the number that gives the wanted
  // time. Shots at one number vary by a couple of seconds, so the newest shot
  // counts most but does not decide alone.
  const HISTORY_SHOTS = 60;            // stored shots read, the newest first
  const NEARBY_SHOTS = 8;              // recent shots that say where the right number is
  const NEARBY_FADE = 0.75;            // each older one counts this much less
  const NEARBY_MS = 72 * 3600 * 1000;  // beans age: older shots say nothing about today
  const SESSION_MS = 12 * 3600 * 1000; // shots this close together show what a change did
  const GUESS_WEIGHT = 4;              // the starting guess counts like changes whose squares add up to this
  const GUESS_SPAN = 3;                // what is learned stays within the guess divided or multiplied by this

  // What the last sized change of each profile went by, for the page.
  let sizingLearned = {};

  // The size comes from the times this plugin keeps with the shots.
  function sizingOn() {
    return settings.grindSizing && settings.saveToShot;
  }

  // The shot time to aim for: the middle of the ideal range, or of the limits
  // when there is no ideal range. Null if the shot time is not checked.
  function wantedSeconds(verdict) {
    const limits = verdict.time && verdict.time.limits;
    if (!limits) return null;
    return isNumber(limits.idealMin) && isNumber(limits.idealMax)
      ? (limits.idealMin + limits.idealMax) / 2
      : (limits.min + limits.max) / 2;
  }

  // Whether a time is one the grind can explain. Far outside, something else
  // went wrong with the shot.
  function explainable(seconds, wanted) {
    return seconds >= wanted / 2 && seconds <= wanted * 2;
  }

  // What one stored shot teaches: the number it was ground at and how long it
  // ran. Null if it teaches nothing here: a stop that does not count, no plain
  // number on this grinder's dial, or no time measured by this plugin.
  function lessonOf(record, grinder, wanted) {
    const recipe = recipeOf(record && record.workflow);
    const extras = record && record.annotations && record.annotations.extras;
    const seconds = extras && extras.shotCheck && extras.shotCheck.seconds;
    const at = parseTime(record && record.timestamp);
    const counts = stopCounts(record && record.stopReason);
    if (!counts || recipe.grind === null || !isNumber(seconds) || !isFinite(at)) return null;
    if (recipe.grind < grinder.min || recipe.grind > grinder.max) return null;
    if (seconds < settings.minShot || !explainable(seconds, wanted)) return null;
    return { profile: recipe.profile, beans: recipe.beans, grind: recipe.grind, seconds: seconds, at: at };
  }

  // Seconds of shot time per number on the dial. Learned from shots of the same
  // beans pulled close together at different numbers, not from the history as
  // a whole: beans age, and following them with the grinder would look as if
  // the number made no difference. The starting guess holds until the shots
  // outweigh it, and what is learned never strays far from it. `lessons` is
  // oldest first.
  function secondsPerNumber(lessons) {
    const direction = settings.higherIsCoarser ? 1 : -1;
    const guess = settings.grindSecondsPerNumber;
    let lastOf = {};
    let spread = 0;
    let effect = 0;
    let changes = 0;
    for (const lesson of lessons) {
      const before = entryOf(lastOf, lesson.beans);
      lastOf = Object.assign({}, lastOf, { [lesson.beans]: lesson });
      if (!before || lesson.grind === before.grind) continue;
      if (Math.abs(lesson.at - before.at) > SESSION_MS) continue;
      const coarser = direction * (lesson.grind - before.grind);
      spread += coarser * coarser;
      effect += coarser * (before.seconds - lesson.seconds); // coarser runs quicker
      changes += 1;
    }
    const learned = (effect + GUESS_WEIGHT * guess) / (spread + GUESS_WEIGHT);
    return {
      value: Math.min(guess * GUESS_SPAN, Math.max(guess / GUESS_SPAN, learned)),
      changes: changes
    };
  }

  // Where the shots of these beans put the number that gives the wanted time:
  // each says its own number, moved by how far its time was off, and the newest
  // counts most. A shot further off than one change reaches says only "that
  // way, as far as a change goes": the newest counts as that, and an older one
  // is left out, because that change was made then. `lessons` is oldest first
  // and ends with the shot just pulled.
  function wantedNumber(lessons, perNumber, wanted) {
    const direction = settings.higherIsCoarser ? 1 : -1;
    const reach = settings.grindMaxChange * perNumber;
    const newest = lessons[lessons.length - 1];
    let sum = 0;
    let weight = 0;
    let share = 1;
    for (let index = lessons.length - 1; index >= 0 && lessons.length - index <= NEARBY_SHOTS; index--) {
      const lesson = lessons[index];
      if (newest.at - lesson.at > NEARBY_MS) break;
      const off = lesson.seconds - wanted;
      if (lesson !== newest && Math.abs(off) > reach) continue;
      const counted = Math.max(-reach, Math.min(reach, off));
      sum += share * (lesson.grind + direction * counted / perNumber);
      weight += share;
      share *= NEARBY_FADE;
    }
    return sum / weight;
  }

  // The grinder's own step nearest to `target`, no further than the largest
  // change from where the grinder is, and on the dial. It is always at least
  // one step the way the advice points, also when the largest change is less
  // than a step. Where the dial ends, that one step is past it, and is then
  // refused as before.
  function landOn(target, now, advice) {
    const way = (advice === "coarser") === settings.higherIsCoarser ? 1 : -1;
    const here = Math.round(now.setting / now.step);
    const lowest = Math.ceil(Math.max(now.min, now.setting - settings.grindMaxChange) / now.step - 0.001);
    const highest = Math.floor(Math.min(now.max, now.setting + settings.grindMaxChange) / now.step + 0.001);
    const there = Math.min(highest, Math.max(lowest, Math.round(target / now.step)));
    return round2(((there - here) * way > 0 ? there : here + way) * now.step);
  }

  // Oldest first. Decaid lists the newest first; shots it gives in another
  // order, or with the same time, end up right anyway.
  function inOrderOfTime(lessons) {
    return lessons
      .map(function (lesson, index) { return { lesson: lesson, index: index }; })
      .sort(function (a, b) { return a.lesson.at - b.lesson.at || b.index - a.index; })
      .map(function (entry) { return entry.lesson; });
  }

  // The number this shot's advice leads to, sized from the stored shots. Null
  // when there is nothing to size by; the change is then one step.
  async function sizedNumber(verdict, shot, recipe, now) {
    if (!sizingOn()) return null;
    const wanted = wantedSeconds(verdict);
    // Advice that only the ending flow gives has no size.
    if (wanted === null || opinion("time", verdict.time.where) !== verdict.advice) return null;
    // A shot stopped by hand or by the profile can still be offered for a tap,
    // but its time says too little to size by.
    if (!stopCounts(shot.stopReason)) return null;
    const current = {
      beans: recipe.beans, grind: recipe.grind, seconds: verdict.seconds, at: parseTime(shot.timestamp)
    };
    if (!isFinite(current.at)) throw new Error("the shot has no start time");
    const title = shot.workflow.profile.title;
    const page = await withLimit(
      getJson("/shots?limit=" + HISTORY_SHOTS + "&profileTitle=" + encodeURIComponent(title)),
      ANSWER_LIMIT_MS,
      "Decaid did not answer in time"
    );
    // A page of shots, or on an older Decaid the shots themselves.
    const stored = Array.isArray(page) ? page : (page && Array.isArray(page.items) ? page.items : []);
    const earlier = inOrderOfTime(stored
      .filter(function (record) { return record && record.id !== shot.id; })
      .map(function (record) { return lessonOf(record, now, wanted); })
      .filter(function (lesson) {
        return lesson && lesson.profile === recipe.profile && lesson.at <= current.at;
      }));
    const learned = secondsPerNumber(
      explainable(current.seconds, wanted) ? earlier.concat([current]) : earlier
    );
    const sameBeans = earlier.filter(function (lesson) { return lesson.beans === recipe.beans; });
    const target = wantedNumber(sameBeans.concat([current]), learned.value, wanted);
    sizingLearned = Object.assign({}, sizingLearned, {
      [recipe.profile]: { perNumber: round2(learned.value), changes: learned.changes }
    });
    return landOn(target, now, verdict.advice);
  }

  // Never throws: a size that cannot be worked out is no reason to hold the
  // change back, only to make it the small one.
  async function sizedOrNull(verdict, shot, recipe, now) {
    try {
      return await sizedNumber(verdict, shot, recipe, now);
    } catch (error) {
      log("the stored shots could not size this change, so it is one step: " + error.message);
      return null;
    }
  }

  // As much of a change as stays within reach of the number a person chose, on
  // the grinder's own steps. Null if no part of it does: the reach leaves no
  // move that way, or the change ends outside the reach before it gets there.
  function withinReach(to, anchor, now) {
    const here = Math.round(now.setting / now.step);
    const aimed = Math.round(to / now.step);
    const lowest = Math.ceil((anchor - settings.grindReach) / now.step - 0.001);
    const highest = Math.floor((anchor + settings.grindReach) / now.step + 0.001);
    if (lowest > highest) return null;
    const there = Math.min(highest, Math.max(lowest, aimed));
    const onTheWay = aimed > here ? there > here && there <= aimed : there < here && there >= aimed;
    return onTheWay ? round2(there * now.step) : null;
  }

  // Whether the grinder is where a change of this plugin left it, or somewhere
  // along that change if it did not get there.
  function isOnTrail(trail, now) {
    const slack = now.step / 2 + 0.001;
    return now.setting >= Math.min(trail.from, trail.at) - slack &&
      now.setting <= Math.max(trail.from, trail.at) + slack;
  }

  // The number a person last chose. If no change of this plugin explains where
  // the grinder is, someone has set it since, and that is it. A change made for
  // another profile explains it too: nobody chose that number for this one.
  function anchorOf(profile, now) {
    const own = entryOf(grind.trails, profile);
    if (own && isOnTrail(own, now)) return own.anchor;
    return Object.keys(grind.trails)
      .map(function (title) { return grind.trails[title]; })
      .filter(function (trail) { return isOnTrail(trail, now); })
      .reduce(function (furthest, trail) {
        const further = Math.abs(trail.anchor - now.setting) > Math.abs(furthest - now.setting);
        return further ? trail.anchor : furthest;
      }, now.setting);
  }

  function streakKeyOf(recipe) {
    return JSON.stringify([recipe.profile, recipe.beans, recipe.grind]);
  }

  // Counts shots in a row that agree. Anything else in between starts again.
  async function countShot(recipe, advice) {
    const key = streakKeyOf(recipe);
    const streak = grind.streak;
    const agrees = streak && streak.key === key && streak.advice === advice;
    const count = agrees ? streak.count + 1 : 1;
    await keepGrind(function () { return { streak: { key: key, advice: advice, count: count } }; });
    return count;
  }

  // What to do with the advice of a shot that was just pulled. Never throws:
  // whatever holds a change back is shown, and the verdict stands.
  async function considerGrind(verdict, shot) {
    try {
      if (grindNote && !sending) showGrind(null);
      if (!(await loadGrind())) return;
      if (grind.streak && grind.streak.key !== streakKeyOf(recipeOf(shot.workflow))) {
        await keepGrind(function () { return { streak: null }; });
      }
      const mode = modeOf(verdict.profile);
      if (mode === "off" || verdict.result === "skipped" || grind.paused) return;
      const note = await planGrind(mode, verdict, shot);
      if (note) showGrind(note);
    } catch (error) {
      log("grind left alone: " + error.message);
      showGrind({ kind: "held", text: error.message });
    }
  }

  // Sends an automatic change, or returns the note that explains why not.
  async function planGrind(mode, verdict, shot) {
    const advice = verdict.advice;
    const recipe = recipeOf(shot.workflow);
    const planned = stopCounts(shot.stopReason);
    if (advice !== "finer" && advice !== "coarser") {
      if (planned && grind.streak) await keepGrind(function () { return { streak: null }; });
      return null;
    }
    if (mode === "auto") {
      if (!planned) {
        return {
          kind: "held",
          text: "This shot was not stopped by weight or volume, so it does not count."
        };
      }
      const count = await countShot(recipe, advice);
      if (count < settings.grindAgree) {
        return {
          kind: "count", count: count,
          text: count + " of " + settings.grindAgree + " shots in a row say grind " + advice + "."
        };
      }
    }

    const now = await readOwnGrinder();
    if (recipe.grind === null) throw new Error("The shot has no grind number, so there is nothing to step from.");
    if (!near(recipe.grind, now.setting, now.step)) {
      throw new Error(
        "The shot was recorded with grind " + recipe.grind + ", but the grinder is at " +
        now.setting + ". If nobody moved it, switch on Follow Grinder in Streamline."
      );
    }
    if (!sameRecipe(recipeOf(await getJson("/workflow")), recipe)) throw new Error(RECIPE_CHANGED);
    const sized = await sizedOrNull(verdict, shot, recipe, now);
    const to = sized === null ? stepFrom(now.setting, advice, now.step) : sized;
    if (to < now.min) throw new Error("That would pass the lowest number the grinder allows (" + now.min + ").");
    if (to > now.max) throw new Error("That would pass the highest number the grinder allows (" + now.max + ").");

    const change = {
      from: now.setting, to: to, by: "auto",
      profile: recipe.profile, beans: recipe.beans, shotId: verdict.shotId
    };
    const anchor = anchorOf(recipe.profile, now);
    const inReach = Math.abs(to - anchor) <= settings.grindReach + 0.001;
    if (mode === "auto" && inReach) {
      await changeGrind(change);
      return null;
    }
    // A sized change that would pass the reach goes as far as the reach allows.
    const part = mode === "auto" && sized !== null ? withinReach(to, anchor, now) : null;
    if (part !== null) {
      await changeGrind(Object.assign({}, change, { to: part }));
      return null;
    }
    return {
      kind: "offer", from: change.from, to: to, step: now.step,
      change: Object.assign({}, change, { by: "tap" }),
      text: mode === "auto"
        ? "That is more than " + settings.grindReach + " from " + anchor + ", the number last set by a person, so it asks first."
        : "Grind " + advice + ": " + change.from + " to " + to + "."
    };
  }

  const STILL_SETTING = "The grinder is still being set.";
  const RECIPE_CHANGED = "The profile or the beans were changed after this shot.";

  function sameRecipe(a, b) {
    return a.profile === b.profile && a.beans === b.beans;
  }

  // The last look before the grinder is told. Reading the grinder and storing
  // the change take time, and a person may have done something meanwhile. An
  // undo is asked for by a person just now, whatever the recipe or the mode.
  function objectionTo(change) {
    if (unloaded) return "Shot check was switched off.";
    if (pulling) return "Wait until the shot has finished.";
    if (grind.paused) return "Grind changes are paused.";
    if (change.by === "undo") return null;
    const mode = modeOf(change.profile);
    if (mode === "off" || (change.by === "auto" && mode !== "auto")) return "The mode was changed.";
    return liveRecipe && !sameRecipe(liveRecipe, change) ? RECIPE_CHANGED : null;
  }

  // Starts one change. Resolves once the grinder may be told; the move itself
  // goes on in `deliver`. Throws, with nothing sent, if it must not happen.
  async function changeGrind(change) {
    if (sending) throw new Error(STILL_SETTING);
    sending = true;
    let now;
    try {
      now = await readOwnGrinder();
      const early = objectionTo(change);
      if (early) throw new Error(early);
      if (!near(now.setting, change.from, now.step)) {
        throw new Error("The grinder's number was changed in the meantime.");
      }
      // Remembered before it is sent, so a restart halfway cannot lose track of
      // how far this plugin has gone by itself.
      await keepGrind(function (kept) {
        const anchor = change.by === "auto" ? anchorOf(change.profile, now) : change.to;
        return {
          streak: null,
          lastChange: change,
          trails: Object.assign({}, kept.trails, {
            [change.profile]: { anchor: anchor, from: change.from, at: change.to }
          })
        };
      });
      const late = objectionTo(change);
      if (late) throw new Error(late);
    } catch (error) {
      sending = false;
      throw error;
    }
    showGrind({ kind: "sending", from: change.from, to: change.to, text: "Setting the grinder to " + change.to + "." });
    deliver(change, now);
  }

  // Tells the grinder and waits until it reports the number. Never throws: any
  // problem pauses further changes until a person has looked.
  async function deliver(change, grinder) {
    const trip = { to: change.to, id: grinder.id, step: grinder.step, over: false };
    try {
      await withLimit(
        putSetting(change.to).then(function () { return arrival(trip); }),
        ARRIVAL_LIMIT_MS,
        "It did not arrive within " + ARRIVAL_LIMIT_MS / 1000 + " seconds."
      );
      if (unloaded) return;
      sending = false;
      log("grind " + change.from + " -> " + change.to + " (" + change.by + ")");
      showGrind({
        kind: "done", from: change.from, to: change.to,
        text: "The grinder was set from " + change.from + " to " + change.to + "."
      });
      if (last && last.shotId === change.shotId) await saveToShot(last, change);
    } catch (error) {
      trip.over = true;
      if (unloaded) return;
      log("grind change failed: " + error.message);
      const reason = "Setting the grinder to " + change.to + " did not work. " + error.message;
      try {
        await keepGrind(function () { return { paused: reason }; });
      } catch (failure) {
        // Not stored, but it must still stop changes until a restart.
        grind = Object.assign({}, grind, { paused: reason });
        log("could not store the pause: " + failure.message);
      }
      sending = false;
      showGrind(null);
    }
  }

  async function putSetting(number) {
    const response = await fetch(API + "/grinder/setting", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setting: String(number) })
    });
    if (response.ok) return;
    let reason = "HTTP " + response.status;
    try {
      const body = await response.json();
      if (body && typeof body.error === "string" && body.error) reason = body.error;
    } catch (error) {
      log("the grinder's refusal had no text: " + error.message);
    }
    throw new Error(reason);
  }

  // Asks until the grinder is there, or until nobody waits for it any more.
  async function arrival(trip) {
    while (!trip.over && !unloaded) {
      const now = await readGrinder();
      if (now.id !== trip.id) throw new Error("Another grinder was connected meanwhile.");
      if (near(now.setting, trip.to, trip.step)) return;
      await new Promise(function (resolve) { setTimeout(resolve, ARRIVAL_POLL_MS); });
    }
  }

  // An offer belongs to the recipe and the number it was made for.
  function withdrawStaleOffer() {
    if (!grindNote || grindNote.kind !== "offer") return;
    const same = sameRecipe(liveRecipe, grindNote.change) &&
      (liveRecipe.grind === null || near(liveRecipe.grind, grindNote.from, grindNote.step));
    if (!same) showGrind(null);
  }

  function undoOf(now) {
    const change = grind.lastChange;
    if (!change || change.by === "undo" || sending || grind.paused || !now) return null;
    if (now.id !== grind.grinderId || !near(now.setting, change.to, now.step)) return null;
    return Object.assign({}, change, { from: change.to, to: change.from, by: "undo", undoes: change.by });
  }

  // --- The Streamline `skin` answer -------------------------------------------

  const OPEN_MAIN = { type: "open", view: "main", presentation: "overlay", fit: true };

  // The short texts the dashboard shows. The skin colours a strip cell's
  // label and leaves its value plain, so the verdict goes in the label (12
  // characters) and the number in the text (16). `summary` is a header
  // button's second line (40).
  function display() {
    const plain = function (text) {
      return { label: "Shot check", text: text, color: "muted", grind: null, summary: text };
    };
    if (phase === "running" || phase === "waiting") return plain("Checking\u2026");
    if (phase !== "result" || !last) return plain("No shot yet");
    if (last.result === "skipped") return plain("Not checked");
    // The number shown is the one that decided: a failed measure first, then
    // the shot time, then the ending flow.
    const timeFailed = last.time && (last.time.where === "low" || last.time.where === "high");
    const flowJudged = last.flow && last.flow.where !== "missing";
    const flowFailed = flowJudged && (last.flow.where === "low" || last.flow.where === "high");
    const useFlow = flowJudged && (!last.time || (flowFailed && !timeFailed));
    const value = useFlow
      ? show(last.endFlow) + " " + last.flowUnit
      : show(last.seconds) + " s";
    const failed = last.result === "fail";
    let color = "ongoing";
    if (failed) color = "red";
    else if (last.advice && last.advice !== "none") color = "amber";
    const grindShown = grindCell();
    let summary = last.headline + " \u00b7 " + value;
    if (last.advice && last.advice !== "none") {
      summary += " \u00b7 " + (last.advice === "check" ? "check" : "grind " + last.advice);
    }
    return {
      label: "Shot " + last.headline, text: value, color: color, grind: grindShown, summary: summary
    };
  }

  // The Grind cell of the info row: the advice, or what became of it. Null when
  // the last shot gave none.
  function grindCell() {
    const words = { finer: "Finer", coarser: "Coarser", none: "No change", check: "Check" };
    const advice = entryOf(words, last.advice);
    if (!advice) return null;
    const cell = function (label, text, color, action) {
      return { label: label, text: text, color: color, action: action || OPEN_MAIN };
    };
    if (grind.paused && modeOf(last.profile) !== "off") return cell("Grind paused", advice, "red");
    const note = grindNote;
    const step = note && isNumber(note.to) ? note.from + " \u2192 " + note.to : "";
    if (note && note.kind === "offer") {
      return cell("Tap to set", step, "amber", {
        type: "call", endpoint: "grind", field: "apply", value: note.to
      });
    }
    if (note && note.kind === "sending") return cell("Grind", "Setting " + note.to, "amber");
    if (note && note.kind === "done") return cell("Grind set", step, "ongoing");
    if (note && note.kind === "count") {
      return cell("Grind", advice + " " + note.count + " of " + settings.grindAgree, "amber");
    }
    return cell("Grind", advice, last.advice === "none" ? "ongoing" : "amber");
  }

  // Built from memory only, so it answers at once and never needs the machine.
  function skinAnswer() {
    const shown = display();
    const surfaces = [];
    if (settings.infoRow) {
      // The stock row's own readings, with the result added before Weight.
      const cells = [
        { cell: "waterTemp", goal: false },
        { cell: "steamTemp" },
        { cell: "tank" },
        { cell: "clock" },
        { label: shown.label, text: shown.text, color: shown.color, action: OPEN_MAIN }
      ];
      if (shown.grind) {
        cells.push({
          label: shown.grind.label, text: shown.grind.text, color: shown.grind.color,
          action: shown.grind.action
        });
      }
      cells.push({ cell: "weight", goal: false, end: true });
      surfaces.push({ id: "row", kind: "shot-strip", show: "always", layout: "row", cells: cells });
    }
    if (settings.headerButton) {
      surfaces.push({
        id: "button", kind: "header-button", label: "Shot check",
        text: shown.summary.slice(0, 40), action: OPEN_MAIN
      });
    }
    surfaces.push({
      id: "limits", kind: "menu-item", menu: "profile", label: "Shot check limits",
      action: { type: "open", view: "limits", presentation: "overlay", fit: true }
    });
    surfaces.push({
      id: "shot", kind: "menu-item", menu: "shot-history", label: "Check this shot",
      action: { type: "open", view: "shot", presentation: "overlay", fit: true }
    });
    return {
      version: 1,
      surfaces: surfaces,
      live: { endpoint: "changed" },
      settingsOpen: OPEN_MAIN
    };
  }

  // --- HTTP endpoints --------------------------------------------------------

  function json(status, body) {
    return {
      status: status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      body: JSON.stringify(body)
    };
  }

  function stateAnswer() {
    return {
      version: VERSION,
      phase: phase,
      last: last,
      profile: currentProfile,
      flowUnit: flowUnit(),
      minShotSeconds: settings.minShot,
      endWindowSeconds: settings.endWindow
    };
  }

  // Which profile a request is about: a title, a Decaid profile id (from the
  // skin's profile menu), or the profile loaded now.
  async function profileOf(source) {
    const given = source && typeof source === "object" ? source : {};
    if (typeof given.profile === "string" && cleanTitle(given.profile)) {
      return cleanTitle(given.profile);
    }
    if (typeof given.profileId === "string" && given.profileId) {
      const record = await getJson("/profiles/" + encodeURIComponent(given.profileId));
      const title = cleanTitle(record && record.profile && record.profile.title);
      if (!title) throw new Error("That profile has no title.");
      return title;
    }
    if (currentProfile) return currentProfile;
    try {
      const workflow = await getJson("/workflow");
      currentProfile = cleanTitle(workflow && workflow.profile && workflow.profile.title);
    } catch (error) {
      log("could not read the workflow: " + error.message);
    }
    return currentProfile;
  }

  function rulesAnswer(profile) {
    const chosen = ruleFor(profile);
    return {
      profile: profile,
      own: chosen.own,
      rule: copyRule(chosen.rule),
      default: copyRule(rules.default),
      flowUnit: flowUnit(),
      bounds: KINDS
    };
  }

  async function handleRules(request) {
    if (!rulesLoaded && !(await loadRules())) {
      return json(503, { error: "Decaid's storage is not answering. Try again." });
    }
    if (request.method === "GET") {
      let profile;
      try {
        profile = await profileOf(request.query);
      } catch (error) {
        return json(404, { error: "Could not find that profile." });
      }
      return json(200, rulesAnswer(profile));
    }
    if (request.method !== "POST") return json(405, { error: "GET or POST required" });

    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profile = cleanTitle(body.profile);
    const before = JSON.stringify(rules);
    try {
      if (body.rule === null || body.rule === undefined) {
        // No rule: the profile goes back to the default limits.
        if (!profile) throw new Error("Name the profile whose own limits to remove.");
        delete rules.profiles[profile];
      } else if (profile) {
        rules.profiles[profile] = cleanRule(body.rule);
      } else {
        rules.default = cleanRule(body.rule);
      }
    } catch (error) {
      return json(400, { error: error.message });
    }
    try {
      await saveRules();
    } catch (error) {
      rules = JSON.parse(before);
      return json(503, { error: error.message });
    }
    return json(200, rulesAnswer(profile));
  }

  // --- The `grind` endpoint: GET says how things stand, POST does one thing.

  async function grindAnswer(profile) {
    const answer = {
      profile: profile,
      mode: modeOf(profile),
      paused: grind.paused,
      sending: sending,
      agree: settings.grindAgree,
      reach: settings.grindReach,
      // What sized changes go by, or null when every change is one step.
      sizing: sizingOn()
        ? Object.assign(
          { most: settings.grindMaxChange },
          entryOf(sizingLearned, profile) || { perNumber: settings.grindSecondsPerNumber, changes: 0 }
        )
        : null,
      note: grindNote
        ? { kind: grindNote.kind, from: grindNote.from, to: grindNote.to, text: grindNote.text }
        : null,
      undo: null,
      grinder: null,
      otherGrinder: false,
      problem: null,
      hint: null
    };
    try {
      const now = await readGrinder();
      answer.grinder = { setting: now.setting, min: now.min, max: now.max };
      answer.otherGrinder = grind.grinderId !== null && now.id !== grind.grinderId;
      const undo = undoOf(now);
      if (undo) answer.undo = { from: undo.from, to: undo.to };
      const tile = recipeOf(await getJson("/workflow")).grind;
      if (answer.mode !== "off" && !sending && now.setting !== null && !near(tile, now.setting, now.step)) {
        answer.hint = "The Grind tile does not show the grinder's number. Switch on Follow Grinder in " +
          "Streamline, under Settings, Connections, Grinder.";
      }
    } catch (error) {
      answer.problem = error.message;
    }
    return answer;
  }

  async function chooseMode(body) {
    const profile = cleanTitle(body.profile);
    if (MODES.indexOf(body.mode) < 0 || !profile) return json(400, { error: "Name a profile and a mode." });
    // The first profile that may change the grind also settles which grinder.
    const id = grind.grinderId || (body.mode === "off" ? null : (await readGrinder()).id);
    await keepGrind(function (kept) {
      const modes = Object.assign({}, kept.modes);
      if (body.mode === "off") delete modes[profile];
      else modes[profile] = body.mode;
      return { modes: modes, grinderId: id, streak: null };
    });
    showGrind(null);
    return json(200, await grindAnswer(profile));
  }

  // The connected grinder becomes the one to set. Its numbers are its own, so
  // everything remembered about the other one goes.
  async function useGrinder() {
    if (sending) throw new Error(STILL_SETTING);
    const id = (await readGrinder()).id;
    await keepGrind(function () {
      return { grinderId: id, trails: {}, streak: null, lastChange: null, paused: null };
    });
    showGrind(null);
    return json(200, await grindAnswer(currentProfile));
  }

  async function resumeGrind() {
    await keepGrind(function () { return { paused: null, streak: null }; });
    showGrind(null);
    return json(200, await grindAnswer(currentProfile));
  }

  // Answers as soon as the change is on its way: the skin gives up after 5 s.
  async function applyOffer(number) {
    const offer = grindNote && grindNote.kind === "offer" ? grindNote : null;
    if (!offer || offer.to !== number || grind.paused) {
      return json(409, { error: "That change is no longer on offer." });
    }
    await changeGrind(offer.change);
    return json(200, await grindAnswer(offer.change.profile));
  }

  async function undoChange() {
    if (sending) throw new Error(STILL_SETTING);
    if (grind.paused) throw new Error("Grind changes are paused. Resume them first.");
    const undo = undoOf(await readOwnGrinder());
    if (!undo) return json(409, { error: "There is no change to undo." });
    await changeGrind(undo);
    return json(200, await grindAnswer(undo.profile));
  }

  async function handleGrind(request) {
    if (request.method !== "GET" && request.method !== "POST") {
      return json(405, { error: "GET or POST required" });
    }
    if (!(await loadGrind())) {
      return json(503, { error: "Decaid's storage is not answering. Try again." });
    }
    if (request.method === "GET") {
      let profile;
      try {
        profile = await profileOf(request.query);
      } catch (error) {
        return json(404, { error: "Could not find that profile." });
      }
      return json(200, await grindAnswer(profile));
    }
    const body = request.body && typeof request.body === "object" ? request.body : {};
    try {
      if (body.mode !== undefined) return await chooseMode(body);
      if (isNumber(body.apply)) return await applyOffer(body.apply);
      if (body.undo === true) return await undoChange();
      if (body.resume === true) return await resumeGrind();
      if (body.useGrinder === true) return await useGrinder();
    } catch (error) {
      return json(409, { error: error.message });
    }
    return json(400, { error: "Nothing to do." });
  }

  // Judges a stored shot on request, without changing what the dashboard
  // shows: the page uses it for a shot picked from the history.
  async function handleCheck(request) {
    const source = request.method === "GET" ? request.query : request.body;
    const given = source && typeof source === "object" ? source : {};
    if (!rulesLoaded) await loadRules();
    let shotId = typeof given.shotId === "string" ? given.shotId : "";
    try {
      if (!shotId) {
        const latest = await getJson("/shots/latest");
        shotId = latest && typeof latest.id === "string" ? latest.id : "";
      }
      if (!shotId) return json(404, { error: "There is no shot to check yet." });
      const shot = await getJson("/shots/" + encodeURIComponent(shotId));
      return json(200, judge(shot));
    } catch (error) {
      return json(404, { error: "Could not read that shot." });
    }
  }

  // Decaid marks plugin pages SAMEORIGIN. A skin served from another origin
  // (a development server) is allowed to frame the page by naming its origin;
  // the value is validated, never copied through.
  function originOf(value) {
    if (typeof value !== "string") return null;
    const match = /^(https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)(?:[/?#]|$)/.exec(value);
    return match ? match[1].toLowerCase() : null;
  }

  function headerValue(headers, name) {
    if (!headers || typeof headers !== "object") return undefined;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name) return headers[key];
    }
    return undefined;
  }

  function handleUi(request) {
    const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
    const origin = originOf(headerValue(request.headers, "origin")) ||
      originOf(headerValue(request.headers, "referer"));
    if (origin) headers["Content-Security-Policy"] = "frame-ancestors 'self' " + origin;
    const theme = request.query && request.query.theme === "dark" ? "dark" : "light";
    return { status: 200, headers: headers, body: renderPage(theme) };
  }

  // --- The page --------------------------------------------------------------

  // One page for three uses: the last result with the limits of the profile
  // in use (view=main), the limits of a profile picked in the skin
  // (view=limits&profileId=...), and the result of a shot picked from the
  // history (view=shot&shotId=...). Everything shown is set with textContent.
  function renderPage(theme) {
    const dark = theme === "dark";
    const css =
      ":root{--bg:" + (dark ? "#1f2126" : "#ffffff") + ";--text:" + (dark ? "#f2f3f5" : "#16181d") +
      ";--muted:" + (dark ? "#a3a8b3" : "#5c6370") + ";--line:" + (dark ? "#3a3d45" : "#d9dce3") +
      ";--field:" + (dark ? "#2a2d34" : "#f1f2f6") + ";--accent:" + (dark ? "#7aa7ff" : "#2456d6") +
      ";--on-accent:" + (dark ? "#0d1320" : "#ffffff") +
      ";--good:" + (dark ? "#5fd08a" : "#1c8a4a") + ";--warn:" + (dark ? "#f0b454" : "#a86400") +
      ";--bad:" + (dark ? "#ff7b72" : "#c62828") + "}" +
      "*{box-sizing:border-box}html,body{margin:0;background:transparent}" +
      "body{font:16px/1.4 Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--text)}" +
      "#card{width:720px;max-width:100vw;max-height:100vh;overflow:auto;background:var(--bg);" +
      "border-radius:18px;padding:20px 22px;box-shadow:0 10px 40px rgba(0,0,0,.28)}" +
      "h1{font-size:20px;margin:0 0 10px}h2{font-size:16px;margin:0 0 6px}" +
      ".sub{color:var(--muted);font-size:14px;margin:0 0 6px;overflow-wrap:anywhere}" +
      ".box{border:1px solid var(--line);border-radius:14px;padding:12px 16px;margin-bottom:12px}" +
      ".box:last-child{margin-bottom:0}" +
      "#headline{font-size:30px;font-weight:800;letter-spacing:.02em;line-height:1.1;margin:0 0 6px}" +
      "#headline.pass{color:var(--good)}#headline.fail{color:var(--bad)}#headline.skipped{color:var(--muted)}" +
      "#lines{margin:0;padding:0;list-style:none}#lines li{margin:2px 0}" +
      "#advice{font-weight:700;margin:8px 0 0}#advice.act{color:var(--warn)}" +
      ".tabs{display:flex;gap:8px;margin-bottom:12px}" +
      ".tab{flex:1;min-height:44px;border:1px solid var(--line);border-radius:12px;background:transparent;" +
      "color:var(--text);font:inherit;font-weight:600;padding:6px 10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".tab[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}" +
      ".grid{display:grid;grid-template-columns:auto 1fr 1fr;gap:10px 16px;align-items:center}" +
      ".grid .head{color:var(--muted);font-size:13px;font-weight:600}" +
      ".switch{display:flex;align-items:center;gap:10px;font-weight:700;min-height:44px}" +
      ".switch input{width:22px;height:22px;accent-color:var(--accent)}" +
      ".pair{display:flex;align-items:center;gap:6px;white-space:nowrap}" +
      ".pair .u{color:var(--muted);min-width:34px}" +
      "input[type=number]{width:78px;min-height:44px;border:1px solid var(--line);border-radius:10px;" +
      "background:var(--field);color:var(--text);font:inherit;font-size:18px;padding:6px 8px}" +
      ".hint{color:var(--muted);font-size:13px;margin:8px 0 6px}" +
      ".actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:12px}" +
      "button.go{min-height:46px;border:0;border-radius:12px;background:var(--accent);color:var(--on-accent);" +
      "font:inherit;font-weight:700;padding:8px 18px}" +
      "button.ghost{min-height:46px;border:1px solid var(--line);border-radius:12px;background:transparent;" +
      "color:var(--text);font:inherit;font-weight:600;padding:8px 14px}" +
      "#grind-now{font-weight:700;margin:0 0 6px}#grind-why{margin:0 0 8px}#grind-why.bad{color:var(--bad)}" +
      "#grind .actions{margin:0 0 12px}#grind .tabs{margin-bottom:0}" +
      "button:disabled{opacity:.5}#note{font-size:14px;color:var(--muted);flex:1;min-width:120px}" +
      "#note.bad{color:var(--bad)}[hidden]{display:none!important}";

    const pair = function (kind, title, low, high, lowName, highName) {
      return "<div class=\"pair\">" +
        "<input type=\"number\" id=\"" + kind + "-" + low + "\" inputmode=\"decimal\" step=\"any\" aria-label=\"" + title + ", " + lowName + "\">" +
        "<span>to</span>" +
        "<input type=\"number\" id=\"" + kind + "-" + high + "\" inputmode=\"decimal\" step=\"any\" aria-label=\"" + title + ", " + highName + "\">" +
        "<span class=\"u\" data-unit=\"" + kind + "\"></span></div>";
    };
    const part = function (kind, title) {
      return "<label class=\"switch\"><input type=\"checkbox\" id=\"" + kind + "-on\">" + title + "</label>" +
        pair(kind, title, "min", "max", "lowest that passes", "highest that passes") +
        pair(kind, title, "idealMin", "idealMax", "ideal from", "ideal to");
    };

    const script =
      "(function(){" +
      "var params=new URLSearchParams(location.search);" +
      "var embedded=params.get('embed')==='1';" +
      "var view=params.get('view')||'main';" +
      "var shotId=params.get('shotId')||'';var profileId=params.get('profileId')||'';" +
      "var info=null;var editing='profile';" +
      "var KINDS=['time','flow'];var FIELDS=['min','max','idealMin','idealMax'];" +
      "function $(id){return document.getElementById(id);}" +
      "function post(message){try{window.parent.postMessage(message,'*');}catch(error){}}" +
      // The card is held to the frame's height and scrolls inside it, so the
      // height asked for is that of its whole content: the skin then grows the
      // dialog as far as it allows.
      "function size(){var card=$('card');var rect=card.getBoundingClientRect();" +
      "post({type:'streamline:size',width:Math.ceil(rect.width)," +
      "height:Math.max(Math.ceil(rect.height),card.scrollHeight)});}" +
      "function note(text,bad){$('note').textContent=text||'';$('note').className=bad?'bad':'';}" +
      "function api(path,body){var init={};" +
      "if(body!==undefined){init.method='POST';init.headers={'Content-Type':'application/json'};" +
      "init.body=JSON.stringify(body);}" +
      "return fetch(path,init).then(function(response){return response.text().then(function(text){" +
      "var data=null;try{data=text?JSON.parse(text):null;}catch(error){}" +
      "if(!response.ok)throw new Error((data&&data.error)||('HTTP '+response.status));" +
      "return data;});});}" +
      // The result box.
      "function paintVerdict(verdict,phase){" +
      "var head=$('headline');var lines=$('lines');var advice=$('advice');" +
      "lines.textContent='';advice.textContent='';advice.className='';" +
      "if(phase==='running'||phase==='waiting'){head.textContent='Checking\\u2026';head.className='skipped';" +
      "$('shot-of').textContent='A shot is being pulled.';return;}" +
      "if(!verdict){head.textContent='No shot yet';head.className='skipped';" +
      "$('shot-of').textContent='The next espresso will be checked.';return;}" +
      "head.textContent=verdict.headline;head.className=verdict.result;" +
      "$('shot-of').textContent=(verdict.profile||'No profile name')+" +
      "(verdict.ownLimits?' \\u00b7 its own limits':' \\u00b7 default limits');" +
      "(verdict.lines||[]).forEach(function(text){var item=document.createElement('li');" +
      "item.textContent=text;lines.appendChild(item);});" +
      "if(verdict.adviceText){advice.textContent=verdict.adviceText;" +
      "advice.className=verdict.advice==='none'?'':'act';}}" +
      // The limits form.
      "function fill(rule){KINDS.forEach(function(kind){" +
      "$(kind+'-on').checked=!!rule[kind].on;" +
      "FIELDS.forEach(function(field){var value=rule[kind][field];" +
      "$(kind+'-'+field).value=(value===null||value===undefined)?'':value;});});}" +
      "function read(){var rule={};KINDS.forEach(function(kind){rule[kind]={on:$(kind+'-on').checked};" +
      "FIELDS.forEach(function(field){var raw=$(kind+'-'+field).value.trim();" +
      "rule[kind][field]=raw===''?null:Number(raw);});});return rule;}" +
      "function paintForm(){if(!info)return;" +
      "var hasProfile=!!info.profile;if(!hasProfile)editing='default';" +
      "$('tab-profile').hidden=!hasProfile;" +
      "$('tab-profile').textContent='Profile: '+(info.profile||'');" +
      "$('tab-profile').setAttribute('aria-pressed',editing==='profile'?'true':'false');" +
      "$('tab-default').setAttribute('aria-pressed',editing==='default'?'true':'false');" +
      "fill(editing==='profile'?info.rule:info.default);" +
      "$('which').textContent=editing==='default'" +
      "?'The default limits, used by every profile that has none of its own.'" +
      ":(info.own?'This profile has its own limits.':'This profile uses the default limits. Save to give it its own.');" +
      "$('remove').hidden=!(editing==='profile'&&info.own);" +
      "var units=document.querySelectorAll('[data-unit]');" +
      "for(var i=0;i<units.length;i++){units[i].textContent=" +
      "units[i].getAttribute('data-unit')==='time'?'s':info.flowUnit;}" +
      "size();}" +
      "function loadRules(){var query=profileId?('?profileId='+encodeURIComponent(profileId)):" +
      "(info&&info.profile?('?profile='+encodeURIComponent(info.profile)):'');" +
      "return api('rules'+query).then(function(body){info=body;paintForm();});}" +
      "$('tab-profile').addEventListener('click',function(){editing='profile';note('');paintForm();});" +
      "$('tab-default').addEventListener('click',function(){editing='default';note('');paintForm();});" +
      "$('save').addEventListener('click',function(){if(!info)return;" +
      "var body={profile:editing==='profile'?info.profile:null,rule:read()};" +
      "$('save').disabled=true;note('Saving\\u2026');" +
      "api('rules',body).then(function(answer){info=answer;paintForm();note('Saved');})" +
      ".catch(function(error){note(error.message||'Could not save',true);})" +
      ".then(function(){$('save').disabled=false;size();});});" +
      "$('remove').addEventListener('click',function(){if(!info||!info.profile)return;" +
      "note('Removing\\u2026');" +
      "api('rules',{profile:info.profile,rule:null}).then(function(answer){info=answer;paintForm();" +
      "note('This profile now uses the default limits');})" +
      ".catch(function(error){note(error.message||'Could not remove',true);}).then(size);});" +
      "$('close').addEventListener('click',function(){" +
      "if(embedded){post({type:'streamline:close'});return;}" +
      "var raw=params.get('returnTo');var target=null;" +
      "if(raw){try{var url=new URL(raw,location.href);" +
      "if(url.protocol==='http:'||url.protocol==='https:')target=url.href;}catch(error){}}" +
      "location.assign(target||'/');});" +
      "window.addEventListener('resize',size);" +
      // The grinder box. Only the main view is about the last shot; the limits
      // view only chooses the mode of the profile that was picked.
      "var MODES={off:'Advice only. The grinder is never changed.'," +
      "ask:'After a shot, the dashboard shows the new number. Tap it to set the grinder.'};" +
      "function autoText(state){return 'After '+state.agree+(state.agree===1?' shot':' shots in a row')+" +
      "' with the same advice, the grinder is set by itself, at most '+state.reach+' from the number you last set.';}" +
      "function sizeText(state){var sizing=state.sizing;if(!sizing||state.mode==='off')return '';" +
      "return ' Each change is sized from your stored shots, at most '+sizing.most+' at a time. '+" +
      "(sizing.changes?'So far, one number on the dial has been worth about '+sizing.perNumber+' s of shot time.'" +
      ":'It starts from a guess of '+sizing.perNumber+' s of shot time for one number on the dial, " +
      "and corrects that as you pull shots.');}" +
      "var grindBusy=false;var offered=null;" +
      "function showIf(id,on,text){$(id).hidden=!on;if(on&&text)$(id).textContent=text;}" +
      "function paintGrind(state){" +
      "$('grind').hidden=view==='shot'||!state.profile;" +
      "var main=view==='main';var now=state.grinder;var noted=main&&state.note;" +
      "$('grind-now').textContent=!now?state.problem:state.sending||now.setting===null?'The grinder is moving\u2026'" +
      ":'The grinder is at '+now.setting+' ('+now.min+' to '+now.max+')';" +
      "var why=state.paused||(noted&&state.note.text)||state.hint||'';" +
      "$('grind-why').textContent=why;$('grind-why').hidden=!why;$('grind-why').className=state.paused?'bad':'';" +
      "offered=noted&&state.note.kind==='offer'&&!state.paused?state.note.to:null;" +
      "showIf('grind-apply',offered!==null,'Set the grinder to '+offered);" +
      "showIf('grind-undo',main&&!!state.undo,state.undo?'Back to '+state.undo.to:'');" +
      "showIf('grind-resume',!!state.paused);showIf('grind-use',state.otherGrinder);" +
      "['off','ask','auto'].forEach(function(mode){" +
      "$('mode-'+mode).setAttribute('aria-pressed',state.mode===mode?'true':'false');});" +
      "$('mode-hint').textContent=(state.mode==='auto'?autoText(state):MODES[state.mode])+sizeText(state);" +
      "size();}" +
      // The last shot goes first: a page left open must not show one shot's
      // verdict next to what another one led to.
      "var shown='';function refreshLast(){if(view!=='main')return Promise.resolve();" +
      "return api('state').then(function(state){var now=JSON.stringify([state.last,state.phase]);" +
      "if(now!==shown){shown=now;paintVerdict(state.last,state.phase);}});}" +
      "function refreshGrind(){if(grindBusy||!info||view==='shot')return Promise.resolve();" +
      "return refreshLast().then(function(){" +
      "return api('grind'+(info.profile?'?profile='+encodeURIComponent(info.profile):''));})" +
      ".then(function(state){if(!grindBusy)paintGrind(state);}).catch(function(){});}" +
      "function doGrind(body){if(grindBusy)return;grindBusy=true;note('');" +
      "api('grind',body).then(function(state){grindBusy=false;paintGrind(state);})" +
      ".catch(function(error){grindBusy=false;note(error.message||'That did not work',true);" +
      "return refreshGrind();}).then(size);}" +
      "['off','ask','auto'].forEach(function(mode){$('mode-'+mode).addEventListener('click',function(){" +
      "if(info&&info.profile)doGrind({mode:mode,profile:info.profile});});});" +
      "$('grind-apply').addEventListener('click',function(){if(offered!==null)doGrind({apply:offered});});" +
      "$('grind-undo').addEventListener('click',function(){doGrind({undo:true});});" +
      "$('grind-resume').addEventListener('click',function(){doGrind({resume:true});});" +
      "$('grind-use').addEventListener('click',function(){doGrind({useGrinder:true});});" +
      // What to show first depends on how the page was opened.
      "function start(){" +
      "if(view==='limits'){$('result').hidden=true;$('title').textContent='Shot check limits';" +
      "return loadRules();}" +
      "if(view==='shot'&&shotId){$('result-title').textContent='This shot';" +
      "return api('check?shotId='+encodeURIComponent(shotId)).then(function(verdict){" +
      "paintVerdict(verdict,'result');info={profile:verdict.profile};return loadRules();});}" +
      "return api('state').then(function(state){paintVerdict(state.last,state.phase);" +
      "info={profile:state.profile};return loadRules();});}" +
      "post({type:'streamline:ready'});size();" +
      "start().catch(function(error){if(!info||!info.rule)$('save').disabled=true;" +
      "note(error.message||'Could not load',true);}).then(refreshGrind).then(size);" +
      "setInterval(refreshGrind,2000);" +
      "})();";

    return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<title>Shot check</title><style>" + css + "</style></head><body>" +
      "<div id=\"card\">" +
      "<h1 id=\"title\">Shot check</h1>" +
      "<div class=\"box\" id=\"result\"><h2 id=\"result-title\">Last shot</h2>" +
      "<p class=\"sub\" id=\"shot-of\"></p>" +
      "<p id=\"headline\"></p><ul id=\"lines\"></ul><p id=\"advice\"></p></div>" +
      "<div class=\"box\" id=\"grind\" hidden><h2>Grinder</h2>" +
      "<p id=\"grind-now\"></p><p id=\"grind-why\" hidden></p>" +
      "<div class=\"actions\">" +
      "<button type=\"button\" class=\"go\" id=\"grind-apply\" hidden></button>" +
      "<button type=\"button\" class=\"ghost\" id=\"grind-undo\" hidden></button>" +
      "<button type=\"button\" class=\"go\" id=\"grind-resume\" hidden>Resume grind changes</button>" +
      "<button type=\"button\" class=\"ghost\" id=\"grind-use\" hidden>Use this grinder</button></div>" +
      "<div class=\"tabs\">" +
      "<button type=\"button\" class=\"tab\" id=\"mode-off\" aria-pressed=\"true\">Advice only</button>" +
      "<button type=\"button\" class=\"tab\" id=\"mode-ask\" aria-pressed=\"false\">Tap to apply</button>" +
      "<button type=\"button\" class=\"tab\" id=\"mode-auto\" aria-pressed=\"false\">Automatic</button></div>" +
      "<p class=\"hint\" id=\"mode-hint\"></p></div>" +
      "<div class=\"box\"><h2>Limits</h2>" +
      "<div class=\"tabs\"><button type=\"button\" class=\"tab\" id=\"tab-profile\" aria-pressed=\"true\" hidden></button>" +
      "<button type=\"button\" class=\"tab\" id=\"tab-default\" aria-pressed=\"false\">All other profiles</button></div>" +
      "<p class=\"hint\" id=\"which\"></p>" +
      "<div class=\"grid\"><span></span><span class=\"head\">Passes from</span>" +
      "<span class=\"head\">Ideal from</span>" +
      part("time", "Shot time") +
      part("flow", "Ending flow") +
      "</div>" +
      "<p class=\"hint\">Tick a row to check it. Outside Passes, the shot fails. Inside Passes but outside " +
      "Ideal, it passes with grind advice (too quick: grind finer). Leave Ideal empty for no advice.</p>" +
      "<div class=\"actions\"><button type=\"button\" class=\"go\" id=\"save\">Save</button>" +
      "<button type=\"button\" class=\"ghost\" id=\"remove\" hidden>Use the default</button>" +
      "<button type=\"button\" class=\"ghost\" id=\"close\">Close</button>" +
      "<span id=\"note\" role=\"status\"></span></div>" +
      "</div></div>" +
      "<script>" + script + "<\/script></body></html>";
  }

  // --- The plugin ------------------------------------------------------------

  return {
    id: ID,
    version: VERSION,

    onLoad(given) {
      readSettings(given);
      // Limits and the last result come from storage; neither blocks the load.
      loadRules().then(function (loaded) {
        if (!loaded) log("storage did not answer at load; limits are read again on first use");
      });
      loadGrind();
      storageRead(LAST_KEY).then(function (stored) {
        // Only if nothing newer arrived while the read was out.
        if (stored && typeof stored === "object" && typeof stored.result === "string" &&
            Array.isArray(stored.lines) && phase === "none" && !last) {
          last = stored;
          phase = "result";
          changed();
        }
      });
      log("loaded (" + VERSION + ")");
    },

    onUnload() {
      unloaded = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      for (const waiting of pendingReads.values()) {
        for (const entry of waiting.splice(0)) {
          clearTimeout(entry.timer);
          entry.resolve(undefined);
        }
      }
      for (const entry of pendingWrites.splice(0)) {
        clearTimeout(entry.timer);
        entry.reject(new Error("The plugin was unloaded."));
      }
    },

    onEvent(event) {
      if (!event || typeof event.name !== "string") return;
      const payload = event.payload;
      switch (event.name) {
        case "stateUpdate":
          onMachineState(payload);
          break;
        case "shotStored":
          onShotStored(payload);
          break;
        case "workflowUpdated": {
          const title = cleanTitle(payload && payload.profile && payload.profile.title);
          if (title !== currentProfile) currentProfile = title;
          liveRecipe = recipeOf(payload);
          withdrawStaleOffer();
          break;
        }
        case "storageRead": {
          const waiting = payload ? pendingReads.get(payload.key) : null;
          const entry = waiting && waiting.shift();
          if (entry) {
            clearTimeout(entry.timer);
            entry.resolve(payload.value === undefined ? null : payload.value);
          }
          break;
        }
        case "storageWrite": {
          const entry = pendingWrites.shift();
          if (entry) {
            clearTimeout(entry.timer);
            entry.resolve();
          }
          break;
        }
        default:
          break;
      }
    },

    async __httpRequestHandler(request) {
      let answer;
      try {
        if (request.endpoint === "skin") answer = json(200, skinAnswer());
        else if (request.endpoint === "state") answer = json(200, stateAnswer());
        else if (request.endpoint === "ui") answer = handleUi(request);
        else if (request.endpoint === "rules") answer = await handleRules(request);
        else if (request.endpoint === "check") answer = await handleCheck(request);
        else if (request.endpoint === "grind") answer = await handleGrind(request);
        else answer = json(404, { error: "Unknown endpoint" });
      } catch (error) {
        log("request failed: " + ((error && error.message) || error));
        answer = json(500, { error: "Shot check hit an error." });
      }
      answer.requestId = request.requestId;
      return answer;
    }
  };
}
