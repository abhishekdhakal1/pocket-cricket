/**
 * ControlsHUD: single-thumb portrait controls for bowling and batting.
 *
 * Bowling: pick a delivery and pace, drag the target on the pitch map, then hold BOWL and let
 * go in the green zone. Calls onBowl with a contract DeliveryPayload.
 *
 * Batting: set a direction on the pad (it stays set between balls), then tap Grounded or
 * Lofted as the ball arrives. Not tapping leaves the ball. Calls onShot exactly once per
 * delivery with the input resolveShot()/simulateShot() expect:
 *   { swingOffsetMs, aimAngleDeg, shotType, requestedRuns }
 *
 * `startedAt` is the performance.now() time at which the ball leaves the bowler's hand. Pass
 * the same value to GameCanvas. Setting it about 1200 ms ahead leaves room for the run-up.
 *
 * Both pads match the camera behind a right-handed batter: bowler at the top, off side on the
 * right. That mapping never flips. `settings.leftHanded` only moves the buttons.
 *
 * Accessibility: everything works by keyboard and screen reader. The pads are arrow-key
 * sliders, and BOWL accepts hold-and-release or a first press to start and a second to stop.
 *
 * Theming: pass `theme` to override any --pc-* variable, e.g. { '--pc-accent': '#0af' }.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Settings2, Volume2, VolumeX, X } from 'lucide-react';
import {
  DELIVERY_PROFILES,
  PITCH,
  TIMING_WINDOWS_MS,
  simulateDelivery,
} from '../engine/cricketPhysics.js';
import { soundFX } from '../engine/soundFX.js';
import { createDeliveryPayload } from '../types/gameContract.js';

const DELIVERY_OPTIONS = [
  { type: 'outswinger', label: 'Outswing' },
  { type: 'inswing_yorker', label: 'Inswing' },
  { type: 'cutter', label: 'Cutter' },
  { type: 'leg_spin', label: 'Leg spin' },
  { type: 'googly', label: 'Googly' },
];

const PACE_OPTIONS = [
  { label: 'Slow', share: 0.15 },
  { label: 'Med', share: 0.55 },
  { label: 'Fast', share: 0.95 },
];

const METER_DURATION_MS = 1100;
const METER_ZONES = [
  { grade: 'early', end: 0.56 },
  { grade: 'good', end: 0.68 },
  { grade: 'perfect', end: 0.8 },
  { grade: 'good', end: 0.88 },
  { grade: 'late', end: 1 },
];
const GRADE_LABELS = {
  early: 'Early release',
  good: 'Good release',
  perfect: 'Perfect release',
  late: 'Late release',
};

/** Extra wait after the last playable moment before the ball counts as left alone. */
const LEAVE_GRACE_MS = 10;

const TARGET_Z_RANGE = PITCH.MAX_TARGET_Z - PITCH.MIN_TARGET_Z;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const noop = () => {};

const gradeRelease = (progress) =>
  METER_ZONES.find(({ end }) => progress <= end)?.grade ?? 'late';

/** Input timestamp on the performance.now() clock; some older WebViews use another epoch. */
const eventTime = (event) => {
  const now = performance.now();
  return Math.abs(now - event.timeStamp) < 1000 ? event.timeStamp : now;
};

/** Screen readers and other assistive tech send clicks with no pointer press behind them. */
const isAssistiveClick = (event) => event.detail === 0;

const describeAngle = (angle) => {
  const regions = [
    [20, 'Straight'],
    [50, 'Mid-off'],
    [75, 'Cover'],
    [105, 'Point'],
    [155, 'Third man'],
    [205, 'Behind'],
    [255, 'Fine leg'],
    [285, 'Square leg'],
    [325, 'Midwicket'],
    [345, 'Mid-on'],
  ];
  return regions.find(([end]) => angle < end)?.[1] ?? 'Straight';
};

const describeLength = (z) => {
  if (z < 9) return 'Short';
  if (z < 12) return 'Back of a length';
  if (z < 15.5) return 'Good length';
  return z < 18 ? 'Full' : 'Yorker';
};

const describeLine = (x) => {
  if (x < -0.45) return 'wide of off';
  if (x < -0.12) return 'off stump';
  if (x <= 0.12) return 'middle';
  return x <= 0.45 ? 'leg stump' : 'down leg';
};

const STYLES = `
.pc-hud {
  --pc-bg: rgba(8, 22, 14, 0.94);
  --pc-surface: #17382a;
  --pc-line: #3f6d57;
  --pc-text: #f4f8f5;
  --pc-muted: #b4ccbf;
  --pc-accent: #ffd23f;
  --pc-on-accent: #1d1600;
  --pc-loft: #ff8a5c;
  --pc-good: #7ed08e;
  --pc-perfect: #22c55e;
  --pc-bad: #c2543d;
  --pc-pitch: #c9ab74;
  position: relative;
  box-sizing: border-box;
  width: 100%;
  max-width: 480px;
  margin: 0 auto;
  padding: 8px 12px calc(10px + env(safe-area-inset-bottom, 0px));
  background: var(--pc-bg);
  color: var(--pc-text);
  font: 600 14px/1.2 system-ui, sans-serif;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
}
.pc-hud.pc-contrast {
  --pc-bg: #000;
  --pc-surface: #000;
  --pc-line: #fff;
  --pc-text: #fff;
  --pc-muted: #fff;
  --pc-accent: #ff0;
  --pc-on-accent: #000;
  --pc-loft: #0ff;
  --pc-good: #fff;
  --pc-perfect: #0f0;
  --pc-bad: #888;
  --pc-pitch: #333;
}
.pc-hud *, .pc-hud *::before { box-sizing: border-box; }
.pc-hud button {
  min-height: 44px;
  margin: 0;
  padding: 0 6px;
  border: 2px solid var(--pc-line);
  border-radius: 12px;
  background: var(--pc-surface);
  color: var(--pc-text);
  font: inherit;
  touch-action: manipulation;
  transition: transform 80ms, opacity 120ms;
}
.pc-hud button:active { transform: scale(0.96); }
.pc-hud button[aria-disabled='true'] { opacity: 0.5; }
.pc-hud button[aria-checked='true'] {
  border-color: var(--pc-accent);
  background: var(--pc-accent);
  color: var(--pc-on-accent);
}
.pc-hud :focus-visible { outline: 3px solid var(--pc-accent); outline-offset: 2px; }
.pc-top { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.pc-status { flex: 1; min-width: 0; font-size: 15px; }
.pc-status small { display: block; margin-top: 2px; color: var(--pc-muted); font-size: 12px; font-weight: 500; }
.pc-hud .pc-icon { display: grid; place-items: center; width: 44px; padding: 0; }
.pc-types { display: flex; gap: 5px; margin: 6px 0 8px; }
.pc-hud .pc-types button { flex: 1 1 0; min-width: 0; padding: 0 2px; font-size: 12px; }
.pc-row { display: flex; align-items: stretch; gap: 12px; }
.pc-left .pc-row { flex-direction: row-reverse; }
.pc-col { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.pc-segment { display: flex; gap: 5px; }
.pc-hud .pc-segment button { flex: 1; font-size: 13px; }
.pc-hud .pc-action { flex: 1; min-height: 58px; border: 0; font-size: 19px; font-weight: 800; }
.pc-hud .pc-primary { background: var(--pc-accent); color: var(--pc-on-accent); }
.pc-hud .pc-loft { background: var(--pc-loft); color: #240b00; }
.pc-hud .pc-hold { touch-action: none; }
.pc-pitch {
  position: relative;
  flex: none;
  width: 116px;
  height: 164px;
  border: 2px solid var(--pc-line);
  border-radius: 12px;
  background: var(--pc-pitch);
  touch-action: none;
  overflow: hidden;
}
.pc-pitch.pc-dragging, .pc-pad.pc-dragging { border-color: var(--pc-accent); }
.pc-band { position: absolute; left: 0; right: 0; background: rgba(34, 160, 80, 0.32); }
.pc-stumpline { position: absolute; left: 50%; top: 0; bottom: 0; width: 18px; margin-left: -9px; background: rgba(255, 255, 255, 0.28); }
.pc-crease { position: absolute; left: 0; right: 0; height: 2px; background: #fff; }
.pc-target {
  position: absolute;
  width: 32px;
  height: 32px;
  margin: -16px 0 0 -16px;
  border: 3px solid #b3151f;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.6);
  pointer-events: none;
}
.pc-contrast .pc-target { border-color: #ff0; background: #000; }
.pc-meter { position: relative; display: flex; height: 24px; border-radius: 8px; overflow: hidden; }
.pc-meter span { display: block; height: 100%; }
.pc-needle { position: absolute; top: 0; left: 0; width: 100%; pointer-events: none; }
.pc-needle::before {
  content: '';
  position: absolute;
  left: -3px;
  width: 6px;
  height: 100%;
  background: #fff;
  box-shadow: 0 0 0 2px #000;
}
.pc-pad {
  position: relative;
  flex: none;
  width: 164px;
  height: 164px;
  border: 2px solid var(--pc-line);
  border-radius: 50%;
  background: var(--pc-surface);
  touch-action: none;
}
.pc-pad svg { display: block; width: 100%; height: 100%; pointer-events: none; }
.pc-pad text { fill: var(--pc-muted); font: 700 9px system-ui, sans-serif; text-anchor: middle; }
.pc-settings {
  position: absolute;
  z-index: 2;
  right: 12px;
  bottom: calc(100% + 8px);
  display: grid;
  gap: 6px;
  width: 232px;
  padding: 10px;
  border: 2px solid var(--pc-line);
  border-radius: 14px;
  background: var(--pc-bg);
}
.pc-hud .pc-settings button { display: flex; align-items: center; justify-content: space-between; padding: 0 12px; }
.pc-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
@media (max-width: 380px) {
  .pc-hud .pc-types button { font-size: 11px; }
}
@media (max-height: 660px) {
  .pc-hud .pc-action { min-height: 48px; }
  .pc-pitch { height: 146px; }
  .pc-pad { width: 146px; height: 146px; }
}
@media (prefers-reduced-motion: reduce) {
  .pc-hud button { transition: none; }
  .pc-hud button:active { transform: none; }
}
`;

/** Pointer dragging for a pad; reports the position as 0..1 fractions of the element. */
const usePadDrag = (onMove) => {
  const [isDragging, setIsDragging] = useState(false);
  const activePointer = useRef(null);

  const report = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    onMove((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
  };
  const stop = (event) => {
    if (event.pointerId !== activePointer.current) return;
    activePointer.current = null;
    setIsDragging(false);
  };

  return {
    isDragging,
    handlers: {
      onPointerDown: (event) => {
        if (activePointer.current !== null) return;
        activePointer.current = event.pointerId;
        event.currentTarget.setPointerCapture(event.pointerId);
        soundFX.unlock();
        setIsDragging(true);
        report(event);
      },
      onPointerMove: (event) => {
        if (event.pointerId === activePointer.current) report(event);
      },
      onPointerUp: stop,
      onPointerCancel: stop,
      onLostPointerCapture: stop,
    },
  };
};

const ARROWS = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Radio buttons sharing one tab stop, with arrow keys to move between them. */
const ChoiceGroup = ({ label, className, options, value, disabled, onChange }) => {
  const handleKeyDown = (event) => {
    const step = ARROWS[event.key];
    if (!step || disabled) return;
    event.preventDefault();
    const current = options.findIndex((option) => option.value === value);
    const next = (current + step[0] + step[1] + options.length) % options.length;
    onChange(options[next].value);
    event.currentTarget.children[next].focus();
  };
  return (
    <div className={className} role="radiogroup" aria-label={label} onKeyDown={handleKeyDown}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          aria-disabled={disabled}
          tabIndex={option.value === value ? 0 : -1}
          onClick={() => {
            if (disabled) return;
            soundFX.unlock();
            soundFX.playTick();
            onChange(option.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
};

const PitchMap = ({ target, onChange }) => {
  const { isDragging, handlers } = usePadDrag((u, v) =>
    onChange({
      targetX: clamp(1 - u * 2, -1, 1),
      targetZ: PITCH.MIN_TARGET_Z + clamp(v, 0, 1) * TARGET_Z_RANGE,
    }),
  );
  const toTop = (z) => `${((z - PITCH.MIN_TARGET_Z) / TARGET_Z_RANGE) * 100}%`;

  const handleKeyDown = (event) => {
    const step = ARROWS[event.key];
    if (!step) return;
    event.preventDefault();
    onChange({
      targetX: clamp(target.targetX - step[0] * 0.1, -1, 1),
      targetZ: clamp(target.targetZ + step[1] * 0.5, PITCH.MIN_TARGET_Z, PITCH.MAX_TARGET_Z),
    });
  };

  return (
    <div
      className={`pc-pitch${isDragging ? ' pc-dragging' : ''}`}
      role="slider"
      tabIndex={0}
      aria-label="Pitch target. Up and down change length, left and right change line."
      aria-valuemin={PITCH.MIN_TARGET_Z}
      aria-valuemax={PITCH.MAX_TARGET_Z}
      aria-valuenow={Number(target.targetZ.toFixed(1))}
      aria-valuetext={`${describeLength(target.targetZ)}, ${describeLine(target.targetX)}`}
      onKeyDown={handleKeyDown}
      {...handlers}
    >
      <div
        className="pc-band"
        style={{ top: toTop(12), height: `${(3.5 / TARGET_Z_RANGE) * 100}%` }}
      />
      <div className="pc-stumpline" />
      <div className="pc-crease" style={{ top: toTop(PITCH.LENGTH - PITCH.POPPING_CREASE) }} />
      <div
        className="pc-target"
        style={{ left: `${((1 - target.targetX) / 2) * 100}%`, top: toTop(target.targetZ) }}
      />
    </div>
  );
};

const DirectionPad = ({ angle, onChange }) => {
  const { isDragging, handlers } = usePadDrag((u, v) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    // Too close to the centre to read a direction, so keep the current one.
    if (dx * dx + dy * dy < 0.006) return;
    onChange((Math.round((Math.atan2(dx, -dy) * 180) / Math.PI) + 360) % 360);
  });

  const handleKeyDown = (event) => {
    const step = ARROWS[event.key];
    if (!step) return;
    event.preventDefault();
    onChange((angle + (step[0] - step[1]) * 10 + 360) % 360);
  };

  return (
    <div
      className={`pc-pad${isDragging ? ' pc-dragging' : ''}`}
      role="slider"
      tabIndex={0}
      aria-label="Shot direction"
      aria-valuemin={0}
      aria-valuemax={359}
      aria-valuenow={angle}
      aria-valuetext={`${describeAngle(angle)}, ${angle} degrees`}
      onKeyDown={handleKeyDown}
      {...handlers}
    >
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle cx="50" cy="50" r="30" fill="none" stroke="var(--pc-line)" strokeDasharray="2 3" />
        <rect x="47" y="38" width="6" height="24" rx="1" fill="var(--pc-pitch)" />
        <text x="50" y="12">BOWLER</text>
        <text x="89.5" y="53">OFF</text>
        <text x="10.5" y="53">LEG</text>
        <g transform={`rotate(${angle} 50 50)`}>
          <line x1="50" y1="50" x2="50" y2="30" stroke="var(--pc-accent)" strokeWidth="4" />
          <circle cx="50" cy="28.5" r="8" fill="var(--pc-accent)" stroke="#000" strokeWidth="1.5" />
        </g>
      </svg>
    </div>
  );
};

/** BOWL button with its release meter. */
const ReleaseMeter = ({ disabled, onRelease }) => {
  const needle = useRef(null);
  const run = useRef({ startedAt: null, frame: 0, pointerId: null });
  const [isCharging, setIsCharging] = useState(false);

  const stop = useCallback(() => {
    cancelAnimationFrame(run.current.frame);
    run.current.startedAt = null;
    run.current.pointerId = null;
    setIsCharging(false);
  }, []);

  useEffect(() => stop, [stop]);
  useEffect(() => {
    if (disabled) stop();
  }, [disabled, stop]);

  const setNeedle = (progress) => {
    if (needle.current) needle.current.style.transform = `translateX(${progress * 100}%)`;
  };

  const release = (time) => {
    if (run.current.startedAt === null) return;
    const progress = clamp((time - run.current.startedAt) / METER_DURATION_MS, 0, 1);
    setNeedle(progress);
    stop();
    onRelease(gradeRelease(progress));
  };

  const start = (time) => {
    if (disabled || run.current.startedAt !== null) return;
    soundFX.unlock();
    run.current.startedAt = time;
    setIsCharging(true);
    const tick = (now) => {
      const progress = (now - time) / METER_DURATION_MS;
      if (progress >= 1) {
        release(now);
        return;
      }
      setNeedle(Math.max(0, progress));
      run.current.frame = requestAnimationFrame(tick);
    };
    run.current.frame = requestAnimationFrame(tick);
  };

  const isHoldKey = (event) => event.key === ' ' || event.key === 'Enter';

  return (
    <>
      <div className="pc-meter" aria-hidden="true">
        {METER_ZONES.map(({ grade, end }, index) => (
          <span
            key={end}
            style={{
              width: `${(end - (METER_ZONES[index - 1]?.end ?? 0)) * 100}%`,
              background:
                grade === 'perfect' || grade === 'good' ? `var(--pc-${grade})` : 'var(--pc-bad)',
            }}
          />
        ))}
        <div className="pc-needle" ref={needle} style={{ height: '100%' }} />
      </div>
      <button
        type="button"
        className="pc-action pc-primary pc-hold"
        aria-disabled={disabled}
        aria-label={
          isCharging ? 'Release the ball' : 'Bowl. Hold, then let go after about three quarters of a second.'
        }
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (disabled || run.current.startedAt !== null) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          run.current.pointerId = event.pointerId;
          start(eventTime(event));
        }}
        onPointerUp={(event) => {
          if (event.pointerId === run.current.pointerId) release(eventTime(event));
        }}
        onPointerCancel={(event) => {
          if (event.pointerId === run.current.pointerId) stop();
        }}
        onKeyDown={(event) => {
          if (!isHoldKey(event)) return;
          event.preventDefault();
          if (!event.repeat) start(eventTime(event));
        }}
        onKeyUp={(event) => {
          if (!isHoldKey(event)) return;
          event.preventDefault();
          release(eventTime(event));
        }}
        onBlur={stop}
        onClick={(event) => {
          if (!isAssistiveClick(event)) return;
          if (run.current.startedAt === null) start(performance.now());
          else release(performance.now());
        }}
      >
        {isCharging ? 'LET GO!' : 'HOLD TO BOWL'}
      </button>
    </>
  );
};

const BowlingControls = ({ disabled, createSeed, onBowl, onTargetChange, announce }) => {
  const [type, setType] = useState('outswinger');
  const [paceShare, setPaceShare] = useState(PACE_OPTIONS[1].share);
  const [target, setTarget] = useState({ targetX: -0.15, targetZ: 14 });

  useEffect(() => {
    onTargetChange(target);
  }, [target, onTargetChange]);

  const [minSpeed, maxSpeed] = DELIVERY_PROFILES[type].speed;
  const speedKmh = Math.round(minSpeed + (maxSpeed - minSpeed) * paceShare);

  const handleRelease = (releaseTiming) => {
    announce(GRADE_LABELS[releaseTiming]);
    onBowl(
      createDeliveryPayload({
        seed: createSeed(),
        deliveryType: type,
        speedKmh,
        targetX: Number(target.targetX.toFixed(3)),
        targetZ: Number(target.targetZ.toFixed(2)),
        releaseTiming,
      }),
    );
  };

  return (
    <>
      <ChoiceGroup
        className="pc-types"
        label="Delivery type"
        options={DELIVERY_OPTIONS.map((option) => ({ value: option.type, label: option.label }))}
        value={type}
        disabled={disabled}
        onChange={setType}
      />
      <div className="pc-row">
        <PitchMap target={target} onChange={disabled ? noop : setTarget} />
        <div className="pc-col">
          <div>
            {describeLength(target.targetZ)}, {describeLine(target.targetX)} · {speedKmh} km/h
          </div>
          <ChoiceGroup
            className="pc-segment"
            label="Pace"
            options={PACE_OPTIONS.map(({ label, share }) => ({ value: share, label }))}
            value={paceShare}
            disabled={disabled}
            onChange={setPaceShare}
          />
          <ReleaseMeter disabled={disabled} onRelease={handleRelease} />
        </div>
      </div>
    </>
  );
};

const BattingControls = ({ disabled, delivery, startedAt, onShot }) => {
  const [aimAngleDeg, setAimAngleDeg] = useState(0);
  const [willRun, setWillRun] = useState(true);
  const [playedKey, setPlayedKey] = useState(null);
  const answered = useRef(null);
  const latest = useRef(null);

  const ballKey = delivery && Number.isFinite(startedAt) ? `${delivery.seed}|${startedAt}` : null;
  const contactAt = useMemo(
    () => (ballKey ? startedAt + simulateDelivery(delivery).contact.t * 1000 : null),
    // ballKey identifies the ball, so an equal payload in a new object is not a new delivery.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ballKey],
  );
  const isLive = !disabled && ballKey !== null && playedKey !== ballKey;

  const submit = (shotType, swingOffsetMs) => {
    if (ballKey === null || answered.current === ballKey) return;
    answered.current = ballKey;
    setPlayedKey(ballKey);
    onShot({ swingOffsetMs, aimAngleDeg, shotType, requestedRuns: willRun ? null : 0 });
  };

  useEffect(() => {
    latest.current = submit;
  });

  useEffect(() => {
    if (disabled || contactAt === null) return undefined;
    const lastChance = contactAt + TIMING_WINDOWS_MS.mistimed + LEAVE_GRACE_MS;
    const timer = setTimeout(
      () => latest.current('leave', null),
      Math.max(0, lastChance - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [disabled, contactAt]);

  const swing = (shotType, time) => {
    soundFX.unlock();
    // Taps during the run-up are ignored so a nervous thumb does not waste the ball.
    if (!isLive || time < startedAt) return;
    submit(shotType, Math.round(time - contactAt));
  };

  const swingButton = (shotType, label, className) => (
    <button
      type="button"
      className={`pc-action ${className}`}
      aria-disabled={!isLive}
      onPointerDown={(event) => swing(shotType, eventTime(event))}
      onClick={(event) => {
        if (isAssistiveClick(event)) swing(shotType, eventTime(event));
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="pc-row">
      <DirectionPad angle={aimAngleDeg} onChange={setAimAngleDeg} />
      <div className="pc-col">
        <div>Aim: {describeAngle(aimAngleDeg)}</div>
        {swingButton('lofted', 'LOFTED', 'pc-loft')}
        {swingButton('grounded', 'GROUNDED', 'pc-primary')}
        <button
          type="button"
          aria-disabled={ballKey !== null && !isLive}
          aria-label={willRun ? 'Running on. Press to stay put.' : 'Staying put. Press to run.'}
          onClick={() => {
            soundFX.unlock();
            if (ballKey !== null && !isLive) return;
            soundFX.playTick();
            setWillRun(!willRun);
          }}
        >
          {willRun ? 'Run: YES' : 'Run: CANCELLED'}
        </button>
      </div>
    </div>
  );
};

const SETTINGS = [
  { key: 'highContrast', label: 'High contrast' },
  { key: 'leftHanded', label: 'Left-handed layout' },
];

/**
 * @param {object} props
 * @param {'bowl'|'bat'|'idle'} props.mode Which controls to show. Idle shows only the status.
 * @param {boolean} [props.disabled] Locks input, e.g. while a ball is being played out.
 * @param {string} [props.status] Main line of text, e.g. "Need 14 off 8".
 * @param {string} [props.detail] Smaller second line, e.g. a connection warning.
 * @param {object|null} [props.delivery] Batting: the DeliveryPayload being faced.
 * @param {number|null} [props.startedAt] Batting: see the file header.
 * @param {(delivery: object) => void} [props.onBowl]
 * @param {(target: {targetX, targetZ}) => void} [props.onTargetChange] Memoise this callback.
 * @param {(shot: object) => void} [props.onShot]
 * @param {() => number} [props.createSeed] Called once per ball, on the bowler's device only.
 * @param {{ muted?, highContrast?, leftHanded? }} [props.settings]
 * @param {(settings: object) => void} [props.onSettingsChange]
 * @param {object} [props.theme] CSS variable overrides.
 * @param {(event: object) => void} [props.onEvent] Debug and analytics hook for interactions.
 */
export default function ControlsHUD({
  mode = 'idle',
  disabled = false,
  status = '',
  detail = '',
  delivery = null,
  startedAt = null,
  onBowl = noop,
  onTargetChange = noop,
  onShot = noop,
  createSeed = Date.now,
  settings = {},
  onSettingsChange = noop,
  theme,
  onEvent = noop,
}) {
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const settingsId = useId();
  const settingsButton = useRef(null);
  const { muted = false, highContrast = false, leftHanded = false } = settings;

  useEffect(() => {
    soundFX.setMuted(muted);
  }, [muted]);

  const toggle = (key) => {
    const next = { ...settings, [key]: !settings[key] };
    onEvent({ event: 'setting', key, value: next[key] });
    onSettingsChange(next);
  };

  const classes = ['pc-hud', highContrast && 'pc-contrast', leftHanded && 'pc-left'];
  return (
    <section className={classes.filter(Boolean).join(' ')} style={theme} aria-label="Game controls">
      <style href="pc-hud" precedence="default">
        {STYLES}
      </style>
      <div className="pc-top">
        <div className="pc-status" role="status">
          {status}
          {detail && <small>{detail}</small>}
        </div>
        <button
          type="button"
          className="pc-icon"
          aria-label="Sound"
          aria-pressed={!muted}
          onClick={() => {
            soundFX.unlock();
            toggle('muted');
          }}
        >
          {muted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
        </button>
        <button
          type="button"
          ref={settingsButton}
          className="pc-icon"
          aria-label="Display settings"
          aria-expanded={isSettingsOpen}
          aria-controls={settingsId}
          onClick={() => setIsSettingsOpen(!isSettingsOpen)}
        >
          {isSettingsOpen ? <X aria-hidden="true" /> : <Settings2 aria-hidden="true" />}
        </button>
      </div>

      <div
        id={settingsId}
        className="pc-settings"
        role="group"
        aria-label="Display settings"
        hidden={!isSettingsOpen}
        style={isSettingsOpen ? undefined : { display: 'none' }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          setIsSettingsOpen(false);
          settingsButton.current?.focus();
        }}
      >
        {SETTINGS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="switch"
            aria-checked={Boolean(settings[key])}
            onClick={() => toggle(key)}
          >
            {label}
            <span aria-hidden="true">{settings[key] ? 'On' : 'Off'}</span>
          </button>
        ))}
      </div>

      {mode === 'bowl' && (
        <BowlingControls
          disabled={disabled}
          createSeed={createSeed}
          onTargetChange={onTargetChange}
          announce={setAnnouncement}
          onBowl={(payload) => {
            onEvent({ event: 'bowl', ...payload });
            onBowl(payload);
          }}
        />
      )}
      {mode === 'bat' && (
        <BattingControls
          disabled={disabled}
          delivery={delivery}
          startedAt={startedAt}
          onShot={(shot) => {
            onEvent({ event: 'shot', ...shot });
            onShot(shot);
          }}
        />
      )}
      <div className="pc-sr" aria-live="polite">
        {announcement}
      </div>
    </section>
  );
}
