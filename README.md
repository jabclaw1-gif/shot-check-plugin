# Shot check plugin for Decaid

A [Decaid](https://github.com/decentespresso/decaid) plugin that checks every
espresso against limits you set, and says whether the grind should change.

After each shot it answers two questions:

1. **Did the shot pass?** By shot time, by the flow at the end of the shot, or
   both.
2. **If it passed, does the grind need adjusting?** Finer, coarser, or no
   change.

Limits can be different for each profile.

> **First version (0.1.0).** Tested in Decaid's simulator with the Streamline
> skin, not yet on a real machine. See [Verified](#verified).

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

  The plugin gives a direction only. It does not suggest a grind number and
  never changes the grinder.

Not judged: shots shorter than 5 seconds (a setting), shots that ended with a
machine error or a lost connection, and shots that Decaid imports or restores
from a backup.

The result is also saved with the shot (`annotations.extras.shotCheck`), so it
stays with the shot in exports.

## Plugin settings

In Decaid: **Settings → Plugins → Shot check**.

| Setting | Default | What it does |
|---|---|---|
| Show the result in the info row | on | Adds the result to the dashboard's info row. Only one plugin can change that row. |
| Show a button in the top bar | off | A Shot check button with the last result. The skin draws only one plugin button there, so leave it off if a grinder plugin uses it. |
| Flow to check | Machine (ml/s) | Machine flow is always there. Scale flow (g/s) needs a scale on every shot; without one only the time is checked. |
| Ending flow: seconds averaged | 3 | 0.5 to 10 |
| Ignore shots shorter than | 5 s | 0 to 30 |
| Save the result with the shot | on | Writes the result into the shot's record |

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

It works alongside the
[xBloom grinder plugin](https://github.com/jabclaw1-gif/xbloom-grinder-plugin):
the two use different parts of the dashboard.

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
failures, and the page's headers. GitHub runs both on every push and before
every release.

## Verified

- **In Decaid's simulator**, with a simulated machine and scale: shots of 6 to
  36 seconds were judged, shown, and saved with the shot; limits were set per
  profile from the page; time and ending flow were checked together.
- **In the Streamline skin (0.2.41)** served against that simulator: the info
  row, the page as an overlay in light and dark, and saving limits. The skin's
  own parser accepts every surface the plugin sends.
- **Not yet verified:** on a real machine, and on the Decaid and Streamline
  versions installed on the cafe's tablets. The long-press menu entries were
  checked against the skin's parser and by opening their pages directly, not
  by long-pressing in the skin.

## Repository layout

| Path | What it is |
|---|---|
| `shot-check.reaplugin/manifest.json` | Plugin metadata, permissions, settings and endpoints |
| `shot-check.reaplugin/plugin.js` | The plugin, including its page |
| `scripts/check.mjs` | Validates the manifest and checks `plugin.js` parses |
| `scripts/test.mjs` | The offline tests |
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
