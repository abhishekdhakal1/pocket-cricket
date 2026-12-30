/**
 * LobbyModal: the main menu, room creation and joining, and connection progress.
 *
 * It only shows state and reports choices. App owns the session and passes its state in.
 * `session` is null on the menu; otherwise it is a multiplayer session state from
 * engine/multiplayer.js with status 'creating', 'waiting', 'joining' or 'closed'.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Copy, Target, Users } from 'lucide-react';
import { CODE_LENGTH, OVER_OPTIONS, normaliseRoomCode } from '../engine/multiplayer.js';

const STYLES = `
.pc-lobby {
  box-sizing: border-box;
  width: min(420px, calc(100vw - 24px));
  max-width: none;
  max-height: calc(100dvh - 24px);
  margin: auto;
  padding: 20px;
  border: 2px solid #3f6d57;
  border-radius: 20px;
  background: #0b1d13;
  color: #f4f8f5;
  font: 600 15px/1.35 system-ui, sans-serif;
  overflow-y: auto;
  touch-action: pan-y;
}
.pc-lobby::backdrop { background: rgba(3, 12, 7, 0.72); }
.pc-lobby h1 { margin: 0 0 16px; font-size: 28px; line-height: 1.1; text-align: center; }
.pc-lobby h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 17px; }
.pc-lobby section { padding: 14px; border-radius: 14px; background: #14301f; }
.pc-lobby section + section { margin-top: 12px; }
.pc-lobby p { margin: 0 0 12px; color: #c3d6ca; font-weight: 500; }
.pc-lobby button {
  min-height: 48px;
  padding: 0 14px;
  border: 2px solid #3f6d57;
  border-radius: 12px;
  background: #17382a;
  color: inherit;
  font: inherit;
  touch-action: manipulation;
}
.pc-lobby button:disabled { opacity: 0.5; }
.pc-lobby button.pc-main { border-color: #ffd23f; background: #ffd23f; color: #1d1600; font-weight: 800; }
.pc-lobby :focus-visible { outline: 3px solid #ffd23f; outline-offset: 2px; }
.pc-lobby-row { display: flex; gap: 10px; }
.pc-lobby-row > * { flex: 1; min-width: 0; }
.pc-lobby-row + .pc-lobby-row, .pc-lobby-row + button, .pc-lobby-or { margin-top: 10px; }
.pc-lobby-wide { width: 100%; }
.pc-lobby fieldset { margin: 0 0 10px; padding: 0; border: 0; }
.pc-lobby legend { margin-bottom: 6px; padding: 0; color: #c3d6ca; font-size: 13px; }
.pc-lobby-choice {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 48px;
  border: 2px solid #3f6d57;
  border-radius: 12px;
}
.pc-lobby-choice input { position: absolute; width: 100%; height: 100%; margin: 0; opacity: 0; }
.pc-lobby-choice:has(input:checked) { border-color: #ffd23f; background: #3b3510; }
.pc-lobby-choice:has(input:focus-visible) { outline: 3px solid #ffd23f; outline-offset: 2px; }
.pc-lobby label.pc-lobby-code { display: block; margin-bottom: 6px; color: #c3d6ca; font-size: 13px; }
.pc-lobby input[type='text'] {
  box-sizing: border-box;
  height: 48px;
  border: 2px solid #3f6d57;
  border-radius: 12px;
  background: #06120b;
  color: inherit;
  font: 800 22px/1 ui-monospace, monospace;
  letter-spacing: 0.25em;
  text-align: center;
  text-transform: uppercase;
}
.pc-lobby-or { margin-bottom: 10px; color: #c3d6ca; font-size: 13px; text-align: center; }
.pc-lobby-error { padding: 10px 12px; border-radius: 10px; background: #7a1a26; color: #fff !important; }
.pc-lobby-big {
  margin: 4px 0 14px;
  color: #ffd23f;
  font: 800 54px/1.1 ui-monospace, monospace;
  letter-spacing: 0.18em;
  text-indent: 0.18em;
  text-align: center;
}
.pc-lobby button.pc-lobby-copy { display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
`;

const RoomWaiting = ({ code, onCancel }) => {
  const [copyLabel, setCopyLabel] = useState('Copy code');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyLabel('Copied');
    } catch {
      setCopyLabel('Copy failed');
    }
  };
  return (
    <>
      <p>Give this code to your opponent. The match starts as soon as they join.</p>
      <div className="pc-lobby-big" aria-label={`Room code ${[...code].join(' ')}`} role="img">
        {code}
      </div>
      <div className="pc-lobby-row">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="pc-main pc-lobby-copy" onClick={copy}>
          <Copy size={18} aria-hidden="true" />
          <span role="status">{copyLabel}</span>
        </button>
      </div>
    </>
  );
};

const Progress = ({ text, onCancel }) => (
  <>
    <p role="status">{text}</p>
    <button type="button" className="pc-lobby-wide" onClick={onCancel}>
      Cancel
    </button>
  </>
);

const Menu = ({ error, onSolo, onHost, onJoin }) => {
  const [overs, setOvers] = useState(OVER_OPTIONS[0]);
  const [code, setCode] = useState('');
  const codeId = useId();
  const oversName = useId();
  return (
    <>
      {error && (
        <p className="pc-lobby-error" role="alert">
          {error}
        </p>
      )}
      <section>
        <h2>
          <Target size={20} aria-hidden="true" /> Single player
        </h2>
        <p>Bat against the computer and chase down its score.</p>
        <div className="pc-lobby-row">
          {OVER_OPTIONS.map((option) => (
            <button key={option} type="button" className="pc-main" onClick={() => onSolo(option)}>
              {option}-Over Chase
            </button>
          ))}
        </div>
      </section>
      <section>
        <h2>
          <Users size={20} aria-hidden="true" /> 1v1 multiplayer
        </h2>
        <fieldset>
          <legend>Overs each, swapping after every over</legend>
          <div className="pc-lobby-row">
            {OVER_OPTIONS.map((option) => (
              <label key={option} className="pc-lobby-choice">
                <input
                  type="radio"
                  name={oversName}
                  checked={overs === option}
                  onChange={() => setOvers(option)}
                />
                {option} overs
              </label>
            ))}
          </div>
        </fieldset>
        <button type="button" className="pc-main pc-lobby-wide" onClick={() => onHost(overs)}>
          Create room
        </button>
        <div className="pc-lobby-or">or join a friend</div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (code.length === CODE_LENGTH) onJoin(code);
          }}
        >
          <label className="pc-lobby-code" htmlFor={codeId}>
            {CODE_LENGTH}-letter room code
          </label>
          <div className="pc-lobby-row">
            <input
              id={codeId}
              type="text"
              value={code}
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => setCode(normaliseRoomCode(event.target.value))}
            />
            <button type="submit" disabled={code.length !== CODE_LENGTH}>
              Join
            </button>
          </div>
        </form>
      </section>
    </>
  );
};

/**
 * @param {object} props
 * @param {object|null} props.session See the file header.
 * @param {(overs: number) => void} props.onSolo
 * @param {(overs: number) => void} props.onHost
 * @param {(code: string) => void} props.onJoin
 * @param {() => void} props.onCancel Abandons a room or a join in progress.
 */
export default function LobbyModal({ session, onSolo, onHost, onJoin, onCancel }) {
  const dialog = useRef(null);
  const titleId = useId();
  const status = session?.status ?? 'closed';
  const isBusy = status !== 'closed';

  useEffect(() => {
    const element = dialog.current;
    if (!element.open) element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="pc-lobby"
      aria-labelledby={titleId}
      onCancel={(event) => {
        // There is nothing behind the menu, so Escape only backs out of a room.
        event.preventDefault();
        if (isBusy) onCancel();
      }}
    >
      <style href="pc-lobby" precedence="default">
        {STYLES}
      </style>
      <h1 id={titleId}>Pocket Cricket</h1>
      {!isBusy && (
        <Menu error={session?.error} onSolo={onSolo} onHost={onHost} onJoin={onJoin} />
      )}
      {status === 'creating' && <Progress text="Creating your room…" onCancel={onCancel} />}
      {status === 'waiting' && <RoomWaiting code={session.code} onCancel={onCancel} />}
      {status === 'joining' && (
        <Progress text={`Joining room ${session.code}…`} onCancel={onCancel} />
      )}
    </dialog>
  );
}
