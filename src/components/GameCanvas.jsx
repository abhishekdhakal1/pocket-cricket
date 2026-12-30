/**
 * GameCanvas: draws the match and plays each ball back, with sound, result banner and replay.
 *
 * It only displays results and never decides them. Ball positions come from simulateDelivery()
 * and `outcome.ballPath`, which share one clock (t = 0 at release), so the ball carries on
 * smoothly when the outcome arrives.
 *
 * Life of a ball:
 *   1. Set `delivery` and `startedAt` (performance.now() time of release, ideally about 1200 ms
 *      ahead for the run-up) and clear `outcome`.
 *   2. Set `outcome` (and `movements` if available) once the shot is resolved.
 *   3. onResult fires when the result becomes visible: update the score here.
 *   4. onComplete fires after any wicket/six replay: start the next ball here.
 *
 * Multiplayer: set `isRemoteBatter` on the bowler's device. The ball then slows just before the
 * bat until the outcome arrives, instead of passing the bat and jumping back.
 *
 * The canvas fills its parent, so give the parent a size. It stops drawing when nothing moves
 * and lowers its resolution if the device cannot keep up.
 */

import { useEffect, useRef, useState } from 'react';
import {
  PITCH,
  createCamera,
  projectPoint,
  projectShadow,
  samplePath,
  simulateDelivery,
} from '../engine/cricketPhysics.js';
import {
  FIELD,
  RUN_COMPLETION_TIMES,
  getFielderPositions,
  getFieldSetting,
} from '../engine/fieldingAI.js';
import { soundFX } from '../engine/soundFX.js';

const THEMES = {
  standard: {
    skyTop: '#2b6cb0',
    skyBottom: '#bfe3f7',
    outside: '#2c5b34',
    turf: ['#3f8f45', '#4a9d50'],
    pitch: '#cdb07a',
    pitchWorn: '#bb9a62',
    line: '#ffffff',
    rope: '#ffffff',
    stands: ['#34425a', '#3d4d68'],
    crowd: ['#f4d35e', '#ee6c4d', '#e0fbfc', '#98c1d9', '#ffffff'],
    screen: '#10202c',
    stump: '#f6d365',
    fielder: '#1f4e9c',
    batter: '#f2b705',
    trousers: '#e9edf2',
    skin: '#a86f48',
    ball: '#ffffff',
    trail: 'rgba(255, 244, 180, 0.9)',
    marker: '#d7263d',
    shadow: 'rgba(0, 0, 0, 0.4)',
    panel: 'rgba(8, 22, 14, 0.78)',
  },
  highContrast: {
    skyTop: '#000000',
    skyBottom: '#000000',
    outside: '#000000',
    turf: ['#0a2a10', '#0a2a10'],
    pitch: '#4a4a4a',
    pitchWorn: '#3a3a3a',
    line: '#ffffff',
    rope: '#ffffff',
    stands: ['#1a1a1a', '#1a1a1a'],
    crowd: ['#555555'],
    screen: '#000000',
    stump: '#ffffff',
    fielder: '#00d5ff',
    batter: '#ffff00',
    trousers: '#ffffff',
    skin: '#ffffff',
    ball: '#ff9d00',
    trail: '#ff9d00',
    marker: '#ff00ff',
    shadow: '#000000',
    panel: '#000000',
  },
};

const RUN_COLOURS = { 0: '#9fb3a8', 1: '#ffffff', 2: '#ffffff', 3: '#7fd3ff', 4: '#ffd23f', 6: '#ff5a5f' };

const RUN_UP_SECONDS = 1.2;
const LATE_SWING_ALLOWANCE = 0.2;
const REMOTE_SLOWDOWN = 0.2;
const WAITING_NOTICE_SECONDS = 0.6;
const RESULT_SECONDS = 1.3;
const THROW_SPEED = 28;
const PICKUP_TIME = 0.65;
const TIMING_SHIFT = { early: -0.08, good: 0, perfect: 0, late: 0.08, miss: 0 };

const STRIKER = { x: 0.42, z: 18.75 };
const NON_STRIKER = { x: 1.3, z: 1.1 };
const BASE_VIEW = { x: 0, y: 3.4, z: PITCH.LENGTH + 7, tiltDeg: 11 };

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const lerp = (a, b, f) => a + (b - a) * f;
const smooth = (from, to, t) => {
  const f = clamp((t - from) / (to - from), 0, 1);
  return f * f * (3 - 2 * f);
};
const flatDistance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const noop = () => {};

// ---------------------------------------------------------------------------
// Results and playback timeline
// ---------------------------------------------------------------------------

const WICKET_TITLES = { bowled: 'BOWLED!', caught: 'CAUGHT!', lbw: 'LBW!', runout: 'RUN OUT!' };
const TIMING_NOTES = {
  early: 'Too early',
  good: 'Good timing',
  perfect: 'Perfect timing',
  late: 'Too late',
  miss: 'Missed it',
};

const describeRuns = (runs) => (runs === 1 ? '1 run' : `${runs} runs`);

const describeOutcome = ({ runs, isWicket, wicketType, timing, shotType }) => {
  const note = shotType === 'leave' ? 'Left alone' : TIMING_NOTES[timing];
  if (isWicket) {
    const extra = runs > 0 ? `${describeRuns(runs)} completed` : note;
    return { title: WICKET_TITLES[wicketType] ?? 'OUT!', note: extra, tone: 'wicket' };
  }
  if (runs === 6) return { title: 'SIX!', note, tone: 'six' };
  if (runs === 4) return { title: 'FOUR!', note, tone: 'four' };
  return { title: runs === 0 ? 'Dot ball' : describeRuns(runs), note, tone: 'plain' };
};

const isPastRope = ({ x, z }) => Math.hypot(x, z - FIELD.CENTRE_Z) >= FIELD.BOUNDARY_RADIUS - 0.5;

/** Moves the nearest fielder to the ball when only the bare contract outcome is available. */
const guessMovements = (delivery, outcome, contactT) => {
  const last = outcome.ballPath[outcome.ballPath.length - 1];
  const field = getFieldSetting(delivery.deliveryType);
  const isFielded = outcome.wicketType !== 'bowled' && outcome.runs < 4;
  const nearest = field.reduce((a, b) => (flatDistance(b, last) < flatDistance(a, last) ? b : a));
  return [
    {
      startT: contactT,
      endT: last.t,
      fielders: field.map(({ id, x, z }) => ({
        id,
        from: { x, z },
        to: isFielded && id === nearest.id ? { x: last.x, z: last.z } : { x, z },
      })),
    },
  ];
};

/** Works out when everything visible or audible happens for one resolved ball. */
const buildTimeline = (sim, outcome, movements) => {
  const path = outcome.ballPath.length > 0 ? outcome.ballPath : sim.path;
  const last = path[path.length - 1];
  const contactT = sim.contact.t;
  const isHit = outcome.timing !== 'miss';
  const isRunOut = outcome.wicketType === 'runout';
  const runsRun = outcome.runs < 4 ? outcome.runs + (isRunOut ? 1 : 0) : 0;

  let throwIn = null;
  if (isHit && outcome.runs < 4 && (!outcome.isWicket || isRunOut)) {
    const z = Math.abs(last.z) < Math.abs(last.z - PITCH.LENGTH) ? 0 : PITCH.LENGTH;
    const flight = flatDistance(last, { x: 0, z }) / THROW_SPEED;
    // The contract has no throw time, so never let the ball beat a run that was completed.
    const earliest =
      outcome.runs > 0 ? contactT + RUN_COMPLETION_TIMES[outcome.runs - 1] + 0.25 : 0;
    const endT = Math.max(last.t + PICKUP_TIME + flight, earliest);
    throwIn = { z, startT: endT - flight, endT };
  }

  let bails = null;
  if (outcome.wicketType === 'bowled') bails = { z: PITCH.LENGTH, t: last.t };
  if (isRunOut && throwIn) bails = { z: throwIn.z, t: throwIn.endT };

  let resultT = last.t + 0.15;
  if (bails) resultT = bails.t + 0.1;
  else if (outcome.runs >= 4) resultT = path.find(isPastRope)?.t ?? last.t;
  else if (outcome.runs > 0) resultT = contactT + RUN_COMPLETION_TIMES[outcome.runs - 1];

  const events = [];
  if (sim.bounce && (!isHit || sim.bounce.t < contactT)) {
    events.push({ t: sim.bounce.t, play: () => soundFX.playBounce() });
  }
  if (isHit) events.push({ t: contactT, play: () => soundFX.playBatCrack(outcome.timing) });
  if (bails) events.push({ t: bails.t, play: () => soundFX.playStumpRattle() });

  return {
    path,
    contactT,
    isHit,
    isRunOut,
    runsRun,
    swingT:
      outcome.shotType === 'leave' ? null : contactT + (TIMING_SHIFT[outcome.timing] ?? 0),
    isLofted: outcome.shotType === 'lofted',
    throwIn,
    bails,
    resultT,
    endT: Math.max(resultT + RESULT_SECONDS, last.t + 0.3),
    lastT: last.t,
    events,
    movements: isHit
      ? movements?.length > 0
        ? movements
        : guessMovements(sim.delivery, outcome, contactT)
      : [],
  };
};

const crowdLevel = (outcome) => {
  if (outcome.isWicket) return 'wicket';
  if (outcome.runs === 6) return 'six';
  if (outcome.runs === 4) return 'four';
  return outcome.runs > 0 ? 'ripple' : null;
};

const deservesReplay = (outcome) => outcome.isWicket || outcome.runs === 6;

/** Replay speed: slow around contact and the finish, brisk in between. */
const replayRate = (t, { contactT, resultT }) => {
  if (t < contactT + 0.3) return 0.3;
  return t > resultT - 0.4 ? 0.4 : 1.5;
};

const ballPositionAt = (t, sim, timeline) => {
  if (t < 0) return null;
  const path = timeline?.path ?? sim.path;
  const throwIn = timeline?.throwIn;
  if (throwIn && t > throwIn.startT) {
    const from = path[path.length - 1];
    const f = clamp((t - throwIn.startT) / (throwIn.endT - throwIn.startT), 0, 1);
    const arc = f * (1 - f) * flatDistance(from, { x: 0, z: throwIn.z }) * 0.25;
    return {
      x: lerp(from.x, 0, f),
      y: lerp(Math.max(from.y, 1.4), 0.5, f) + arc,
      z: lerp(from.z, throwIn.z, f),
    };
  }
  return samplePath(path, t);
};

// ---------------------------------------------------------------------------
// Stadium
// ---------------------------------------------------------------------------

const GROUND_RADIUS = 72.5;
const STAND_SEGMENTS = 72;
const STAND_TIERS = [
  { radius: 72, low: 0, high: 6 },
  { radius: 78, low: 6.5, high: 13 },
];

const ringPoint = (radius, angle, y = 0) => ({
  x: Math.sin(angle) * radius,
  y,
  z: FIELD.CENTRE_Z - Math.cos(angle) * radius,
});

const CROWD = Array.from({ length: 1000 }, (_, index) => {
  const tier = STAND_TIERS[index % 2];
  const angle = index * 2.399963;
  const height = ((index * 0.754877) % 1) * 0.8 + 0.12;
  return {
    ...ringPoint(tier.radius - 0.2, angle, lerp(tier.low, tier.high, height)),
    colour: index % 5,
    phase: index * 1.7,
  };
});

const ROPE_POINTS = Array.from({ length: 121 }, (_, index) =>
  ringPoint(FIELD.BOUNDARY_RADIUS, (index / 120) * Math.PI * 2),
);

/** Fills a world-space polygon, skipping it if any corner is too close to the camera. */
const fillPolygon = (ctx, camera, points, colour, minDepth = 0.6) => {
  const projected = points.map((point) => projectPoint(point, camera));
  if (projected.some(({ depth }) => depth < minDepth)) return;
  ctx.fillStyle = colour;
  ctx.beginPath();
  projected.forEach(({ x, y }, index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.closePath();
  ctx.fill();
};

const strokeWorldLine = (ctx, camera, points, colour, width) => {
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.beginPath();
  let isDrawing = false;
  points.forEach((point) => {
    const { x, y, visible } = projectPoint(point, camera);
    if (visible && isDrawing) ctx.lineTo(x, y);
    else if (visible) ctx.moveTo(x, y);
    isDrawing = visible;
  });
  ctx.stroke();
};

/** True for stands whose back faces the camera; drawing those would block the play. */
const isSeenFromBehind = (point, camera) =>
  (camera.x - point.x) * point.x + (camera.z - point.z) * (point.z - FIELD.CENTRE_Z) > 0;

/** Fills the part of a ground-level circle between two z values. */
const fillDisc = (ctx, camera, radius, z0, z1, colour, steps) => {
  const end = Math.min(z1, FIELD.CENTRE_Z + radius);
  const left = [];
  const right = [];
  for (let step = 0; step <= steps; step += 1) {
    const z = lerp(z0, end, step / steps);
    const halfWidth = Math.sqrt(Math.max(0, radius ** 2 - (z - FIELD.CENTRE_Z) ** 2));
    left.push({ x: halfWidth, y: 0, z });
    right.unshift({ x: -halfWidth, y: 0, z });
  }
  fillPolygon(ctx, camera, left.concat(right), colour, 0.3);
};

const drawStadium = (ctx, camera, { width, height, theme, excitement, now, isLowDetail }) => {
  // The ground can run behind the camera, so stop just in front of it.
  const nearZ = camera.z - 1.5;
  const sky = ctx.createLinearGradient(0, 0, 0, height * 0.35);
  sky.addColorStop(0, theme.skyTop);
  sky.addColorStop(1, theme.skyBottom);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);
  // The disc covers the far half of the ground; everything nearer is filled flat.
  const middleY = projectPoint({ x: 0, y: 0, z: FIELD.CENTRE_Z }, camera).y;
  ctx.fillStyle = theme.outside;
  ctx.fillRect(0, middleY, width, Math.max(0, height - middleY));
  fillDisc(ctx, camera, GROUND_RADIUS, FIELD.CENTRE_Z - GROUND_RADIUS, nearZ, theme.outside, 24);

  for (const { radius, low, high } of [...STAND_TIERS].reverse()) {
    for (let i = 0; i < STAND_SEGMENTS; i += 1) {
      const from = (i / STAND_SEGMENTS) * Math.PI * 2;
      const to = ((i + 1.05) / STAND_SEGMENTS) * Math.PI * 2;
      if (isSeenFromBehind(ringPoint(radius, from), camera)) continue;
      fillPolygon(
        ctx,
        camera,
        [
          ringPoint(radius, from, low),
          ringPoint(radius, to, low),
          ringPoint(radius, to, high),
          ringPoint(radius, from, high),
        ],
        theme.stands[i % 2],
        4,
      );
    }
  }

  theme.crowd.forEach((colour, colourIndex) => {
    ctx.fillStyle = colour;
    for (let i = 0; i < CROWD.length; i += isLowDetail ? 2 : 1) {
      const person = CROWD[i];
      if (person.colour % theme.crowd.length !== colourIndex || person.z > camera.z - 6) continue;
      if (isSeenFromBehind(person, camera)) continue;
      const hop = excitement * Math.abs(Math.sin(now * 9 + person.phase)) * 0.6;
      const { x, y, scale } = projectPoint({ x: person.x, y: person.y + hop, z: person.z }, camera);
      if (x < 0 || x > width) continue;
      const size = clamp(scale * 0.45, 1.5, 6);
      ctx.fillRect(x, y, size, size);
    }
  });

  const radius = FIELD.BOUNDARY_RADIUS;
  const stripe = radius / 7;
  for (let i = 0; i < 14; i += 1) {
    const z0 = FIELD.CENTRE_Z - radius + i * stripe;
    const z1 = Math.min(z0 + stripe, nearZ);
    if (z0 >= nearZ) break;
    fillDisc(ctx, camera, radius, z0, z1, theme.turf[i % 2], 4);
  }

  strokeWorldLine(ctx, camera, ROPE_POINTS, theme.rope, 2.5);
  fillPolygon(
    ctx,
    camera,
    [
      { x: 5, y: 0, z: -57.5 },
      { x: -5, y: 0, z: -57.5 },
      { x: -5, y: 5, z: -57.5 },
      { x: 5, y: 5, z: -57.5 },
    ],
    theme.screen,
  );
};

const groundRect = (x0, x1, z0, z1) => [
  { x: x0, y: 0, z: z0 },
  { x: x1, y: 0, z: z0 },
  { x: x1, y: 0, z: z1 },
  { x: x0, y: 0, z: z1 },
];

const drawPitch = (ctx, camera, theme) => {
  const half = PITCH.HALF_WIDTH;
  fillPolygon(ctx, camera, groundRect(-half, half, -1.5, PITCH.LENGTH + 1.5), theme.pitch);
  fillPolygon(ctx, camera, groundRect(-0.45, 0.45, 2, PITCH.LENGTH - 2), theme.pitchWorn);

  const crease = (x0, x1, z0, z1) =>
    strokeWorldLine(
      ctx,
      camera,
      [
        { x: x0, y: 0, z: z0 },
        { x: x1, y: 0, z: z1 },
      ],
      theme.line,
      clamp(projectPoint({ x: 0, y: 0, z: z0 }, camera).scale * 0.04, 1, 4),
    );
  [
    { stumps: 0, inward: 1 },
    { stumps: PITCH.LENGTH, inward: -1 },
  ].forEach(({ stumps, inward }) => {
    const popping = stumps + inward * PITCH.POPPING_CREASE;
    crease(-1.32, 1.32, stumps, stumps);
    crease(-1.83, 1.83, popping, popping);
    crease(-1.32, -1.32, stumps - inward * 1.2, popping);
    crease(1.32, 1.32, stumps - inward * 1.2, popping);
  });
};

// ---------------------------------------------------------------------------
// Players, stumps and ball
// ---------------------------------------------------------------------------

/** Runs `draw` with the origin at a ground point and one unit equal to one metre, y down. */
const atGround = (ctx, camera, point, draw) => {
  const { x, y, scale, visible } = projectPoint({ x: point.x, y: 0, z: point.z }, camera);
  if (!visible) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  draw(1 / scale);
  ctx.restore();
};

const limb = (ctx, colour, width, points) => {
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.beginPath();
  points.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.stroke();
};

/**
 * Draws a simple player.
 * `stride` is the running phase or null, `crouch` 0..1, `arms` two [x, y] hand positions.
 */
const drawFigure = (ctx, camera, player, theme) => {
  const { depth } = projectPoint({ x: player.x, y: 0, z: player.z }, camera);
  atGround(ctx, camera, player, (pixel) => {
    // Players right in front of the camera fade so they never hide the ball.
    ctx.globalAlpha = player.isFaded ? clamp((depth - 3) / 12, 0.1, 0.3) : 1;
    ctx.fillStyle = theme.shadow;
    ctx.beginPath();
    ctx.ellipse(0, 0, 0.42, 0.12, 0, 0, Math.PI * 2);
    ctx.fill();

    const drop = (player.crouch ?? 0) * 0.5;
    const hip = -0.88 + drop;
    const shoulder = -1.42 + drop * 1.25;
    const swing = player.stride == null ? 0 : Math.sin(player.stride) * 0.24;
    const lift = player.stride == null ? 0 : Math.cos(player.stride) * 0.16;
    const legWidth = Math.max(0.17, pixel * 1.6);
    const knee = drop * 0.5;
    limb(ctx, theme.trousers, legWidth, [
      [-0.09, hip],
      [-0.16 - knee, hip / 2],
      [-0.15 - swing, -0.05 - Math.max(0, lift)],
    ]);
    limb(ctx, theme.trousers, legWidth, [
      [0.09, hip],
      [0.16 + knee, hip / 2],
      [0.15 + swing, -0.05 - Math.max(0, -lift)],
    ]);
    limb(ctx, player.colour, Math.max(0.36, pixel * 3), [
      [0, hip - 0.04],
      [0, shoulder + 0.1],
    ]);
    const hands = player.arms ?? [
      [-0.32, hip + 0.02],
      [0.32, hip + 0.02],
    ];
    hands.forEach(([x, y], index) => {
      limb(ctx, player.colour, Math.max(0.12, pixel), [
        [index === 0 ? -0.18 : 0.18, shoulder + 0.06],
        [x, y],
      ]);
    });
    ctx.fillStyle = theme.skin;
    ctx.beginPath();
    ctx.arc(0, shoulder - 0.2, Math.max(0.14, pixel * 1.2), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = player.colour;
    ctx.beginPath();
    ctx.arc(0, shoulder - 0.23, Math.max(0.16, pixel * 1.3), Math.PI, 0);
    ctx.fill();
    player.drawExtra?.(shoulder);
  });
};

/** Bat angle in radians from hanging straight down; positive swings out to the off side. */
const batAngleAt = (t, contactT, timeline) => {
  const lift = 2 * smooth(contactT - 0.55, contactT - 0.15, t);
  if (timeline && timeline.swingT !== null) {
    const since = t - timeline.swingT;
    if (since > -0.1) {
      const follow = timeline.isLofted ? -2.6 : -1.5;
      if (since < 0) return lerp(2, 0.2, smooth(-0.1, 0, since));
      return lerp(lerp(0.2, follow, smooth(0, 0.16, since)), 0.2, smooth(0.7, 1.1, since));
    }
  }
  return lerp(0.2, 0.2 + lift * 0.9, 1 - smooth(contactT + 0.2, contactT + 0.6, t));
};

const drawStumps = (ctx, camera, z, brokenFor, theme) => {
  const isBroken = brokenFor !== null && brokenFor >= 0;
  const falls = isBroken ? smooth(0, 0.35, brokenFor) : 0;
  atGround(ctx, camera, { x: 0, z }, (pixel) => {
    [-0.09, 0, 0.09].forEach((x, index) => {
      const lean = falls * [-0.35, 0.12, 0.5][index];
      limb(ctx, theme.stump, Math.max(0.038, pixel * 1.4), [
        [x, 0],
        [x + Math.sin(lean) * 0.71, -Math.cos(lean) * 0.71],
      ]);
    });
    if (!isBroken) {
      limb(ctx, theme.stump, Math.max(0.03, pixel), [
        [-0.11, -0.73],
        [0.11, -0.73],
      ]);
    }
  });
  if (!isBroken || brokenFor > 1.6) return;

  [-1, 1].forEach((side) => {
    const t = brokenFor;
    const bail = {
      x: side * (0.05 + 1.1 * t),
      y: Math.max(0.03, 0.73 + (3.6 + side * 0.4) * t - 4.9 * t * t),
      z: z + 1.4 * t,
    };
    const { x, y, scale, visible } = projectPoint(bail, camera);
    if (!visible) return;
    const spin = t * 17 * side;
    const reach = Math.max(scale * 0.06, 3);
    ctx.strokeStyle = theme.stump;
    ctx.lineWidth = Math.max(scale * 0.03, 2);
    ctx.beginPath();
    ctx.moveTo(x - Math.cos(spin) * reach, y - Math.sin(spin) * reach);
    ctx.lineTo(x + Math.cos(spin) * reach, y + Math.sin(spin) * reach);
    ctx.stroke();
  });
};

const drawBallShadow = (ctx, camera, ball, theme) => {
  const { x, y, scale, visible } = projectShadow(ball, camera);
  if (!visible) return;
  // The shadow spreads and fades as the ball climbs, which is the main cue for its height.
  const spread = 1 + Math.min(ball.y, 20) * 0.12;
  const radius = Math.max(scale * 0.05, 2.5) * spread;
  ctx.globalAlpha = clamp(1.1 / spread, 0.35, 1);
  ctx.fillStyle = theme.shadow;
  ctx.beginPath();
  ctx.ellipse(x, y, radius, radius * 0.45, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
};

const drawBall = (ctx, camera, ball, theme) => {
  const { x, y, scale, visible } = projectPoint(ball, camera);
  if (!visible) return;
  const radius = clamp(scale * PITCH.BALL_RADIUS * 1.5, 3, 16);
  ctx.fillStyle = theme.ball;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
};

const drawTrail = (ctx, camera, path, fromT, toT, theme) => {
  const points = path.filter(({ t }) => t >= fromT && t <= toT);
  if (points.length > 1) strokeWorldLine(ctx, camera, points, theme.trail, 2.5);
};

const drawTarget = (ctx, camera, target, theme) => {
  const point = { x: target.targetX * PITCH.TARGET_X_SCALE, y: 0, z: target.targetZ };
  const { x, y, scale, visible } = projectPoint(point, camera);
  if (!visible) return;
  const radius = Math.max(scale * 0.28, 7);
  ctx.strokeStyle = theme.marker;
  ctx.fillStyle = theme.marker;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.ellipse(x, y, radius, radius * 0.45, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(x, y, radius * 0.25, radius * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
};

/** A ring that closes onto the ball's hitting point at the ideal moment to swing. */
const drawTimingCue = (ctx, camera, contact, t, theme) => {
  const remaining = contact.t - t;
  if (remaining < 0 || t < 0) return;
  const { x, y } = projectPoint(contact, camera);
  const f = remaining / contact.t;
  ctx.lineWidth = 3;
  ctx.strokeStyle = theme.line;
  ctx.globalAlpha = 0.85;
  ctx.beginPath();
  ctx.arc(x, y, 12, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = theme.batter;
  ctx.beginPath();
  ctx.arc(x, y, 12 + f * 60, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
};

const drawWagonWheel = (ctx, { width, topInset, theme, shots, liveTrail }) => {
  const radius = clamp(width * 0.115, 38, 56);
  const centreX = width - radius - 12;
  const centreY = topInset + radius + 12;
  const scale = (radius - 3) / FIELD.BOUNDARY_RADIUS;
  // Same orientation as the camera: bowler at the top, off side on the right.
  const toMap = ({ x, z }) => [centreX - x * scale, centreY + (z - FIELD.CENTRE_Z) * scale];

  ctx.fillStyle = theme.panel;
  ctx.strokeStyle = theme.rope;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(centreX, centreY, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = theme.pitch;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(...toMap({ x: 0, z: 0 }));
  ctx.lineTo(...toMap({ x: 0, z: PITCH.LENGTH }));
  ctx.stroke();

  ctx.save();
  ctx.beginPath();
  ctx.arc(centreX, centreY, radius, 0, Math.PI * 2);
  ctx.clip();
  const plot = (points, colour, lineWidth) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    points.forEach((point, index) => {
      const [x, y] = toMap(point);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  shots.forEach((shot) => {
    if (shot.timing === 'miss') return;
    const start = shot.ballPath.findIndex(({ z }) => z >= PITCH.CONTACT_Z - 0.05);
    if (start < 0) return;
    plot(shot.ballPath.slice(start), shot.isWicket ? '#ff5a5f' : RUN_COLOURS[shot.runs], 1.5);
  });
  if (liveTrail.length > 1) plot(liveTrail, theme.trail, 2.5);
  ctx.restore();
};

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

const bowlerAt = (t) => {
  if (t < 0) {
    const f = clamp(1 + t / RUN_UP_SECONDS, 0, 1);
    return { x: -0.75, z: lerp(-10, 0.5, f), stride: t * 14, armAngle: smooth(0.75, 1, f) };
  }
  const f = smooth(0, 0.9, t);
  return {
    x: lerp(-0.75, -0.8, f),
    z: lerp(0.5, 3, f),
    stride: t < 0.7 ? t * 12 : null,
    armAngle: t < 0.35 ? 1 + t * 3 : null,
  };
};

const runnerAt = (t, timeline, isStriker) => {
  const start = isStriker ? STRIKER : NON_STRIKER;
  const lane = isStriker ? 0.95 : -1.15;
  if (!timeline || timeline.runsRun === 0 || t < timeline.contactT + 0.15) {
    return { ...start, stride: null };
  }
  const elapsed = Math.min(t, timeline.bails?.t ?? Infinity) - timeline.contactT;
  const ends = isStriker ? [start.z, NON_STRIKER.z] : [start.z, STRIKER.z];
  let run = 0;
  while (run < timeline.runsRun && elapsed >= RUN_COMPLETION_TIMES[run]) run += 1;
  const x = lerp(start.x, lane, smooth(0.1, 0.6, elapsed));
  if (run >= timeline.runsRun) return { x, z: ends[run % 2], stride: null };
  const from = run === 0 ? 0.15 : RUN_COMPLETION_TIMES[run - 1];
  const f = clamp((elapsed - from) / (RUN_COMPLETION_TIMES[run] - from), 0, 1);
  const isMoving = t < (timeline.bails?.t ?? Infinity);
  return {
    x,
    z: lerp(ends[run % 2], ends[(run + 1) % 2], f),
    stride: isMoving ? t * 15 : null,
  };
};

const collectPlayers = (ctx, { t, sim, timeline, theme }) => {
  const players = [];
  const contactT = sim?.contact.t ?? 0;
  const field =
    timeline?.movements.length > 0
      ? getFielderPositions(timeline.movements, t)
      : getFieldSetting(sim?.delivery.deliveryType);
  const isFieldActive = timeline?.isHit && t > contactT;
  const isCelebrating =
    timeline && t > timeline.resultT && timeline.isWicket;

  field.forEach(({ id, x, z }) => {
    const player = { x, z, colour: theme.fielder, isFaded: !isFieldActive && z > PITCH.LENGTH };
    if (id === 'bowler' && sim && !isFieldActive) {
      const { armAngle, ...run } = bowlerAt(t);
      Object.assign(player, run);
      if (armAngle !== null && armAngle > 0) {
        const angle = Math.PI * (0.15 + armAngle * 0.85);
        player.arms = [
          [-0.3, -1],
          [0.18 + Math.sin(angle) * 0.55, -1.36 + Math.cos(angle) * 0.6],
        ];
      }
    } else if (isFieldActive) {
      const phase = timeline.movements.findLast(({ startT }) => startT <= t);
      const plan = phase?.fielders.find((fielder) => fielder.id === id);
      const isRunning = plan && t < phase.endT && flatDistance(plan.from, plan.to) > 0.5;
      if (isRunning) player.stride = t * 15 + x;
    } else {
      player.crouch = id === 'bowler' ? 0 : 0.55;
    }
    if (isCelebrating) {
      player.stride = null;
      player.crouch = 0;
      player.arms = [
        [-0.42, -1.95],
        [0.42, -1.95],
      ];
    }
    players.push(player);
  });

  const striker = runnerAt(t, timeline, true);
  const isAtCrease = striker.stride === null && striker.z === STRIKER.z;
  const angle = isAtCrease && sim ? batAngleAt(t, contactT, timeline) : 0.5;
  players.push({
    ...striker,
    // Draw the ball in front of the striker while it is at the bat.
    sortZ: striker.z - 0.3,
    colour: theme.batter,
    arms: [
      [0.24, -0.9],
      [0.3, -0.98],
    ],
    drawExtra: () => {
      const tipX = 0.3 + Math.sin(angle) * 0.82;
      const tipY = -0.92 + Math.cos(angle) * 0.82;
      const gripX = 0.3 + Math.sin(angle) * 0.24;
      const gripY = -0.92 + Math.cos(angle) * 0.24;
      limb(ctx, '#33261a', 0.05, [
        [0.3, -0.92],
        [gripX, gripY],
      ]);
      ctx.lineCap = 'butt';
      limb(ctx, '#e6c88f', 0.12, [
        [gripX, gripY],
        [tipX, tipY],
      ]);
    },
  });
  players.push({ ...runnerAt(t, timeline, false), colour: theme.batter });
  return players;
};

/** Where the camera wants to be: behind the bat, or up and following a struck ball. */
const desiredView = (t, ball, timeline) => {
  if (!ball || !timeline?.isHit || t < timeline.contactT + 0.12) return BASE_VIEW;
  const away = flatDistance(ball, { x: 0, z: PITCH.CONTACT_Z });
  const pull = smooth(0, 20, away);
  return {
    x: ball.x * smooth(0, 8, away),
    y: lerp(BASE_VIEW.y, 12 + ball.y * 0.9, pull),
    z: Math.max(BASE_VIEW.z, lerp(BASE_VIEW.z, ball.z + 32, pull)),
    tiltDeg: lerp(BASE_VIEW.tiltDeg, 19, pull),
  };
};

const drawScene = (ctx, scene) => {
  const { width, height, view, props, theme, t, sim, timeline, ball, now, shake } = scene;
  const camera = createCamera({
    width,
    height,
    focal: Math.min(height * 1.2, width * 1.75),
    ...view,
  });
  ctx.save();
  if (shake > 0) {
    ctx.translate(Math.sin(now * 71) * shake * 5, Math.cos(now * 83) * shake * 4);
  }
  drawStadium(ctx, camera, scene);
  drawPitch(ctx, camera, theme);
  if (props.target && !sim) drawTarget(ctx, camera, props.target, theme);
  if (sim?.bounce && t > sim.bounce.t && (!timeline?.isHit || sim.bounce.t < sim.contact.t)) {
    const mark = projectPoint({ ...sim.bounce, y: 0 }, camera);
    ctx.fillStyle = theme.shadow;
    ctx.beginPath();
    ctx.ellipse(mark.x, mark.y, mark.scale * 0.09, mark.scale * 0.04, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  if (ball) drawBallShadow(ctx, camera, ball, theme);
  if (timeline?.isHit && t > timeline.contactT) {
    drawTrail(ctx, camera, timeline.path, timeline.contactT, Math.min(t, timeline.lastT), theme);
  }

  const items = collectPlayers(ctx, scene).map((player) => ({
    z: player.sortZ ?? player.z,
    draw: () => drawFigure(ctx, camera, player, theme),
  }));
  [0, PITCH.LENGTH].forEach((z) => {
    const brokenFor = timeline?.bails?.z === z ? t - timeline.bails.t : null;
    items.push({ z, draw: () => drawStumps(ctx, camera, z, brokenFor, theme) });
  });
  if (ball) items.push({ z: ball.z, draw: () => drawBall(ctx, camera, ball, theme) });
  items.sort((a, b) => a.z - b.z).forEach(({ draw }) => draw());

  if (props.showTimingCue && sim && !timeline) {
    drawTimingCue(ctx, camera, sim.contact, t, theme);
  }
  ctx.restore();

  if (props.showWagonWheel) {
    drawWagonWheel(ctx, {
      width,
      topInset: props.topInset,
      theme,
      shots: props.shotHistory,
      liveTrail:
        timeline?.isHit && t > timeline.contactT
          ? timeline.path.filter((p) => p.t >= timeline.contactT && p.t <= t)
          : [],
    });
  }
};

// ---------------------------------------------------------------------------
// Renderer: owns the clock, camera and animation loop
// ---------------------------------------------------------------------------

const createRenderer = (canvas, onUiChange) => {
  const ctx = canvas.getContext('2d', { alpha: false });
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let props = null;
  let ball = null;
  let lastOutcome = null;
  let ui = { banner: null, isReplay: false, isWaiting: false };
  let size = { width: 0, height: 0 };
  let view = { ...BASE_VIEW };
  let frame = 0;
  let lastFrame = 0;
  let averageFrame = 16;
  let quality = 1;
  let isDestroyed = false;

  const setUi = (changes) => {
    if (Object.keys(changes).every((key) => ui[key] === changes[key])) return;
    ui = { ...ui, ...changes };
    onUiChange(ui);
  };

  const log = (event, data) => props.onEvent({ event, seed: ball?.sim.delivery.seed, ...data });

  const applyResolution = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 2) * quality;
    canvas.width = Math.max(1, Math.round(size.width * ratio));
    canvas.height = Math.max(1, Math.round(size.height * ratio));
    ctx.setTransform(canvas.width / size.width, 0, 0, canvas.height / size.height, 0, 0);
  };

  const requestFrame = () => {
    if (!frame && !isDestroyed) frame = requestAnimationFrame(render);
  };

  /** Seconds since release for the live ball, holding near the bat until the outcome is in. */
  const liveTime = (now) => {
    const raw = (now - ball.startedAt) / 1000 - ball.held;
    if (ball.timeline) return raw;
    const contactT = ball.sim.contact.t;
    if (props.isRemoteBatter) {
      const slowFrom = contactT - REMOTE_SLOWDOWN;
      if (raw <= slowFrom) return raw;
      return slowFrom + REMOTE_SLOWDOWN * (1 - Math.exp(-(raw - slowFrom) / REMOTE_SLOWDOWN));
    }
    return Math.min(raw, contactT + LATE_SWING_ALLOWANCE);
  };

  const startBall = () => {
    ball = {
      delivery: props.delivery,
      startedAt: props.startedAt ?? performance.now() + RUN_UP_SECONDS * 1000,
      startedAtProp: props.startedAt,
      sim: simulateDelivery(props.delivery),
      outcome: null,
      timeline: null,
      held: 0,
      phase: 'live',
      t: -Infinity,
      jump: null,
    };
    view = { ...BASE_VIEW };
    setUi({ banner: null, isReplay: false, isWaiting: false });
    log('ball_start');
  };

  const attachOutcome = (now) => {
    const { outcome, movements } = props;
    const shownT = liveTime(now);
    const before = shownT >= 0 ? samplePath(ball.sim.path, shownT) : null;
    ball.outcome = outcome;
    lastOutcome = outcome;
    ball.timeline = buildTimeline(ball.sim, outcome, movements);
    ball.timeline.isWicket = outcome.isWicket;
    // Continue from the moment on screen, not from where the clock would have been.
    ball.held = (now - ball.startedAt) / 1000 - shownT;
    if (before && shownT > ball.timeline.contactT && ball.timeline.isHit) {
      const after = samplePath(ball.timeline.path, shownT);
      ball.jump = {
        t: shownT,
        x: before.x - after.x,
        y: before.y - after.y,
        z: before.z - after.z,
      };
      soundFX.playBatCrack(outcome.timing);
    }
    ball.t = shownT;
    setUi({ isWaiting: false });
    log('outcome_attached', { shownT, held: ball.held });
  };

  const finishBall = () => {
    ball.phase = 'done';
    ball.t = ball.timeline.endT;
    setUi({ isReplay: false });
    log('ball_complete');
    props.onComplete(ball.outcome);
  };

  const playEvents = (from, to) => {
    // A long gap means the app was in the background, so do not replay it all at once.
    if (to - from > 0.5) return;
    const events =
      ball.timeline?.events ??
      (ball.sim.bounce ? [{ t: ball.sim.bounce.t, play: () => soundFX.playBounce() }] : []);
    events.forEach((event) => {
      if (event.t > from && event.t <= to) event.play();
    });
  };

  const advance = (now, dt) => {
    if (ball.phase === 'done') return;
    const { timeline } = ball;
    const previous = ball.t;

    if (ball.phase === 'replay') {
      ball.t += dt * replayRate(ball.t, timeline);
      playEvents(previous, ball.t);
      if (ball.t >= timeline.resultT + 0.5) finishBall();
      return;
    }

    ball.t = liveTime(now);
    playEvents(previous, ball.t);
    if (!timeline) {
      const overdue = (now - ball.startedAt) / 1000 - ball.sim.contact.t;
      setUi({ isWaiting: overdue > WAITING_NOTICE_SECONDS });
      return;
    }
    if (ball.phase === 'live' && ball.t >= timeline.resultT) {
      ball.phase = 'result';
      setUi({ banner: describeOutcome(ball.outcome) });
      const level = crowdLevel(ball.outcome);
      if (level) soundFX.playCrowd(level);
      log('result', { runs: ball.outcome.runs, wicketType: ball.outcome.wicketType });
      props.onResult(ball.outcome);
    }
    if (ball.phase === 'result' && ball.t >= timeline.endT) {
      if (props.showReplays && deservesReplay(ball.outcome)) {
        ball.phase = 'replay';
        ball.jump = null;
        ball.t = timeline.contactT - 0.4;
        view = { ...BASE_VIEW };
        setUi({ isReplay: true });
      } else {
        finishBall();
      }
    }
  };

  const currentBall = () => {
    if (!ball) return null;
    const position = ballPositionAt(ball.t, ball.sim, ball.timeline);
    if (!position || !ball.jump) return position;
    const fade = 1 - smooth(0, 0.12, ball.t - ball.jump.t);
    return {
      x: position.x + ball.jump.x * fade,
      y: Math.max(PITCH.BALL_RADIUS, position.y + ball.jump.y * fade),
      z: position.z + ball.jump.z * fade,
    };
  };

  const monitorFrameRate = (dt) => {
    if (dt > 0.2) return;
    averageFrame = lerp(averageFrame, dt * 1000, 0.04);
    if (averageFrame > 24 && quality > 0.5) {
      quality = Math.max(0.5, quality - 0.25);
      averageFrame = 16;
      applyResolution();
      log('quality_reduced', { quality });
    }
  };

  function render(now) {
    frame = 0;
    if (isDestroyed || !props || size.width === 0 || size.height === 0) return;
    const wasRunning = lastFrame > 0;
    const dt = wasRunning ? Math.min(0.25, (now - lastFrame) / 1000) : 0;
    if (wasRunning) monitorFrameRate(dt);

    if (ball) advance(now, dt);
    const position = currentBall();
    const timeline = ball?.timeline ?? null;
    const t = ball?.t ?? 0;
    const target = desiredView(t, position, timeline);
    const ease = 1 - Math.exp(-dt * 9);
    Object.keys(view).forEach((key) => {
      view[key] = lerp(view[key], target[key], ease);
    });

    const isBig = timeline && deservesReplay(ball.outcome);
    const sinceResult = timeline ? t - timeline.resultT : -1;
    const isCalm = reducedMotion.matches;
    drawScene(ctx, {
      ...size,
      props,
      theme: props.highContrast ? THEMES.highContrast : THEMES.standard,
      view,
      t,
      sim: ball?.sim ?? null,
      timeline,
      ball: position,
      now: now / 1000,
      isLowDetail: quality < 1,
      excitement:
        !isCalm && timeline && sinceResult > 0 && (isBig || ball.outcome.runs === 4) ? 1 : 0,
      shake: !isCalm && isBig && sinceResult > 0 ? Math.max(0, 1 - sinceResult / 0.35) : 0,
    });

    const isAnimating = ball !== null && ball.phase !== 'done';
    lastFrame = isAnimating ? now : 0;
    if (isAnimating) requestFrame();
  }

  return {
    setProps(next) {
      props = next;
      const isNewBall =
        props.delivery &&
        (!ball || ball.delivery !== props.delivery || ball.startedAtProp !== props.startedAt);
      if (!props.delivery && ball) {
        ball = null;
        view = { ...BASE_VIEW };
        setUi({ banner: null, isReplay: false, isWaiting: false });
      } else if (isNewBall) {
        startBall();
      }
      if (ball && !ball.outcome && props.outcome && props.outcome !== lastOutcome) {
        attachOutcome(performance.now());
      }
      requestFrame();
    },
    resize(width, height) {
      if (width === size.width && height === size.height) return;
      size = { width, height };
      if (width === 0 || height === 0) return;
      applyResolution();
      requestFrame();
    },
    skipReplay() {
      if (ball?.phase === 'replay') finishBall();
      requestFrame();
    },
    destroy() {
      isDestroyed = true;
      cancelAnimationFrame(frame);
    },
  };
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const STYLES = `
.pc-canvas { position: relative; width: 100%; height: 100%; overflow: hidden; background: #2c5b34; }
.pc-canvas canvas { position: absolute; top: 0; left: 0; display: block; width: 100%; height: 100%; }
.pc-banner {
  position: absolute;
  top: 24%;
  left: 50%;
  min-width: 170px;
  padding: 10px 22px;
  border-radius: 16px;
  background: rgba(8, 22, 14, 0.88);
  color: #fff;
  font: 800 24px/1.15 system-ui, sans-serif;
  text-align: center;
  white-space: nowrap;
  transform: translateX(-50%);
  pointer-events: none;
  animation: pc-pop 220ms ease-out;
}
.pc-banner small { display: block; margin-top: 4px; font-size: 14px; font-weight: 600; opacity: 0.9; }
.pc-banner[data-tone='four'] { background: #ffd23f; color: #1d1600; font-size: 40px; }
.pc-banner[data-tone='six'] { background: #ff8a5c; color: #240b00; font-size: 48px; }
.pc-banner[data-tone='wicket'] { background: #a3162a; font-size: 36px; }
.pc-replay {
  position: absolute;
  left: 12px;
  bottom: 12px;
  min-height: 44px;
  padding: 0 16px;
  border: 2px solid #fff;
  border-radius: 12px;
  background: rgba(8, 22, 14, 0.88);
  color: #fff;
  font: 700 15px system-ui, sans-serif;
  touch-action: manipulation;
}
.pc-notice {
  position: absolute;
  left: 50%;
  bottom: 16px;
  padding: 8px 14px;
  border-radius: 12px;
  background: rgba(8, 22, 14, 0.88);
  color: #fff;
  font: 600 14px system-ui, sans-serif;
  transform: translateX(-50%);
}
@keyframes pc-pop { from { transform: translateX(-50%) scale(0.7); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pc-banner { animation: none; } }
`;

/**
 * @param {object} props
 * @param {object|null} [props.delivery] DeliveryPayload being bowled, or null between balls.
 * @param {number|null} [props.startedAt] performance.now() time of release.
 * @param {object|null} [props.outcome] ShotOutcome. Clear it when the next ball starts.
 * @param {object[]} [props.movements] `movements` from simulateShot(). Without them the nearest
 *   fielder is moved to the ball, so a bare contract outcome still plays back.
 * @param {object[]} [props.shotHistory] Earlier ShotOutcomes to draw on the wagon wheel.
 * @param {{targetX, targetZ}|null} [props.target] Bowler's aim marker. Never pass it to the batter.
 * @param {boolean} [props.isRemoteBatter] True on the bowler's device in multiplayer.
 * @param {boolean} [props.showTimingCue] Shows a closing ring to help time the swing.
 * @param {boolean} [props.showReplays]
 * @param {boolean} [props.showWagonWheel]
 * @param {boolean} [props.highContrast]
 * @param {number} [props.topInset] Pixels to keep clear above the wagon wheel.
 * @param {(outcome: object) => void} [props.onResult]
 * @param {(outcome: object) => void} [props.onComplete]
 * @param {(event: object) => void} [props.onEvent] Debug hook for playback events.
 */
export default function GameCanvas({
  delivery = null,
  startedAt = null,
  outcome = null,
  movements = null,
  shotHistory = [],
  target = null,
  isRemoteBatter = false,
  showTimingCue = false,
  showReplays = true,
  showWagonWheel = true,
  highContrast = false,
  topInset = 0,
  onResult = noop,
  onComplete = noop,
  onEvent = noop,
}) {
  const container = useRef(null);
  const canvas = useRef(null);
  const renderer = useRef(null);
  const [{ banner, isReplay, isWaiting }, setUi] = useState({
    banner: null,
    isReplay: false,
    isWaiting: false,
  });

  useEffect(() => {
    const instance = createRenderer(canvas.current, setUi);
    renderer.current = instance;
    const observer = new ResizeObserver(([entry]) => {
      instance.resize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(container.current);
    const handleVisibility = () => {
      if (document.hidden) soundFX.suspend();
      else soundFX.resume();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      observer.disconnect();
      instance.destroy();
      renderer.current = null;
    };
  }, []);

  useEffect(() => {
    renderer.current?.setProps({
      delivery,
      startedAt,
      outcome,
      movements,
      shotHistory,
      target,
      isRemoteBatter,
      showTimingCue,
      showReplays,
      showWagonWheel,
      highContrast,
      topInset,
      onResult,
      onComplete,
      onEvent,
    });
  });

  return (
    <div className="pc-canvas" ref={container}>
      <style href="pc-canvas" precedence="default">
        {STYLES}
      </style>
      <canvas ref={canvas} role="img" aria-label="Cricket ground seen from behind the batter" />
      <div role="status">
        {banner && !isReplay && (
          <div className="pc-banner" data-tone={banner.tone}>
            {banner.title}
            <small>{banner.note}</small>
          </div>
        )}
        {isWaiting && <div className="pc-notice">Waiting for the other player…</div>}
      </div>
      {isReplay && (
        <button type="button" className="pc-replay" onClick={() => renderer.current?.skipReplay()}>
          REPLAY · Tap to skip
        </button>
      )}
    </div>
  );
}
