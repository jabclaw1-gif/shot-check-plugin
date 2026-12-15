// Shot check: a Decaid plugin that judges every espresso against limits set
// per profile, by shot time and by the flow at the end of the shot, and says
// whether the grind should change.
//
// It reads the shot Decaid has stored, decides, and offers the result to the
// Streamline skin through that skin's plugin-surfaces protocol (the `skin`
// endpoint) and to its own page (the `ui` endpoint). It never touches the
// machine and never changes a profile.

function createPlugin(host) {
  const ID = "shot-check.reaplugin";
  const VERSION = "0.1.0";
  const API = "http://localhost:8080/api/v1";
  const RULES_KEY = "rules";
  const LAST_KEY = "last";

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
    saveToShot: true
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

  async function saveToShot(verdict) {
    if (!settings.saveToShot || !verdict.shotId || verdict.result === "skipped") return;
    const body = {
      annotations: {
        extras: {
          shotCheck: {
            version: 1,
            result: verdict.result,
            advice: verdict.advice,
            seconds: verdict.seconds,
            endFlow: verdict.endFlow,
            flowUnit: verdict.flowUnit,
            profile: verdict.profile
          }
        }
      }
    };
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
    try {
      if (!rulesLoaded) await loadRules();
      const shot = await getJson("/shots/" + encodeURIComponent(shotId));
      if (!recordedSinceStart(shot)) {
        log("shot " + shotId + " was not recorded by the espresso just pulled; left alone");
        return;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      const verdict = judge(shot);
      verdict.checkedAt = Date.now();
      showVerdict(verdict);
      log(verdict.headline + " " + shotId + " (" + verdict.lines.join(" ") + ")");
      await saveToShot(verdict);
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
    if (state === "espresso") {
      lastEspressoAt = Date.now();
      espressoStartedAt = lastEspressoAt;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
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
    const grindWords = { finer: "Finer", coarser: "Coarser", none: "No change", check: "Check" };
    const grind = last.advice
      ? {
          text: grindWords[last.advice],
          color: last.advice === "none" ? "ongoing" : "amber"
        }
      : null;
    const failed = last.result === "fail";
    let color = "ongoing";
    if (failed) color = "red";
    else if (last.advice && last.advice !== "none") color = "amber";
    let summary = last.headline + " \u00b7 " + value;
    if (last.advice && last.advice !== "none") {
      summary += " \u00b7 " + (last.advice === "check" ? "check" : "grind " + last.advice);
    }
    return {
      label: "Shot " + last.headline, text: value, color: color, grind: grind, summary: summary
    };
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
          label: "Grind", text: shown.grind.text, color: shown.grind.color, action: OPEN_MAIN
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
      "note(error.message||'Could not load',true);}).then(size);" +
      "})();";

    return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<title>Shot check</title><style>" + css + "</style></head><body>" +
      "<div id=\"card\">" +
      "<h1 id=\"title\">Shot check</h1>" +
      "<div class=\"box\" id=\"result\"><h2 id=\"result-title\">Last shot</h2>" +
      "<p class=\"sub\" id=\"shot-of\"></p>" +
      "<p id=\"headline\"></p><ul id=\"lines\"></ul><p id=\"advice\"></p></div>" +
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
