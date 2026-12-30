/**
 * App: owns the current session and turns its state into what is on screen.
 *
 * The session (engine/multiplayer.js) knows a ball's result immediately, but players should only
 * learn it by watching. `view` is the ball being shown: scores stay as they were before that ball
 * until GameCanvas reports the result, and the next ball waits until its playback has finished.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LogOut } from 'lucide-react';
import ControlsHUD from './components/ControlsHUD.jsx';
import GameCanvas from './components/GameCanvas.jsx';
import LobbyModal from './components/LobbyModal.jsx';
import {
  BALLS_PER_OVER,
  TIE,
  createMultiplayerSession,
  createSeed,
  createSoloSession,
  getTarget,
} from './engine/multiplayer.js';
import { soundFX } from './engine/soundFX.js';

const RUN_UP_MS = 1200;
const NEXT_BALL_DELAY_MS = 700;
const SETTINGS_KEY = 'pocket-cricket-settings';

const STYLES = `
.pc-app { display: flex; flex-direction: column; height: 100%; padding-top: env(safe-area-inset-top, 0px); }
.pc-stage { position: relative; flex: 1; min-height: 0; }
.pc-score {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  align-items: stretch;
  gap: 8px;
  max-width: calc(100% - 124px);
}
.pc-score button {
  display: grid;
  place-items: center;
  flex: none;
  width: 44px;
  min-height: 44px;
  padding: 0;
  border: 2px solid rgba(255, 255, 255, 0.6);
  border-radius: 12px;
  background: rgba(8, 22, 14, 0.88);
  color: #fff;
  touch-action: manipulation;
}
.pc-score dl {
  display: grid;
  grid-template-columns: auto auto auto;
  column-gap: 8px;
  margin: 0;
  padding: 6px 10px;
  border-radius: 12px;
  background: rgba(8, 22, 14, 0.88);
  color: #fff;
  font: 700 14px/1.3 system-ui, sans-serif;
  white-space: nowrap;
}
.pc-score dl > div { display: contents; }
.pc-score dt, .pc-score dd { margin: 0; }
.pc-score .pc-batting { color: #ffd23f; }
.pc-score small { font-size: 12px; font-weight: 500; }
.pc-app :focus-visible, .pc-dialog :focus-visible { outline: 3px solid #ffd23f; outline-offset: 2px; }
.pc-dialog {
  box-sizing: border-box;
  width: min(340px, calc(100vw - 32px));
  padding: 22px;
  border: 2px solid #3f6d57;
  border-radius: 20px;
  background: #0b1d13;
  color: #f4f8f5;
  font: 600 16px/1.4 system-ui, sans-serif;
  text-align: center;
}
.pc-dialog::backdrop { background: rgba(3, 12, 7, 0.6); }
.pc-dialog h2 { margin: 0 0 6px; font-size: 28px; }
.pc-dialog p { margin: 0 0 16px; color: #c3d6ca; }
.pc-dialog-row { display: flex; gap: 10px; }
.pc-dialog button {
  flex: 1;
  min-height: 48px;
  border: 2px solid #3f6d57;
  border-radius: 12px;
  background: #17382a;
  color: inherit;
  font: inherit;
  touch-action: manipulation;
}
.pc-dialog button.pc-main { border-color: #ffd23f; background: #ffd23f; color: #1d1600; }
.pc-dialog button:disabled { opacity: 0.55; }
`;

const loadSettings = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
};

const saveSettings = (settings) => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be full or blocked; the settings still apply until the app closes.
  }
};

const NO_SUBSCRIPTION = () => () => {};
const NO_STATE = () => null;

const useSessionState = (session) =>
  useSyncExternalStore(session?.subscribe ?? NO_SUBSCRIPTION, session?.getState ?? NO_STATE);

const useIsPageVisible = () =>
  useSyncExternalStore(
    (listener) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
    () => !document.hidden,
  );

/** Shows the session's balls one at a time and keeps results hidden until they are seen. */
const useBallView = (session, state) => {
  const [view, setView] = useState(null);
  const isVisible = useIsPageVisible();
  const lastShown = useRef(null);
  const { ball, lastBall, match, side } = state ?? {};

  useEffect(() => {
    if (view) {
      if (view.outcome) return;
      if (lastBall?.key === view.key) {
        setView({ ...view, outcome: lastBall.outcome, movements: lastBall.movements });
      } else if (ball?.key !== view.key) {
        // The ball was withdrawn while recovering from a desync, or the match was replaced.
        setView(null);
      }
      return;
    }
    // Wait for the player to be looking, or the ball would be bowled at an empty screen.
    if (!ball || !isVisible || lastShown.current === ball.key) return;
    lastShown.current = ball.key;
    setView({
      key: ball.key,
      delivery: ball.delivery,
      startedAt: performance.now() + RUN_UP_MS,
      isBatting: match.batting === side,
      matchBefore: match,
      outcome: null,
      movements: null,
      isResultShown: false,
    });
  }, [view, ball, lastBall, match, side, isVisible]);

  const isIdle = session !== null && view === null && !ball && match?.winner === null;
  useEffect(() => {
    if (!isIdle || !isVisible) return undefined;
    const timer = setTimeout(() => session.requestBall(), NEXT_BALL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isIdle, isVisible, session, match?.seq, match?.id]);

  const showResult = useCallback(
    () => setView((current) => current && { ...current, isResultShown: true }),
    [],
  );
  const finish = useCallback(() => setView(null), []);
  return { view, showResult, finish };
};

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const formatOvers = (balls) => `${Math.floor(balls / BALLS_PER_OVER)}.${balls % BALLS_PER_OVER}`;

const describeTurn = (match, side) => {
  if (match.winner !== null) return 'Match over';
  const isBatting = match.batting === side;
  const target = getTarget(match);
  if (target === null) return isBatting ? "You're batting" : "You're bowling";
  const batting = match.sides[match.batting];
  const need = target - batting.runs;
  const left = match.overs * BALLS_PER_OVER - batting.balls;
  return `${isBatting ? 'You need' : 'They need'} ${need} off ${plural(left, 'ball')}`;
};

const describeConnection = (state, isSolo) => {
  if (isSolo) return '';
  if (state.status === 'reconnecting') return 'Connection lost. Reconnecting…';
  if (state.status === 'closed') return state.error ?? 'Disconnected';
  return state.latencyMs === null ? `Room ${state.code}` : `Room ${state.code} · ${state.latencyMs} ms`;
};

const describeHint = (match, side, view) => {
  if (view || match.winner !== null) return '';
  return match.batting === side ? 'Get ready to bat' : 'Set your target, then hold to bowl';
};

const describeResult = (match, side) => {
  const mine = match.sides[side].runs;
  const theirs = match.sides[1 - side].runs;
  if (match.winner === TIE) return { title: 'Match tied', detail: `Both sides made ${mine}.` };
  const margin = plural(Math.abs(mine - theirs), 'run');
  const isWin = match.winner === side;
  return {
    title: isWin ? 'You win!' : 'You lose',
    detail: `${mine} to ${theirs}, ${isWin ? 'ahead' : 'behind'} by ${margin}.`,
  };
};

const Dialog = ({ title, detail, onDismiss, children }) => {
  const element = useRef(null);
  useEffect(() => {
    const dialog = element.current;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={element}
      className="pc-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss?.();
      }}
    >
      <h2>{title}</h2>
      <p role="status">{detail}</p>
      <div className="pc-dialog-row">{children}</div>
    </dialog>
  );
};

const Scoreboard = ({ match, side, isSolo, onLeave }) => (
  <div className="pc-score">
    <button type="button" aria-label="Leave match" onClick={onLeave}>
      <LogOut size={20} aria-hidden="true" />
    </button>
    <dl>
      {[side, 1 - side].map((index) => {
        const { runs, wickets, balls } = match.sides[index];
        const isBatting = match.batting === index && match.winner === null;
        const isTargetOnly = isSolo && index !== side;
        return (
          <div key={index} className={isBatting ? 'pc-batting' : undefined}>
            <dt>{index === side ? 'You' : isSolo ? 'Target' : 'Them'}</dt>
            <dd>{isTargetOnly ? runs + 1 : `${runs}/${wickets}`}</dd>
            <dd>
              {!isTargetOnly && (
                <small>
                  {formatOvers(balls)}/{match.overs}
                </small>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  </div>
);

const Game = ({ session, state, settings, onSettingsChange, onExit }) => {
  const { view, showResult, finish } = useBallView(session, state);
  const [history, setHistory] = useState({ matchId: null, shots: [[], []] });
  const [target, setTarget] = useState(null);
  const [isLeaving, setIsLeaving] = useState(false);

  const { side, status, rematch } = state;
  const isSolo = status === 'solo';
  const match = view && !view.isResultShown ? view.matchBefore : state.match;
  const isBatting = view ? view.isBatting : match.batting === side;
  const battingSide = isBatting ? side : 1 - side;
  const isOver = !view && match.winner !== null;
  const hasOpponentGone = status === 'closed' && !isOver;
  const shots = history.matchId === match.id ? history.shots : [[], []];

  const handleResult = (outcome) => {
    showResult();
    setHistory({
      matchId: match.id,
      shots: shots.map((list, index) => (index === battingSide ? [...list, outcome] : list)),
    });
  };

  const result = isOver ? describeResult(match, side) : null;
  let rematchLabel = 'Play again';
  if (rematch.mine) rematchLabel = 'Waiting…';
  let resultDetail = result?.detail;
  if (isOver && status === 'closed') resultDetail += ` ${state.error}`;
  else if (rematch.theirs) resultDetail += ' Your opponent wants to play again.';

  return (
    <div className="pc-app">
      <div className="pc-stage">
        <GameCanvas
          delivery={view?.delivery ?? null}
          startedAt={view?.startedAt ?? null}
          outcome={view?.outcome ?? null}
          movements={view?.movements ?? null}
          shotHistory={shots[battingSide]}
          target={isBatting ? null : target}
          isRemoteBatter={!isBatting}
          showTimingCue={isBatting}
          highContrast={settings.highContrast}
          onResult={handleResult}
          onComplete={finish}
        />
        <Scoreboard
          match={match}
          side={side}
          isSolo={isSolo}
          onLeave={() => setIsLeaving(true)}
        />
      </div>
      <ControlsHUD
        mode={isBatting ? 'bat' : 'bowl'}
        disabled={!isBatting && (view !== null || status !== 'connected' || isOver)}
        status={describeTurn(match, side)}
        detail={[describeConnection(state, isSolo), describeHint(match, side, view)]
          .filter(Boolean)
          .join(' · ')}
        delivery={view?.delivery ?? null}
        startedAt={view?.startedAt ?? null}
        createSeed={createSeed}
        onBowl={session.bowl}
        onTargetChange={setTarget}
        onShot={session.playShot}
        settings={settings}
        onSettingsChange={onSettingsChange}
      />

      {isOver && (
        <Dialog title={result.title} detail={resultDetail}>
          <button type="button" onClick={onExit}>
            Menu
          </button>
          <button
            type="button"
            className="pc-main"
            disabled={rematch.mine || status === 'closed'}
            onClick={() => {
              setIsLeaving(false);
              session.rematch();
            }}
          >
            {rematchLabel}
          </button>
        </Dialog>
      )}
      {hasOpponentGone && (
        <Dialog title="Match ended" detail={state.error}>
          <button type="button" className="pc-main" onClick={onExit}>
            Menu
          </button>
        </Dialog>
      )}
      {isLeaving && !isOver && !hasOpponentGone && (
        <Dialog
          title="Leave match?"
          detail={isSolo ? 'This chase will not be saved.' : 'This ends the match for both players.'}
          onDismiss={() => setIsLeaving(false)}
        >
          <button type="button" onClick={onExit}>
            Leave
          </button>
          <button type="button" className="pc-main" onClick={() => setIsLeaving(false)}>
            Keep playing
          </button>
        </Dialog>
      )}
    </div>
  );
};

function App() {
  const [session, setSession] = useState(null);
  const [settings, setSettings] = useState(loadSettings);
  const state = useSessionState(session);

  const updateSettings = (next) => {
    setSettings(next);
    saveSettings(next);
  };

  const exit = () => {
    session?.leave();
    setSession(null);
  };

  const startMultiplayer = (begin) => {
    soundFX.unlock();
    const next = createMultiplayerSession();
    begin(next);
    setSession(next);
  };

  return (
    <>
      <style href="pc-app" precedence="default">
        {STYLES}
      </style>
      {state?.match ? (
        <Game
          session={session}
          state={state}
          settings={settings}
          onSettingsChange={updateSettings}
          onExit={exit}
        />
      ) : (
        <>
          <GameCanvas showWagonWheel={false} highContrast={settings.highContrast} />
          <LobbyModal
            session={state}
            onSolo={(overs) => {
              soundFX.unlock();
              setSession(createSoloSession({ overs }));
            }}
            onHost={(overs) => startMultiplayer((next) => next.host({ overs }))}
            onJoin={(code) => startMultiplayer((next) => next.join(code))}
            onCancel={exit}
          />
        </>
      )}
    </>
  );
}

export default App;
