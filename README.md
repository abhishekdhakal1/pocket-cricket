# Pocket Cricket

A 2.5D cricket game for Android, played in portrait with one thumb. Chase a target against the computer, or play a friend 1v1 with a 4-letter room code.

Built with React, Vite, HTML5 Canvas, the Web Audio API, PeerJS and Capacitor.

## Game modes

| Mode | How it works |
| --- | --- |
| 2-Over Chase | Bat against the computer and chase its score. 3 wickets. |
| 5-Over Chase | The same, with a bigger target. 5 wickets. |
| 1v1 multiplayer | 2 or 5 overs each, swapping between batting and bowling after every over. |

To play 1v1, one player taps **Create room** and shares the code, and the other types it in and taps **Join**. Both need internet access. A player who loses connection has 60 seconds to return.

## Controls

**Batting**

1. Drag the round pad to aim. It stays set between balls.
2. Tap **GROUNDED** or **LOFTED** as the yellow ring closes on the white one. Not tapping leaves the ball.
3. **Run** decides whether your batters run. Set it before you hit the ball.

**Bowling**

1. Pick a delivery and a pace.
2. Drag the target on the pitch map.
3. Hold **HOLD TO BOWL** and let go in the green zone.

High contrast and a left-handed layout are in the settings menu. The controls also work with a keyboard.

## Get the APK

Every push to `main` builds a debug APK:

1. Open the [Actions tab](https://github.com/abhishekdhakal1/pocket-cricket/actions) and choose the latest **Build APK** run.
2. Download **app-debug** and unzip it.
3. Open `app-debug.apk` on your phone and allow installing unknown apps if asked.

If a new version won't install over an old one, uninstall the old one first. Builds from different machines are signed with different debug keys.

## Development

You need Node.js 20.19 or later in the 20.x line, or 22.12 or later.

```bash
npm ci
npm run dev
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the development server |
| `npm run build` | Builds the web app into `dist/` |
| `npm run lint` | Checks the code with oxlint |
| `npm run preview` | Serves the built app |

### Build the APK locally

You need JDK 17 and the Android SDK (API 34), with `ANDROID_HOME` set.

```bash
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

## Project structure

```text
src/
  App.jsx                    Game screen, scoreboard and results
  components/
    GameCanvas.jsx           Stadium, players, ball, camera and replays
    ControlsHUD.jsx          Batting and bowling controls
    LobbyModal.jsx           Menu and room codes
  engine/
    cricketPhysics.js        Ball flight, bounce, batting and dismissals
    fieldingAI.js            Fielders, catches, running and run-outs
    multiplayer.js           Match rules, computer bowler and 1v1 sync
    soundFX.js               Generated sound effects
  types/
    gameContract.js          Shared delivery and outcome shapes
android/                     Capacitor Android project
.github/workflows/           APK build
```

### Keeping multiplayer in sync

Each ball has a seed, created on the bowler's device and sent with the delivery. The physics must give the same result for the same seed on both phones, so `cricketPhysics.js` and `fieldingAI.js` must not use `Math.random`, `Date.now`, or functions such as `Math.sin` and `Math.pow`, whose precision varies between engines. The full rules are at the top of `cricketPhysics.js`.

## Known limitations

- 1v1 uses PeerJS's free public servers, and some mobile or office networks may block the connection.
- 1v1 trusts each player's app, so it suits games with friends rather than competitive play.
- Wides, no-balls, byes and stumpings are not included, and all batters are right-handed.
- Capacitor stays on version 6 because later versions need newer Node.js and Java versions than this project uses. `npm audit` reports issues in its command-line tool, which is not part of the app. Avoid `npm audit fix --force`, which upgrades only that tool and leaves the Capacitor versions mismatched.
- The APK is a debug build. Publishing on Google Play would need a signed release build and a newer Android target.
