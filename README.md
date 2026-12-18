# Shot check plugin for Decaid

A [Decaid](https://github.com/decentespresso/decaid) plugin that checks every
espresso against limits you set, says whether the grind should change, and can
set a motorised grinder to match.

After each shot it answers two questions:

1. **Did the shot pass?** By shot time, by the flow at the end of the shot, or
   both.
2. **If it passed, does the grind need adjusting?** Finer, coarser, or no
   change.

Limits can be different for each profile. Out of the box it only gives advice:
[changing the grinder](#changing-the-grinder) is switched on per profile.

> **Early version (0.3.0).** Developed against a simulated machine and
> simulated grinders. On a real machine with a real grinder, checking shots and
> **Tap to apply** are reported to work; **Automatic** has not been confirmed
> there yet, and [sized changes](#how-far-a-change-goes), new in this version,
> have not run on a real grinder at all. See [Verified](#verified).

## What staff see

On the [Streamline](https://github.com/decentespresso/streamline-js) dashboard,
the result is added to the info row, next to Water, Steam, Tank, Clock and
Weight:

| Row shows | Meaning |
|---|---|
| **Shot PASS** 28 s · **Grind** No change | Passed, inside the ideal range |
| **Shot PASS** 20.3 s · **Grind** Finer | Passed, but quicker than ideal |
| **Shot PASS** 36.3 s · **Grind** Coarser | Passed, but slower than ideal |
| **Shot FAIL** 7.3 s · **Grind** Finer | Outside the limits (the label turns red) |
| **Tap to set** 18 → 17.8 | Tap it to set the grinder to the new number |
| **Grind** Finer 1 of 2 | Automatic: one more shot like this and the grinder is set |
| **Grind** Setting 17.8 | The grinder is moving |
| **Grind set** 18 → 17.8 | Done |
| **Grind paused** Finer | A change went wrong (red). Tap for the reason |
| **Shot check** Checking… | A shot is being pulled |
| **Shot check** Not checked | The shot was too short to judge, or ended in an error |

Tapping the result opens a page with the reason in words, for example "Shot
time 7.3 s: too short (limit 18 to 40 s). Grind finer.", and the limits for
the profile in use.

Nothing pops up by itself: the skin only opens a plugin's page when someone
taps.

## Setting the limits

Open the page in any of these ways:

- tap the result in the info row;
- long-press a profile in the profile selector and choose **Shot check
  limits**;
- **Settings → Extensions → Shot check → Open**.

For each of **Shot time** and **Ending flow** you set:

- a tick, to check it at all;
- **Passes from … to …**: outside this range the shot fails;
- **Ideal from … to …**: inside Passes but outside Ideal, the shot passes with
  grind advice. Leave both boxes empty for no advice.

**Profile: _name_** saves limits for that profile only. **All other
profiles** sets the default, used by every profile that has no limits of its
own. Out of the box the default is shot time 18 to 40 s, ideal 25 to 32 s, with
ending flow switched off.

Limits are stored on the tablet they were set on, under the profile's title.
They are not shared between machines, and a profile that is renamed goes back
to the default limits.

## How a shot is judged

- **Shot time** runs from the first moment of preinfusion to the end of the
  shot. The time the machine spends getting ready before water flows is not
  counted.
- **Ending flow** is the average flow over the last 3 seconds before the shot
  stopped (the length is a setting).
- **Grind advice** follows from which side of ideal the shot fell:

  | | Advice |
  |---|---|
  | Shot quicker than ideal, or ending flow faster than ideal | Grind finer |
  | Shot slower than ideal, or ending flow slower than ideal | Grind coarser |
  | Time and flow point in opposite directions | Check the dose and the puck first |

Not judged: shots shorter than 5 seconds (a setting), shots that ended with a
machine error or a lost connection, and shots that Decaid imports or restores
from a backup.

The result is also saved with the shot (`annotations.extras.shotCheck`), so it
stays with the shot in exports.

## Changing the grinder

This needs a grinder that Decaid can set, such as one driven by the
[ZD-19 grind motor plugin](https://github.com/jabclaw1-gif/zd19-grind-motor)
or the
[xBloom grinder plugin](https://github.com/jabclaw1-gif/xbloom-grinder-plugin).

1. Connect the grinder in Decaid and finish its own setup, so that it reports a
   number.
2. In Streamline, under **Settings → Connections → Grinder**, switch on
   **Follow Grinder**. The Grind tile, and the number remembered for the
   profile, then follow each change. Without it nothing more is sent after the
   first change, because the shots are recorded with the wrong number.
3. Check the settings that depend on the grinder: **Higher numbers are
   coarser**, and the starting guess under
   [How far a change goes](#how-far-a-change-goes).
4. Open the Shot check page and choose for the profile in use:

| Choice | What happens |
|---|---|
| **Advice only** (the default) | The grinder is never changed |
| **Tap to apply** | After a shot, the dashboard offers the new number. A tap sets it |
| **Automatic** | The grinder is set by itself, within the limits below |

Start with **Tap to apply**, and move one profile to **Automatic** once the
suggestions have been right for a while.

**Automatic** only changes the grinder when all of this is true:

- Two shots in a row, with the same profile, beans and grind, gave the same
  advice.
- Both were stopped by Decaid, at the target weight or the target volume. A
  shot stopped by hand, or by the end of the profile, says little about the
  grind. A machine that stops at the weight by itself, such as the Bengle, is
  recorded as ending its own shots; switch on **Automatic: count every shot**
  for it.
- The new number is at most 1 from the number a person last chose. A sized
  change that would go further goes as far as that by itself, and from there
  it offers the change for a tap instead.

The numbers 2 and 1 are settings. After every change the count starts again.

**Always**, also for a tap:

- Only the grinder that was connected when the first profile was switched on is
  set. If another one is connected, the page offers **Use this grinder**.
- Nothing is sent if the profile, the beans or the grind changed after the
  shot, while a shot is being pulled, or past the lowest or highest number the
  grinder allows.
- If a change is refused, the grinder reports a problem, or it has not arrived
  within a minute, all changes are paused until someone taps **Resume grind
  changes** on the page. A restart does not clear the pause.

The page shows the last change with a button to go back, and each change is
saved with the shot that led to it.

> **Do not grind while the number is changing.** Decaid cannot tell when a
> grinder like the ZD-19 is running. A change is sent a few seconds after the
> shot ends, so a dose ground at that moment is partly the old grind and partly
> the new one. Wait until the row says **Grind set**.

### How far a change goes

Unless **Size each grind change from your shots** is switched off, a change is
not a fixed step. Its size comes from the shots Decaid has stored for the
profile:

- **The time to aim for** is the middle of the ideal range for the shot time,
  or the middle of Passes if there is no ideal range.
- **What a number on the dial is worth** starts as a guess: 2.4 s of shot time
  for one whole number, which was measured on a WPM ZD-19SG+. Set it for
  another grinder. It is then corrected from pairs of shots of the same beans,
  pulled within half a day of each other at different numbers, and stays
  between a third of the guess and three times the guess.
- **Where the right number is** comes from up to 8 shots of the same beans and
  profile from the last 3 days. Each shot says its own number, moved by how far
  its time was off, and the newest counts most. Shots pulled at one number vary
  by a couple of seconds, so a single shot does not decide alone.
- **No change is larger than 1.5** on the dial (a setting), measured from where
  the grinder is, and none passes the lowest or highest number the grinder
  allows. A change is never less than one step of the grinder.

A stored shot counts only if Shot check judged it and saved its result (so
**Save the result with the shot** must be on), it was stopped at the target
weight or volume (or **Automatic: count every shot** is on), its grind is a
number on this grinder's dial, and its time is between half and twice the time
aimed for.

A change is one step, as set in **Grind change per step**, when sizing is
switched off, when results are not saved with the shots, when only the ending
flow asks for the change, when the shot just pulled was not stopped at the
target weight or volume, or when Decaid does not list its shots in time.

What to expect: sizing reaches the right number in a few shots where single
steps take many. It does not make shots more alike. If shots at one number
vary by 2 s either way and the ideal range is 4 s wide, about one shot in
three falls outside the range at the best possible number, and each of those
nudges the grinder a little.

## Plugin settings

In Decaid: **Settings → Plugins → Shot check**.

| Setting | Default | What it does |
|---|---|---|
| Show the result in the info row | on | Adds the result to the dashboard's info row. Only one plugin can change that row. |
| Show a button in the top bar | off | A Shot check button with the last result. The skin draws only one plugin button there, so leave it off if a grinder plugin uses it. |
| Flow to check | Machine (ml/s) | Machine flow is always there. Scale flow (g/s) needs a scale on every shot; without one only the time is checked. |
| Ending flow: seconds averaged | 3 | 0.5 to 10 |
| Ignore shots shorter than | 5 s | 0 to 30 |
| Save the result with the shot | on | Writes the result, and any grind change, into the shot's record |
| Grind change per step | 0.2 | How far one change moves the dial when changes are not sized, 0.05 to 10. Never less than the grinder's own step |
| Size each grind change from your shots | on | See [How far a change goes](#how-far-a-change-goes). Off: every change is one step |
| Sized changes: starting guess (seconds per number) | 2.4 | Seconds of shot time that one whole number on the dial is worth, 0.1 to 60. Corrected from your shots |
| Sized changes: largest single change | 1.5 | In numbers on the dial, 0.05 to 20. Never less than the grinder's own step |
| Automatic: shots in a row that must agree | 2 | 1 to 5 |
| Automatic: furthest from the number you set | 1 | 0 to 20 |
| Automatic: count every shot | off | On: shots stopped by hand or by the profile count too |
| Higher numbers are coarser | on | Switch off if a higher number on the dial is a finer grind |

## Install on a tablet

In Decaid, open **Settings → Plugins**, choose **Install plugin → GitHub
Release**, and enter:

```
jabclaw1-gif/shot-check-plugin
```

Decaid then checks this repository for new releases and offers updates.

The plugin needs Decaid 0.9.2 or newer, and a Streamline version with plugin
surfaces and the row-style shot strip (tested with 0.2.41). On an older
Streamline the plugin still judges shots and saves the result with each shot,
but the info row may not change.

It works alongside the grinder plugins named above: they use different parts of
the dashboard.

## Tests

```bash
node scripts/check.mjs
```

```bash
node scripts/test.mjs
```

Both run offline: no Decaid, no machine, no dependencies. The first validates
the manifest and checks that `plugin.js` parses. The second loads the plugin
against a fake Decaid and covers a shot from start to result, every side of
the time and flow limits, the grind advice, shots that are not judged, shots
that were not just pulled, limits per profile, what is refused, storage
failures, the page's headers, and every rule for changing the grinder. GitHub
runs both on every push and before every release.

With the [grind motor project](https://github.com/jabclaw1-gif/zd19-grind-motor)
next to this one (or its folder in `GRIND_MOTOR_DIR`) and a C++ compiler, a
third test runs this plugin together with that plugin and the motor's own
control code, turning a simulated grinder, including a jam:

```bash
node scripts/test-with-motor.mjs
```

## Verified

- **In Decaid's simulator**, with a simulated machine and scale: shots of 6 to
  36 seconds were judged, shown, and saved with the shot; limits were set per
  profile from the page; time and ending flow were checked together.
- **In the Streamline skin (0.2.41)** served against that simulator: the info
  row, the page as an overlay in light and dark, and saving limits. The skin's
  own parser accepts every surface the plugin sends.
- **Changing the grinder, in Decaid 0.9.5 on a Mac with Streamline 0.2.44**, a
  simulated machine and scale, and a stand-in grinder: the tap on the
  dashboard, automatic changes after shots stopped by weight and by volume, a
  shot stopped by hand that did not count, going back, a jam that paused it,
  resuming, a restart of Decaid between two shots, and Follow Grinder updating
  the tile.
- **With the grind motor's own plugin and control code** turning a simulated
  grinder: `scripts/test-with-motor.mjs`.
- **On a real machine with the ZD-19 grind motor** (0.2.0, as reported by its
  owner): shots were judged and shown, and **Tap to apply** set the grinder.
  **Automatic** did not. Decaid stores a shot it stopped while the machine is
  still ending it, and 0.2.0 took that for a shot still being pulled, so it
  held the change back with "Wait until the shot has finished". 0.2.1 fixes
  that, and the tests now report a shot in the order a real machine does.
- **Sized changes (0.3.0):** in the offline tests only, against a fake Decaid
  with made-up shots, and with the motor's own control code turning a
  simulated grinder by 1.5 in one go. The rule was chosen by simulation on
  figures from 20 shots of one coffee on one day on a WPM ZD-19SG+: about
  2.4 s of shot time for one number on the dial, a higher number being
  coarser, and shots at one number varying by about 2 s either way. How
  Decaid lists its stored shots was read from the source of Decaid 0.9.5, whose
  own Visualizer plugin reads the same list.
- **Not yet verified:** automatic changes on a real machine with 0.2.1 or
  later; sized changes in Decaid itself and on a real grinder, including how
  long the motor takes for a change of 1.5. The long-press menu entries were
  checked against the skin's parser and by opening their pages directly, not
  by long-pressing in the skin.

## Repository layout

| Path | What it is |
|---|---|
| `shot-check.reaplugin/manifest.json` | Plugin metadata, permissions, settings and endpoints |
| `shot-check.reaplugin/plugin.js` | The plugin, including its page |
| `scripts/check.mjs` | Validates the manifest and checks `plugin.js` parses |
| `scripts/test.mjs` | The offline tests; also runs `test-grind.mjs` |
| `scripts/test-grind.mjs` | The tests for changing the grinder |
| `scripts/test-with-motor.mjs` | The test together with the grind motor project |
| `scripts/fake-decaid.mjs` | The fake Decaid, grinder and shots the tests use |
| `.github/workflows/check.yml` | Runs both checks on every push and pull request |
| `.github/workflows/release.yml` | Runs both checks, then builds and publishes a release |

## Releasing a new version

1. Change the version in `shot-check.reaplugin/manifest.json` and in
   `plugin.js` (`VERSION`), and commit to `main`. The check fails if the two
   differ.
2. On GitHub, open **Actions → Release → Run workflow** and run it on `main`.
   It creates the tag from the manifest version, zips the plugin folder and
   publishes it as the release's only `.zip`, which is what Decaid's installer
   requires.

## Licence

**GPL-3.0.** This program is free software: you can redistribute it and/or
modify it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or (at your
option) any later version. It is distributed in the hope that it will be
useful, but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. The full text is in
[LICENSE](LICENSE).
