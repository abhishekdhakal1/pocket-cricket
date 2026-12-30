/**
 * Deterministic 2.5D cricket physics.
 *
 * Coordinates (metres, seconds, right-handed batter):
 *   x: - off side, + leg side (same sign as `delivery.targetX`)
 *   y: height above the ground
 *   z: 0 at the bowler's stumps, 20.12 at the batter's (same axis as `delivery.targetZ`)
 *   t: seconds since the ball left the bowler's hand
 *
 * Wagon wheel (`angleDeg`), clockwise as seen from behind the batter:
 *   0 straight past the bowler | 90 point | 180 behind the keeper | 270 square leg
 *
 * Typical use:
 *   const ball = simulateDelivery(delivery);          // animate ball.path
 *   const swingOffsetMs = (swingT - ball.contact.t) * 1000;
 *   const outcome = resolveShot(delivery, { swingOffsetMs, aimAngleDeg, shotType });
 *   samplePath(outcome.ballPath, t);                  // same clock, so no jump at contact
 *
 * Determinism rules for anyone editing this file:
 *   - Randomness only through createRng(seed, stream). Never Math.random or Date.now.
 *   - Fixed time steps only. Never feed frame times into the simulation.
 *   - No Math.sin/cos/exp/pow/hypot or `**`. Their precision is implementation-defined, so two
 *     WebView versions may disagree. Use + - * /, Math.sqrt and sinDeg/cosDeg from this file.
 *
 * Model: gravity, quadratic drag, swing as a lateral acceleration that builds during flight,
 * and seam/spin as a change of direction at the bounce. Spin rate, Magnus lift, wind and pitch
 * wear are not modelled. Wides, no-balls, byes and stumpings are absent because the shared
 * contract has no way to express them.
 */

import { createDeliveryPayload, createShotOutcome } from '../types/gameContract.js';
import {
  FIELD,
  fieldAfterDeflection,
  getFieldSetting,
  getReturnTime,
  planFielding,
  resolveRunning,
} from './fieldingAI.js';

export const PITCH = Object.freeze({
  LENGTH: FIELD.PITCH_LENGTH,
  HALF_WIDTH: 1.525,
  POPPING_CREASE: 1.22,
  STUMP_HEIGHT: 0.711,
  STUMP_HALF_WIDTH: 0.1143,
  BALL_RADIUS: 0.036,
  CONTACT_Z: 18.7,
  /** Metres either side of middle stump that targetX = -1 / +1 maps to. */
  TARGET_X_SCALE: 0.75,
  MIN_TARGET_Z: 4,
  MAX_TARGET_Z: 19.8,
});

/**
 * Per-type tuning. `speed` is the allowed km/h range, `swing` the peak lateral acceleration
 * (m/s^2) and `turn` the direction change at the bounce (degrees). + is towards leg.
 */
export const DELIVERY_PROFILES = Object.freeze({
  outswinger: { speed: [115, 150], swing: [-6, -3.5], turn: [-0.5, 0.2] },
  inswing_yorker: { speed: [115, 150], swing: [3.5, 6], turn: [-0.2, 0.4] },
  cutter: { speed: [115, 150], swing: [-0.5, 0.5], turn: [1.2, 2.4] },
  leg_spin: { speed: [75, 100], swing: [0.4, 1.2], turn: [-5, -2.5] },
  googly: { speed: [75, 100], swing: [-1, -0.3], turn: [2, 4.2] },
});

/** Largest |swingOffsetMs| for each timing grade. Anything beyond `mistimed` is a miss. */
export const TIMING_WINDOWS_MS = Object.freeze({ perfect: 28, good: 65, mistimed: 120 });

const RELEASE_EFFECTS = {
  perfect: { lengthShift: 0, scatter: 0.08, movement: 1, pace: 1 },
  good: { lengthShift: 0, scatter: 0.3, movement: 0.8, pace: 0.99 },
  early: { lengthShift: 1.8, scatter: 0.5, movement: 0.5, pace: 0.96 },
  late: { lengthShift: -2.4, scatter: 0.5, movement: 0.5, pace: 0.96 },
};

const GRAVITY = 9.81;
const DRAG = 0.0069;
const DELIVERY_DT = 1 / 240;
const SHOT_DT = 1 / 120;
const MAX_DELIVERY_TIME = 4;
const MAX_SHOT_TIME = 14;
const RELEASE_POINT = { x: -0.5, y: 2.1, z: 1 };
const MIDDLE_HALF_WIDTH = 0.042;
const EDGE_HALF_WIDTH = 0.066;
const BAT_REACH_X = 1.25;
const BAT_REACH_Y = 2.1;
const STUMP_HIT_X = PITCH.STUMP_HALF_WIDTH + PITCH.BALL_RADIUS;
const STUMP_HIT_Y = PITCH.STUMP_HEIGHT + PITCH.BALL_RADIUS;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
const lerp = (a, b, f) => a + (b - a) * f;
/** Adding 0 turns -0 into 0, so values survive serialisation unchanged. */
const round = (value, scale) => Math.round(value * scale) / scale + 0;

// ---------------------------------------------------------------------------
// Deterministic maths and RNG
// ---------------------------------------------------------------------------

const normaliseAngle = (deg) => {
  const wrapped = deg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
};

/** Sine of an angle in degrees, identical on every IEEE-754 engine. */
export const sinDeg = (deg) => {
  let d = normaliseAngle(deg);
  if (d > 270) d -= 360;
  else if (d > 90) d = 180 - d;
  const x = d * 0.017453292519943295;
  const s = x * x;
  return (
    x *
    (1 -
      (s / 6) *
        (1 -
          (s / 20) *
            (1 - (s / 42) * (1 - (s / 72) * (1 - (s / 110) * (1 - (s / 156) * (1 - s / 210)))))))
  );
};

export const cosDeg = (deg) => sinDeg(deg + 90);

const hashString = (text) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
};

/**
 * Seeded generator returning [0, 1) (mulberry32). Each named stream is independent, so adding
 * a roll to one system never changes the results of another.
 */
export const createRng = (seed, stream = '') => {
  let state = hashString(`${seed}|${stream}`);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

const between = (rng, min, max) => lerp(min, max, rng());

/** Approximately normal, mean 0, sd 1, bounded to about 3.5 either way. */
const gaussian = (rng) => (rng() + rng() + rng() + rng() - 2) * 1.7320508075688772;

// ---------------------------------------------------------------------------
// Debugging and desync detection
// ---------------------------------------------------------------------------

let logger = null;

/** Receives every trace event, e.g. setPhysicsLogger(console.debug). Pass null to disable. */
export const setPhysicsLogger = (listener) => {
  logger = typeof listener === 'function' ? listener : null;
};

const createTrace = (seed) => {
  const events = [];
  const log = (event, data = {}) => {
    const entry = { event, seed, ...data };
    events.push(entry);
    logger?.(entry);
  };
  return { events, log };
};

const canonicalise = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${key}:${canonicalise(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

/** Short fingerprint of a payload or outcome. Peers compare these to detect a desync. */
export const computeChecksum = (value) =>
  hashString(canonicalise(value)).toString(16).padStart(8, '0');

// ---------------------------------------------------------------------------
// Perspective projection
// ---------------------------------------------------------------------------

/**
 * Broadcast camera behind the batter, looking down the pitch at the bowler. From here a
 * right-hander's off side is on the right of the screen, so +x (leg) is drawn to the left.
 */
export const createCamera = ({
  width,
  height,
  x = 0,
  y = 3.4,
  z = PITCH.LENGTH + 7,
  tiltDeg = 11,
  focal = Math.min(height * 0.9, width * 1.9),
  horizonY = 0.42,
}) => ({
  x,
  y,
  z,
  focal,
  centreX: width / 2,
  centreY: height * horizonY,
  sinTilt: sinDeg(tiltDeg),
  cosTilt: cosDeg(tiltDeg),
});

const NEAR_PLANE = 0.5;

/**
 * Projects a world point to canvas pixels. `scale` is pixels per metre at that depth. When
 * `visible` is false the point is at or behind the camera and must not be drawn.
 */
export const projectPoint = (point, camera) => {
  const forward = camera.z - point.z;
  const up = point.y - camera.y;
  const depth = forward * camera.cosTilt - up * camera.sinTilt;
  const rise = up * camera.cosTilt + forward * camera.sinTilt;
  const scale = camera.focal / Math.max(depth, NEAR_PLANE);
  return {
    x: camera.centreX - (point.x - camera.x) * scale,
    y: camera.centreY - rise * scale,
    scale,
    depth,
    visible: depth > NEAR_PLANE,
  };
};

/** Projects the ball's shadow: the point on the ground directly beneath it. */
export const projectShadow = (point, camera) =>
  projectPoint({ x: point.x, y: 0, z: point.z }, camera);

// ---------------------------------------------------------------------------
// Ball paths
// ---------------------------------------------------------------------------

const toPathPoint = ({ x, y, z, t }) => ({
  x: round(x, 1000),
  y: round(y, 1000),
  z: round(z, 1000),
  t: round(t, 10000),
});

/** Thins samples for rendering and network use, always keeping bounces and both ends. */
const toBallPath = (samples, stride) => {
  const path = [];
  samples.forEach((sample, index) => {
    if (index % stride !== 0 && !sample.key && index !== samples.length - 1) return;
    const point = toPathPoint(sample);
    if (path.length === 0 || point.t > path[path.length - 1].t) path.push(point);
  });
  return path;
};

/** Ball position at time `t`, interpolated and clamped to the ends of the path. */
export const samplePath = (path, t) => {
  if (path.length === 0) return null;
  if (t <= path[0].t) return { ...path[0] };
  const last = path[path.length - 1];
  if (t >= last.t) return { ...last };
  let low = 0;
  let high = path.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (path[middle].t <= t) low = middle;
    else high = middle;
  }
  const a = path[low];
  const b = path[high];
  const f = (t - a.t) / (b.t - a.t);
  return { x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), z: lerp(a.z, b.z, f), t };
};

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

const speedOf = ({ vx, vy, vz }) => Math.sqrt(vx * vx + vy * vy + vz * vz);

/** Validates and clamps a payload into the contract's ranges. */
export const normaliseDelivery = (delivery) => {
  if (!Number.isFinite(delivery?.seed)) {
    // The contract would default to Date.now(), which differs on each peer.
    throw new TypeError('delivery.seed must be a finite number shared by both peers');
  }
  const deliveryType = Object.hasOwn(DELIVERY_PROFILES, delivery.deliveryType)
    ? delivery.deliveryType
    : 'outswinger';
  const [minSpeed, maxSpeed] = DELIVERY_PROFILES[deliveryType].speed;
  return createDeliveryPayload({
    seed: delivery.seed,
    deliveryType,
    speedKmh: clamp(finiteOr(delivery.speedKmh, 135), minSpeed, maxSpeed),
    targetX: clamp(finiteOr(delivery.targetX, 0), -1, 1),
    targetZ: clamp(finiteOr(delivery.targetZ, 14), PITCH.MIN_TARGET_Z, PITCH.MAX_TARGET_Z),
    releaseTiming: Object.hasOwn(RELEASE_EFFECTS, delivery.releaseTiming)
      ? delivery.releaseTiming
      : 'good',
  });
};

/** Advances free flight by one step, stopping exactly on the ground if it is reached. */
const stepFlight = (ball, dt, lateralAccel) => {
  const drag = DRAG * speedOf(ball);
  const vx = ball.vx + (lateralAccel - drag * ball.vx) * dt;
  const vy = ball.vy - (GRAVITY + drag * ball.vy) * dt;
  const vz = ball.vz - drag * ball.vz * dt;
  const y = ball.y + vy * dt;
  const landed = y < PITCH.BALL_RADIUS && vy < 0;
  const f = landed ? clamp((ball.y - PITCH.BALL_RADIUS) / (ball.y - y), 0, 1) : 1;
  return {
    ball: {
      x: ball.x + vx * dt * f,
      y: landed ? PITCH.BALL_RADIUS : y,
      z: ball.z + vz * dt * f,
      t: ball.t + dt * f,
      vx,
      vy,
      vz,
    },
    landed,
  };
};

const swingAt = (z, peak) => peak * clamp((z - RELEASE_POINT.z) / 10, 0, 1);

const launch = (speed, vx, vy) => ({
  ...RELEASE_POINT,
  t: 0,
  vx,
  vy,
  vz: Math.sqrt(Math.max(1, speed * speed - vx * vx - vy * vy)),
});

const flyToGround = (ball, swing) => {
  let current = ball;
  while (current.t < MAX_DELIVERY_TIME) {
    const step = stepFlight(current, DELIVERY_DT, swingAt(current.z, swing));
    current = step.ball;
    if (step.landed) break;
  }
  return current;
};

/** Finds the release velocity that pitches the ball on target, allowing for drag and swing. */
const aimDelivery = (speed, targetX, targetZ, swing) => {
  let vx = 0;
  let vy = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    let low = -14;
    let high = 5;
    for (let i = 0; i < 14; i += 1) {
      vy = (low + high) / 2;
      if (flyToGround(launch(speed, vx, vy), swing).z < targetZ) low = vy;
      else high = vy;
    }
    const landing = flyToGround(launch(speed, vx, vy), swing);
    vx += (targetX - landing.x) / landing.t;
  }
  return launch(speed, vx, vy);
};

const crossPlane = (from, to, z) => {
  const f = (z - from.z) / (to.z - from.z);
  return {
    x: lerp(from.x, to.x, f),
    y: lerp(from.y, to.y, f),
    z,
    t: lerp(from.t, to.t, f),
    vx: to.vx,
    vy: to.vy,
    vz: to.vz,
  };
};

const bounceOnPitch = (ball, turnDeg, restitution, grip) => {
  const sin = sinDeg(turnDeg);
  const cos = cosDeg(turnDeg);
  return {
    ...ball,
    vx: (ball.vx * cos + ball.vz * sin) * grip,
    vy: -ball.vy * restitution,
    vz: (ball.vz * cos - ball.vx * sin) * grip,
  };
};

const runDelivery = (rawDelivery) => {
  const delivery = normaliseDelivery(rawDelivery);
  const profile = DELIVERY_PROFILES[delivery.deliveryType];
  const release = RELEASE_EFFECTS[delivery.releaseTiming];
  const rng = createRng(delivery.seed, 'delivery');
  const isSpin = profile.speed[1] <= 100;

  const speedKmh = delivery.speedKmh * release.pace;
  const targetX =
    delivery.targetX * PITCH.TARGET_X_SCALE + gaussian(rng) * release.scatter * 0.25;
  const targetZ = clamp(
    delivery.targetZ + release.lengthShift + gaussian(rng) * release.scatter,
    PITCH.MIN_TARGET_Z,
    PITCH.MAX_TARGET_Z,
  );
  const swing = between(rng, profile.swing[0], profile.swing[1]) * release.movement;
  const turnDeg = between(rng, profile.turn[0], profile.turn[1]) * release.movement;
  const restitution = between(rng, 0.5, 0.6) + (isSpin ? 0.06 : 0);
  const grip = between(rng, 0.84, 0.9) - (isSpin ? 0.06 : 0);

  const endZ = getFieldSetting(delivery.deliveryType).find(({ id }) => id === 'keeper').z;
  let ball = aimDelivery(speedKmh / 3.6, targetX, targetZ, swing);
  const samples = [{ ...ball, key: true }];
  let bounce = null;
  let contact = null;
  let stumps = null;

  while (ball.t < MAX_DELIVERY_TIME && ball.z < endZ) {
    const lateral = swingAt(ball.z, swing) * (bounce ? 0.2 : 1);
    const step = stepFlight(ball, DELIVERY_DT, lateral);
    const next = step.ball;
    if (!contact && next.z >= PITCH.CONTACT_Z) {
      contact = crossPlane(ball, next, PITCH.CONTACT_Z);
      samples.push({ ...contact, key: true });
    }
    if (!stumps && next.z >= PITCH.LENGTH) {
      stumps = crossPlane(ball, next, PITCH.LENGTH);
      samples.push({ ...stumps, key: true });
      if (Math.abs(stumps.x) <= STUMP_HIT_X && stumps.y <= STUMP_HIT_Y) break;
    }
    ball = next;
    if (step.landed) {
      ball = bounceOnPitch(ball, bounce ? 0 : turnDeg, restitution, grip);
      bounce ??= { x: next.x, y: next.y, z: next.z, t: next.t, vx: next.vx, vz: next.vz };
    }
    samples.push({ ...ball, key: step.landed });
  }

  const hitsStumps = Math.abs(stumps.x) <= STUMP_HIT_X && stumps.y <= STUMP_HIT_Y;
  const pitchedBeforeBat = bounce !== null && bounce.t < contact.t;
  // How far the ball moved off the straight line the batter would have read at the bounce.
  const deviation = pitchedBeforeBat
    ? contact.x - (bounce.x + (bounce.vx / bounce.vz) * (contact.z - bounce.z))
    : 0;
  return { delivery, samples, bounce, contact, hitsStumps, pitchedBeforeBat, deviation, speedKmh };
};

/**
 * Simulates the ball as if no shot is played. Same payload, same result on every peer.
 *
 * `path` ends at the stumps if it hits them, otherwise at the keeper. `contact.t` is the ideal
 * moment to swing. `bounce` is where the ball actually pitched, after release error.
 */
export const simulateDelivery = (rawDelivery) => {
  const { delivery, samples, bounce, contact, hitsStumps, speedKmh } = runDelivery(rawDelivery);
  return {
    delivery,
    path: toBallPath(samples, 4),
    bounce: bounce && toPathPoint(bounce),
    contact: toPathPoint(contact),
    hitsStumps,
    speedKmh: round(speedKmh, 10),
  };
};

// ---------------------------------------------------------------------------
// Batting
// ---------------------------------------------------------------------------

/** Grades a swing. Negative offsets are early, positive are late. */
export const classifyTiming = (swingOffsetMs) => {
  if (!Number.isFinite(swingOffsetMs)) return 'miss';
  const size = Math.abs(swingOffsetMs);
  if (size <= TIMING_WINDOWS_MS.perfect) return 'perfect';
  if (size <= TIMING_WINDOWS_MS.good) return 'good';
  if (size > TIMING_WINDOWS_MS.mistimed) return 'miss';
  return swingOffsetMs < 0 ? 'early' : 'late';
};

const TIMING_EFFECTS = {
  perfect: { power: 1, steer: 0.1, spread: 0.007, misread: 0.05, ground: [1, 4], loft: [31, 38] },
  good: { power: 0.84, steer: 0.3, spread: 0.014, misread: 0.09, ground: [0, 7], loft: [27, 45] },
  early: { power: 0.6, steer: 0.35, spread: 0.028, misread: 0.18, ground: [0, 17], loft: [20, 60] },
  late: { power: 0.56, steer: 0.35, spread: 0.028, misread: 0.18, ground: [0, 15], loft: [22, 64] },
};

/**
 * Validates batter input. This shape is engine-local because the shared contract does not
 * define one: { swingOffsetMs, aimAngleDeg, shotType, requestedRuns }.
 */
const normaliseShot = (shot) => ({
  swingOffsetMs: Number.isFinite(shot?.swingOffsetMs) ? Math.round(shot.swingOffsetMs) : null,
  aimAngleDeg: normaliseAngle(Math.round(finiteOr(shot?.aimAngleDeg, 0))),
  shotType: ['grounded', 'lofted', 'leave'].includes(shot?.shotType) ? shot.shotType : 'grounded',
  requestedRuns: Number.isFinite(shot?.requestedRuns) ? shot.requestedRuns : null,
});

/** Resolves bat on ball. Returns null for no contact, else the ball's exit state. */
const strikeBall = (ball, shot, timing, rng) => {
  const effect = TIMING_EFFECTS[timing];
  const { contact, deviation } = ball;
  const incoming = speedOf(contact);
  const rolls = {
    centre: gaussian(rng),
    elevation: rng(),
    direction: gaussian(rng),
    edgeAngle: rng(),
    edgeLift: rng(),
    edgePace: rng(),
  };

  if (Math.abs(contact.x) > BAT_REACH_X || contact.y > BAT_REACH_Y) return null;

  const isLegSide = shot.aimAngleDeg > 180;
  const isAcrossLine = isLegSide ? contact.x < -0.25 : contact.x > 0.25;
  // Where the ball meets the blade: 0 is the middle, negative the outside edge.
  const offset =
    deviation * effect.misread + rolls.centre * effect.spread * (isAcrossLine ? 1.5 : 1);
  const offCentre = Math.abs(offset);
  if (offCentre > EDGE_HALF_WIDTH) return null;

  let angleDeg;
  let elevation;
  let speed;
  const isEdge = offCentre > MIDDLE_HALF_WIDTH;
  if (isEdge) {
    const isOutside = offset < 0;
    speed = incoming * lerp(0.65, 0.88, rolls.edgePace);
    angleDeg = isOutside
      ? 180 - lerp(1, 24, rolls.edgeAngle)
      : 180 + lerp(1, 38, rolls.edgeAngle);
    elevation = isOutside ? lerp(-6, 16, rolls.edgeLift) : lerp(-14, 6, rolls.edgeLift);
  } else {
    angleDeg = normaliseAngle(
      shot.aimAngleDeg + shot.swingOffsetMs * effect.steer + rolls.direction * 2,
    );
    const [low, high] = shot.shotType === 'lofted' ? effect.loft : effect.ground;
    elevation = lerp(low, high, rolls.elevation);
    // Shots behind square use the bowler's pace rather than a full swing.
    const behind = Math.max(0, -cosDeg(angleDeg));
    const batSpeed = (shot.shotType === 'lofted' ? 24.5 : 23) * (1 - 0.5 * behind);
    const restitution = 0.25 + 0.2 * behind;
    const sweetSpot = 1 - 0.2 * (offCentre / MIDDLE_HALF_WIDTH);
    speed =
      (restitution * incoming + (1 + restitution) * batSpeed) *
      effect.power *
      sweetSpot *
      (isAcrossLine ? 0.88 : 1);
  }

  const horizontal = speed * cosDeg(elevation);
  return {
    isEdge,
    angleDeg,
    elevation,
    speed,
    ball: {
      x: contact.x,
      y: Math.max(contact.y, PITCH.BALL_RADIUS),
      z: contact.z,
      t: contact.t,
      vx: -sinDeg(angleDeg) * horizontal,
      vy: speed * sinDeg(elevation),
      vz: -cosDeg(angleDeg) * horizontal,
    },
  };
};

const isPastRope = ({ x, z }) => {
  const dz = z - FIELD.CENTRE_Z;
  return x * x + dz * dz >= FIELD.BOUNDARY_RADIUS * FIELD.BOUNDARY_RADIUS;
};

const ROLL_DECELERATION = 2.2;

/** Flies, bounces and rolls the ball until it stops, crosses the rope or hits the stumps. */
const simulateBattedBall = (start, { canHitStumps = false, hasBounced = false } = {}) => {
  let ball = start;
  let rolling = false;
  let airborne = !hasBounced;
  const endT = start.t + MAX_SHOT_TIME;
  const samples = [{ ...ball, speed: speedOf(ball), airborne, key: true }];
  let end = 'stopped';

  while (ball.t < endT) {
    let landed = false;
    let next;
    if (rolling) {
      const speed = Math.sqrt(ball.vx * ball.vx + ball.vz * ball.vz);
      const slowed = speed - (ROLL_DECELERATION + DRAG * speed * speed) * SHOT_DT;
      if (slowed <= 0.2) break;
      const ratio = slowed / speed;
      const vx = ball.vx * ratio;
      const vz = ball.vz * ratio;
      next = {
        x: ball.x + vx * SHOT_DT,
        y: PITCH.BALL_RADIUS,
        z: ball.z + vz * SHOT_DT,
        t: ball.t + SHOT_DT,
        vx,
        vy: 0,
        vz,
      };
    } else {
      const step = stepFlight(ball, SHOT_DT, 0);
      next = step.ball;
      landed = step.landed;
      if (landed) {
        const reboundVy = -next.vy * 0.42;
        rolling = reboundVy < 0.6;
        const grip = rolling ? 0.94 : 0.82;
        next = { ...next, vx: next.vx * grip, vy: rolling ? 0 : reboundVy, vz: next.vz * grip };
      }
    }

    if (canHitStumps && ball.z < PITCH.LENGTH && next.z >= PITCH.LENGTH) {
      const crossing = crossPlane(ball, next, PITCH.LENGTH);
      if (Math.abs(crossing.x) <= STUMP_HIT_X && crossing.y <= STUMP_HIT_Y) {
        samples.push({ ...crossing, speed: speedOf(crossing), airborne, key: true });
        end = 'stumps';
        break;
      }
    }

    ball = next;
    if (landed) airborne = false;
    samples.push({ ...ball, speed: speedOf(ball), airborne, key: landed });
    if (isPastRope(ball)) {
      end = airborne ? 'six' : 'four';
      break;
    }
  }
  return { samples, end };
};

/** Carries a six on to its landing point so the renderer does not cut it off at the rope. */
const flyBeyondRope = (last) => {
  const samples = [];
  let ball = last;
  while (ball.t < last.t + 3) {
    const step = stepFlight(ball, SHOT_DT, 0);
    ball = step.ball;
    samples.push(ball);
    if (step.landed) break;
  }
  return samples;
};

const deflectOffFielder = (sample, isDrop, rng) => {
  const turn = between(rng, -70, 70);
  const keep = between(rng, 0.15, 0.35);
  const sin = sinDeg(turn);
  const cos = cosDeg(turn);
  return {
    x: sample.x,
    y: Math.max(sample.y, PITCH.BALL_RADIUS),
    z: sample.z,
    t: sample.t,
    vx: (sample.vx * cos - sample.vz * sin) * keep,
    vy: isDrop ? between(rng, 0.5, 2.5) : between(rng, 0, 1),
    vz: (sample.vx * sin + sample.vz * cos) * keep,
  };
};

/** The ball beat the bat: decides between lbw, a pad block, bowled and through to the keeper. */
const resolveMiss = (ball, isLeave, rng) => {
  const { bounce, contact, hitsStumps, pitchedBeforeBat, samples } = ball;
  const padCentre = between(rng, -0.24, 0.14);
  const hitsPad = Math.abs(contact.x - padCentre) <= 0.13 && contact.y <= 0.65;
  if (!hitsPad) return { wicketType: hitsStumps ? 'bowled' : null, samples };

  const pitchedInLine = !pitchedBeforeBat || bounce.x <= STUMP_HIT_X;
  // Outside off is only in play for lbw when no shot is offered.
  const struckInLine = contact.x <= STUMP_HIT_X && (isLeave || contact.x >= -STUMP_HIT_X);
  return {
    wicketType: hitsStumps && pitchedInLine && struckInLine ? 'lbw' : null,
    samples: samples.filter(({ t }) => t <= contact.t),
  };
};

/** Plays a struck ball out against the field, including one drop or misfield. */
const playOutField = (strike, delivery, requestedRuns, log) => {
  const rng = createRng(delivery.seed, 'fielding');
  const contactT = strike.ball.t;
  const movements = [];
  let played = [];
  let field = getFieldSetting(delivery.deliveryType);
  let flight = simulateBattedBall(strike.ball, { canHitStumps: strike.isEdge });
  let startT = contactT;

  for (let attempt = 0; ; attempt += 1) {
    const isRebound = attempt > 0;
    const { intercept, movement } = planFielding({
      samples: flight.samples,
      field,
      startT,
      rng,
      allowCatch: !isRebound,
      guaranteed: isRebound,
    });
    movements.push(movement);

    if (!intercept) {
      played = played.concat(flight.samples);
      log('unfielded', { end: flight.end });
      if (flight.end === 'stumps') return { runs: 0, wicketType: 'bowled', samples: played, movements };
      if (flight.end === 'six') played = played.concat(flyBeyondRope(played[played.length - 1]));
      const boundary = { four: 4, six: 6 }[flight.end] ?? 0;
      return { runs: boundary, wicketType: null, samples: played, movements };
    }

    const { sample, fielder, isCatch, success, stretch } = intercept;
    played = played.concat(flight.samples.filter(({ t }) => t <= sample.t));
    log(isCatch ? 'catch_attempt' : 'field_attempt', {
      fielder: fielder.id,
      t: round(sample.t, 1000),
      stretch: round(stretch, 100),
      chance: round(intercept.chance, 100),
      success,
    });

    if (success && isCatch) return { runs: 0, wicketType: 'caught', samples: played, movements };
    if (success) {
      const returnTime = getReturnTime(intercept, contactT);
      const running = resolveRunning({ returnTime, requestedRuns, rng });
      log('running', { returnTime: round(returnTime, 100), ...running });
      return {
        runs: running.runs,
        wicketType: running.isRunOut ? 'runout' : null,
        samples: played,
        movements,
      };
    }

    field = fieldAfterDeflection(movement, fielder.id);
    startT = sample.t;
    flight = simulateBattedBall(deflectOffFielder(sample, isCatch, rng), { hasBounced: true });
  }
};

/**
 * Resolves a ball and returns the contract outcome plus data for rendering and debugging.
 *
 * @param {object} rawDelivery DeliveryPayload from the shared contract.
 * @param {object} rawShot
 * @param {number|null} rawShot.swingOffsetMs Swing time minus `contact.t`, in ms. - is early.
 * @param {number} rawShot.aimAngleDeg Intended wagon-wheel angle.
 * @param {'grounded'|'lofted'|'leave'} rawShot.shotType
 * @param {number|null} [rawShot.requestedRuns] null = batters judge, 0 = stay, 1-3 = force.
 * @returns {{ outcome, contactT, isEdge, movements, trace }} Only `outcome` is contract data.
 *   Pass `movements` to getFielderPositions; it is empty when the bat misses.
 */
export const simulateShot = (rawDelivery, rawShot) => {
  const ball = runDelivery(rawDelivery);
  const { delivery, contact } = ball;
  const shot = normaliseShot(rawShot);
  const { events, log } = createTrace(delivery.seed);
  const rng = createRng(delivery.seed, 'shot');
  const isLeave = shot.shotType === 'leave';
  const timing = isLeave ? 'miss' : classifyTiming(shot.swingOffsetMs);

  log('delivery', {
    type: delivery.deliveryType,
    contact: toPathPoint(contact),
    deviation: round(ball.deviation, 1000),
    hitsStumps: ball.hitsStumps,
  });

  const strike = timing === 'miss' ? null : strikeBall(ball, shot, timing, rng);
  if (!strike) {
    const miss = resolveMiss(ball, isLeave, createRng(delivery.seed, 'pads'));
    log('miss', { isLeave, wicketType: miss.wicketType });
    const outcome = createShotOutcome({
      isWicket: miss.wicketType !== null,
      wicketType: miss.wicketType,
      timing: 'miss',
      shotType: shot.shotType,
      angleDeg: 0,
      ballPath: toBallPath(miss.samples, 4),
    });
    log('outcome', { checksum: computeChecksum(outcome) });
    return { outcome, contactT: round(contact.t, 10000), isEdge: false, movements: [], trace: events };
  }

  log('contact', {
    timing,
    isEdge: strike.isEdge,
    angleDeg: round(strike.angleDeg, 10),
    elevation: round(strike.elevation, 10),
    speed: round(strike.speed, 10),
  });
  const play = playOutField(strike, delivery, shot.requestedRuns, log);
  const approach = toBallPath(ball.samples.filter(({ t }) => t < contact.t), 4);
  const struck = toBallPath(play.samples, 4).filter(
    ({ t }) => t > approach[approach.length - 1].t,
  );
  const outcome = createShotOutcome({
    runs: play.runs,
    isWicket: play.wicketType !== null,
    wicketType: play.wicketType,
    timing,
    shotType: shot.shotType,
    angleDeg: normaliseAngle(round(strike.angleDeg, 10)),
    ballPath: approach.concat(struck),
  });
  log('outcome', { checksum: computeChecksum(outcome) });
  return {
    outcome,
    contactT: round(contact.t, 10000),
    isEdge: strike.isEdge,
    movements: play.movements,
    trace: events,
  };
};

/** Resolves a ball to a plain ShotOutcome, ready to broadcast. See simulateShot for inputs. */
export const resolveShot = (delivery, shot) => simulateShot(delivery, shot).outcome;
