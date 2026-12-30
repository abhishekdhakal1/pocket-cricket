/**
 * Fielding AI: field settings, intercept prediction, catches, misfields, running and run-outs.
 *
 * Coordinates (metres, right-handed batter):
 *   x: - off side, + leg side | y: height | z: 0 at the bowler's stumps, 20.12 at the batter's
 *
 * Deterministic: all randomness comes from the `rng` argument, and only exactly specified
 * operations are used (+ - * / and Math.sqrt/min/max), never Math.random or Math.sin/pow/hypot.
 *
 * Fielders are assumed to read the ball's path perfectly after their reaction time. They are
 * limited by reaction, acceleration, top speed and reach, not by misjudgement.
 */

export const FIELD = Object.freeze({
  PITCH_LENGTH: 20.12,
  CENTRE_Z: 10.06,
  BOUNDARY_RADIUS: 65,
});

const RUN_ACCEL = 9;
const RUN_SPEED = 7;
const RAMP_TIME = RUN_SPEED / RUN_ACCEL;
const RAMP_DISTANCE = 0.5 * RUN_ACCEL * RAMP_TIME * RAMP_TIME;

const STANDING_REACH = 0.55;
const DIVE_REACH = 1.3;
const DIVE_SPEED = 5;
const STANDING_HEIGHT = 2.1;
const JUMP_HEIGHT = 0.5;

const SET_WINDOW = 0.4;
const MIN_CATCH_CHANCE = 0.12;

const THROW_SPEED = 28;
const PICKUP_TIME = 0.65;
const DIVE_RECOVERY = 0.7;

/** Seconds after contact at which the 1st, 2nd and 3rd runs are completed. */
export const RUN_COMPLETION_TIMES = Object.freeze([3.0, 6.0, 9.1]);
const RUN_SAFETY_MARGIN = 0.4;
const RUN_JUDGEMENT_ERROR = 0.2;

const PACE_FIELD = [
  { id: 'bowler', x: -0.8, z: 3 },
  { id: 'keeper', x: -0.35, z: 34 },
  { id: 'first_slip', x: -2.1, z: 34.3 },
  { id: 'second_slip', x: -3.8, z: 33.8 },
  { id: 'point', x: -27, z: 19 },
  { id: 'cover', x: -25, z: 6 },
  { id: 'mid_off', x: -11, z: -9 },
  { id: 'mid_on', x: 11, z: -9 },
  { id: 'midwicket', x: 25, z: 7 },
  { id: 'deep_square_leg', x: 58, z: 22 },
  { id: 'fine_leg', x: 29, z: 60 },
];

const SPIN_FIELD = [
  { id: 'bowler', x: -0.6, z: 3 },
  { id: 'keeper', x: -0.2, z: 21.6 },
  { id: 'first_slip', x: -1.5, z: 23.2 },
  { id: 'point', x: -26, z: 20 },
  { id: 'extra_cover', x: -23, z: 2 },
  { id: 'deep_cover', x: -56, z: 0 },
  { id: 'long_off', x: -17, z: -47 },
  { id: 'mid_on', x: 11, z: -9 },
  { id: 'midwicket', x: 25, z: 9 },
  { id: 'deep_midwicket', x: 53, z: -8 },
  { id: 'short_fine_leg', x: 18, z: 38 },
];

/** Starting positions of all 11 fielders, as fresh copies. */
export const getFieldSetting = (deliveryType) => {
  const isSpin = deliveryType === 'leg_spin' || deliveryType === 'googly';
  return (isSpin ? SPIN_FIELD : PACE_FIELD).map((fielder) => ({ ...fielder }));
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const distance = (ax, az, bx, bz) => {
  const dx = ax - bx;
  const dz = az - bz;
  return Math.sqrt(dx * dx + dz * dz);
};

const baseReaction = (id) => {
  if (id === 'keeper' || id.endsWith('slip')) return 0.14;
  return id === 'bowler' ? 0.34 : 0.24;
};

const runDistance = (activeTime) =>
  activeTime < RAMP_TIME
    ? 0.5 * RUN_ACCEL * activeTime * activeTime
    : RAMP_DISTANCE + (activeTime - RAMP_TIME) * RUN_SPEED;

const catchChance = (fielder, sample, stretch, elapsed) =>
  clamp(
    0.97 +
      (fielder.id === 'keeper' ? 0.06 : 0) -
      stretch * 0.6 -
      Math.max(0, 0.5 - elapsed) * 0.9 -
      Math.max(0, sample.speed - 20) * 0.012,
    0,
    0.98,
  );

const stopChance = (sample, stretch) =>
  clamp(0.985 - stretch * 0.25 - Math.max(0, sample.speed - 22) * 0.012, 0.4, 0.985);

/** How a fielder could play the ball at one sample, or null if it is out of reach. */
const evaluateReach = (fielder, sample, startT, allowCatch) => {
  const elapsed = sample.t - startT;
  const active = Math.max(0, elapsed - fielder.reaction);
  const covered = runDistance(active);
  const gap = distance(fielder.x, fielder.z, sample.x, sample.z) - covered - STANDING_REACH;
  if (gap > Math.min(DIVE_REACH, active * DIVE_SPEED)) return null;
  if (sample.y > STANDING_HEIGHT + Math.min(JUMP_HEIGHT, active * 2)) return null;

  const stretch = clamp(gap / DIVE_REACH, 0, 1);
  const isCatch = allowCatch && sample.airborne;
  const chance = isCatch
    ? catchChance(fielder, sample, stretch, elapsed)
    : stopChance(sample, stretch);
  if (isCatch && chance < MIN_CATCH_CHANCE) return null;
  return { fielder, sample, stretch, isCatch, chance };
};

const moveTowards = (fielder, x, z, maxDistance) => {
  const total = distance(fielder.x, fielder.z, x, z);
  if (total === 0) return { x, z };
  const ratio = Math.min(1, maxDistance / total);
  return { x: fielder.x + (x - fielder.x) * ratio, z: fielder.z + (z - fielder.z) * ratio };
};

/** The intercepting fielder and the nearest support run to the ball; the rest hold position. */
const planMovement = (field, intercept, lastSample, startT) => {
  const goal = intercept ? intercept.sample : lastSample;
  const chasers = field
    .map((fielder, order) => ({
      fielder,
      order,
      gap: distance(fielder.x, fielder.z, goal.x, goal.z),
    }))
    .sort((a, b) => a.gap - b.gap || a.order - b.order)
    .slice(0, 2)
    .map(({ fielder }) => fielder.id);
  if (intercept && !chasers.includes(intercept.fielder.id)) chasers[1] = intercept.fielder.id;

  const fielders = field.map((fielder) => {
    const from = { x: fielder.x, z: fielder.z };
    if (!chasers.includes(fielder.id)) return { id: fielder.id, from, to: from };
    const isInterceptor = intercept?.fielder.id === fielder.id;
    const reachable = runDistance(Math.max(0, goal.t - startT - fielder.reaction));
    const total = distance(fielder.x, fielder.z, goal.x, goal.z);
    const standOff = isInterceptor ? STANDING_REACH * 0.5 : 2;
    const to = moveTowards(
      fielder,
      goal.x,
      goal.z,
      Math.min(reachable, Math.max(0, total - standOff)),
    );
    return { id: fielder.id, from, to };
  });
  return { startT, endT: goal.t, fielders };
};

/**
 * Finds who plays the ball first.
 *
 * @param {object} args
 * @param {{x,y,z,t,speed,airborne}[]} args.samples Ball flight ordered by time, up to the rope.
 * @param {{id,x,z,reaction?}[]} args.field Fielder positions at `startT`.
 * @param {number} args.startT Time the ball left the bat (or was deflected).
 * @param {() => number} args.rng Seeded generator returning [0, 1).
 * @param {boolean} [args.allowCatch] False once the ball has been dropped or misfielded.
 * @param {boolean} [args.guaranteed] True to rule out another drop or misfield.
 * @returns {{ intercept: object | null, movement: object }} `intercept` is null if the ball
 *   beats the field.
 */
export const planFielding = ({
  samples,
  field,
  startT,
  rng,
  allowCatch = true,
  guaranteed = false,
}) => {
  const active = field.map((fielder) => {
    const roll = rng() * 0.1;
    return { ...fielder, reaction: fielder.reaction ?? baseReaction(fielder.id) + roll };
  });
  const successRoll = rng();

  let best = null;
  let index = 0;
  for (; index < samples.length && !best; index += 1) {
    for (const fielder of active) {
      const option = evaluateReach(fielder, samples[index], startT, allowCatch);
      if (option && (!best || option.stretch < best.stretch)) best = option;
    }
  }

  if (best) {
    // The first reachable moment is always at full stretch, so let the fielder get set.
    const deadline = best.sample.t + SET_WINDOW;
    for (; index < samples.length && best.stretch > 0; index += 1) {
      const sample = samples[index];
      if (sample.t > deadline || sample.airborne !== best.sample.airborne) break;
      const option = evaluateReach(best.fielder, sample, startT, allowCatch);
      if (option && option.stretch < best.stretch) best = option;
    }
  }

  const intercept = best && { ...best, success: guaranteed || successRoll < best.chance };
  return {
    intercept,
    movement: planMovement(active, intercept, samples[samples.length - 1], startT),
  };
};

/** Field state after a drop or misfield; the fielder at fault takes longer to recover. */
export const fieldAfterDeflection = (movement, culpritId) =>
  movement.fielders.map(({ id, to }) => ({
    id,
    x: to.x,
    z: to.z,
    reaction: id === culpritId ? 0.9 : 0.15,
  }));

/** Seconds from contact until the ball is back at the nearer set of stumps. */
export const getReturnTime = (intercept, contactT) => {
  const { x, z, t } = intercept.sample;
  const throwDistance = Math.min(distance(x, z, 0, 0), distance(x, z, 0, FIELD.PITCH_LENGTH));
  return (
    t - contactT + PICKUP_TIME + intercept.stretch * DIVE_RECOVERY + throwDistance / THROW_SPEED
  );
};

/**
 * Decides runs once the ball is fielded.
 * `requestedRuns` null lets the batters judge it; 0 to 3 forces exactly that many attempts.
 */
export const resolveRunning = ({ returnTime, requestedRuns = null, rng }) => {
  const misjudgement = (rng() + rng() - 1) * RUN_JUDGEMENT_ERROR * 2;
  let attempted = 0;
  if (requestedRuns === null) {
    const judged = returnTime + misjudgement - RUN_SAFETY_MARGIN;
    while (attempted < RUN_COMPLETION_TIMES.length && RUN_COMPLETION_TIMES[attempted] <= judged) {
      attempted += 1;
    }
  } else {
    attempted = clamp(Math.floor(requestedRuns), 0, RUN_COMPLETION_TIMES.length);
  }

  let completed = 0;
  while (completed < attempted && RUN_COMPLETION_TIMES[completed] <= returnTime) completed += 1;
  return { runs: completed, isRunOut: completed < attempted, attempted };
};

/** Interpolated fielder positions at time `t`, for rendering `simulateShot().movements`. */
export const getFielderPositions = (movements, t) => {
  if (movements.length === 0) return [];
  let phase = movements[0];
  for (const candidate of movements) if (candidate.startT <= t) phase = candidate;
  const span = phase.endT - phase.startT;
  const progress = span > 0 ? clamp((t - phase.startT) / span, 0, 1) : 1;
  return phase.fielders.map(({ id, from, to }) => ({
    id,
    x: from.x + (to.x - from.x) * progress,
    z: from.z + (to.z - from.z) * progress,
  }));
};
