/**
 * Match rules, single-player sessions and 1v1 multiplayer over PeerJS.
 *
 * Both createSoloSession() and createMultiplayerSession() expose the same interface:
 *   subscribe(listener) / getState()   store for useSyncExternalStore
 *   bowl(delivery), playShot(shot)     take your turn; ignored when it is not yours
 *   requestBall()                      solo only: asks the AI to bowl
 *   rematch(), leave()
 *
 * A turn: the bowler sends a DeliveryPayload, the batter resolves the shot and sends back the
 * ShotOutcome, and both peers apply it to the same match rules. Roles swap at the end of each
 * over.
 *
 * Staying in sync:
 *   - The bowler's device creates the seed once per ball, and it travels in the payload.
 *   - The batter's outcome is final. The bowler also resolves the shot; if its physics ever
 *     disagree, the batter's outcome is used and the mismatch is counted.
 *   - Every turn message carries a checksum of the match it applies to. If the checksums
 *     differ, the host's match wins and any ball in progress is bowled again.
 *   - After a dropped connection the guest compares positions with the host. Whoever is missing
 *     a delivery or an outcome is sent it again, and repeats are ignored.
 *
 * Trust: this suits friendly games. Messages are validated, but a modified client could still
 * claim any legal outcome while batting.
 */

import {
  DELIVERY_PROFILES,
  computeChecksum,
  createRng,
  normaliseDelivery,
  simulateShot,
} from './cricketPhysics.js';
import { createShotOutcome } from '../types/gameContract.js';

// ---------------------------------------------------------------------------
// Match rules
// ---------------------------------------------------------------------------

export const BALLS_PER_OVER = 6;
export const OVER_OPTIONS = Object.freeze([2, 5]);
export const TIE = 'tie';

const WICKETS_BY_OVERS = { 2: 3, 5: 5 };
/** Inclusive range of targets set for the player in a solo chase. */
const CHASE_TARGETS = { 2: [14, 24], 5: [36, 56] };

const randomInt = (limit) => crypto.getRandomValues(new Uint32Array(1))[0] % limit;

/** A fresh delivery seed. Call it on the bowler's device only. */
export const createSeed = () => randomInt(2 ** 21) * 2 ** 32 + randomInt(2 ** 32);

const createId = () => createSeed().toString(36);

const newSide = () => ({ runs: 0, wickets: 0, balls: 0 });

const createMatch = ({ overs, batting = 0 }) => ({
  id: createId(),
  overs,
  maxWickets: WICKETS_BY_OVERS[overs],
  seq: 0,
  batting,
  sides: [newSide(), newSide()],
  winner: null,
});

/** A solo chase is a match in which the other side has already finished batting. */
const createChase = (overs) => {
  const [low, high] = CHASE_TARGETS[overs];
  const target = low + randomInt(high - low + 1);
  const match = createMatch({ overs });
  match.sides[1] = { runs: target - 1, wickets: 0, balls: overs * BALLS_PER_OVER };
  return match;
};

export const isSideDone = (match, side) =>
  match.sides[side].balls >= match.overs * BALLS_PER_OVER ||
  match.sides[side].wickets >= match.maxWickets;

/** Score the batting side needs to win, or null while the other side can still add runs. */
export const getTarget = (match) =>
  isSideDone(match, 1 - match.batting) ? match.sides[1 - match.batting].runs + 1 : null;

const findWinner = (match) => {
  const [a, b] = match.sides;
  const isDoneA = isSideDone(match, 0);
  const isDoneB = isSideDone(match, 1);
  if (isDoneA && isDoneB) {
    if (a.runs === b.runs) return TIE;
    return a.runs > b.runs ? 0 : 1;
  }
  if (isDoneA && b.runs > a.runs) return 1;
  if (isDoneB && a.runs > b.runs) return 0;
  return null;
};

/** Applies one ball to a match and returns the new match. Pure and identical on both peers. */
export const applyOutcome = (match, outcome) => {
  const sides = match.sides.map((side, index) =>
    index === match.batting
      ? {
          runs: side.runs + outcome.runs,
          wickets: side.wickets + (outcome.isWicket ? 1 : 0),
          balls: side.balls + 1,
        }
      : side,
  );
  const next = { ...match, seq: match.seq + 1, sides };
  const isOverDone = sides[match.batting].balls % BALLS_PER_OVER === 0;
  const isBattingDone = isSideDone(next, match.batting);
  if ((isOverDone || isBattingDone) && !isSideDone(next, 1 - match.batting)) {
    next.batting = 1 - match.batting;
  }
  next.winner = findWinner(next);
  return next;
};

/** Identifies one ball, including re-bowls, which get a new seed. */
const ballKey = (match, seq, delivery) => `${match.id}:${seq}:${delivery.seed}`;

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Session state:
 *   status      'solo' | 'creating' | 'waiting' | 'joining' | 'connected' | 'reconnecting' | 'closed'
 *   side        this player's index in match.sides
 *   code, error, latencyMs, desyncs, physicsMismatches
 *   match       null until play starts
 *   ball        { key, seq, delivery } once bowled and until it is played
 *   lastBall    { key, seq, delivery, shot, outcome, movements }
 *   rematch     { mine, theirs }
 */
const createStore = (initial) => {
  let state = {
    status: 'closed',
    side: 0,
    code: null,
    error: null,
    latencyMs: null,
    desyncs: 0,
    physicsMismatches: 0,
    match: null,
    ball: null,
    lastBall: null,
    rematch: { mine: false, theirs: false },
    ...initial,
  };
  const listeners = new Set();
  return {
    getState: () => state,
    set(changes) {
      state = { ...state, ...changes };
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};

const completeBall = (store, ball, shot, outcome, movements) => {
  store.set({
    match: applyOutcome(store.getState().match, outcome),
    ball: null,
    lastBall: { ...ball, shot, outcome, movements },
  });
};

// ---------------------------------------------------------------------------
// Single player
// ---------------------------------------------------------------------------

/** Chooses a varied, mostly accurate ball for the AI bowler. */
export const createAiDelivery = (seed) => {
  const rng = createRng(seed, 'ai-bowler');
  const types = Object.keys(DELIVERY_PROFILES);
  const deliveryType = types[Math.floor(rng() * types.length)];
  const [minSpeed, maxSpeed] = DELIVERY_PROFILES[deliveryType].speed;
  const lengthRoll = rng();
  let targetZ = 12.5 + rng() * 3;
  if (lengthRoll < 0.15) targetZ = 9 + rng() * 2;
  else if (lengthRoll > 0.75) targetZ = 16.5 + rng() * 2.5;
  const releaseRoll = rng();
  let releaseTiming = 'good';
  if (releaseRoll < 0.4) releaseTiming = 'perfect';
  else if (releaseRoll > 0.92) releaseTiming = 'late';
  else if (releaseRoll > 0.84) releaseTiming = 'early';
  return normaliseDelivery({
    seed,
    deliveryType,
    speedKmh: Math.round(minSpeed + rng() * (maxSpeed - minSpeed)),
    targetX: Math.round((rng() * 0.9 - 0.6) * 100) / 100,
    targetZ: Math.round(targetZ * 100) / 100,
    releaseTiming,
  });
};

/** A 2- or 5-over chase: the player (side 0) bats against the AI's total. */
export const createSoloSession = ({ overs }) => {
  const store = createStore({ status: 'solo', match: createChase(overs) });
  return {
    subscribe: store.subscribe,
    getState: store.getState,
    bowl() {},
    requestBall() {
      const { match, ball, status } = store.getState();
      if (status !== 'solo' || ball || match.winner !== null) return;
      const delivery = createAiDelivery(createSeed());
      store.set({ ball: { key: ballKey(match, match.seq, delivery), seq: match.seq, delivery } });
    },
    playShot(shot) {
      const { ball } = store.getState();
      if (!ball) return;
      const { outcome, movements } = simulateShot(ball.delivery, shot);
      completeBall(store, ball, shot, outcome, movements);
    },
    rematch() {
      store.set({ match: createChase(overs), ball: null, lastBall: null });
    },
    leave() {
      store.set({ status: 'closed' });
    },
  };
};

// ---------------------------------------------------------------------------
// Message validation
// ---------------------------------------------------------------------------

const MAX_MESSAGE_LENGTH = 200_000;
const MAX_PATH_POINTS = 1000;
const WICKET_TYPES = ['bowled', 'caught', 'lbw', 'runout'];
const TIMINGS = ['early', 'good', 'perfect', 'late', 'miss'];
const SHOT_TYPES = ['grounded', 'lofted', 'leave'];

const isCount = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

const readDelivery = (value) => {
  try {
    return normaliseDelivery(value);
  } catch {
    return null;
  }
};

const readOutcome = (value) => {
  if (!value || typeof value !== 'object') return null;
  const { runs, isWicket, wicketType, timing, shotType, angleDeg, ballPath } = value;
  const isValid =
    [0, 1, 2, 3, 4, 6].includes(runs) &&
    typeof isWicket === 'boolean' &&
    (isWicket ? WICKET_TYPES.includes(wicketType) : wicketType === null) &&
    TIMINGS.includes(timing) &&
    SHOT_TYPES.includes(shotType) &&
    Number.isFinite(angleDeg) &&
    Array.isArray(ballPath) &&
    ballPath.length > 0 &&
    ballPath.length <= MAX_PATH_POINTS &&
    ballPath.every((point) => [point?.x, point?.y, point?.z, point?.t].every(Number.isFinite));
  if (!isValid) return null;
  return createShotOutcome({
    runs,
    isWicket,
    wicketType,
    timing,
    shotType,
    angleDeg,
    ballPath: ballPath.map(({ x, y, z, t }) => ({ x, y, z, t })),
  });
};

const readMatch = (value) => {
  const isValid =
    value &&
    typeof value.id === 'string' &&
    OVER_OPTIONS.includes(value.overs) &&
    value.maxWickets === WICKETS_BY_OVERS[value.overs] &&
    isCount(value.seq, 200) &&
    isCount(value.batting, 1) &&
    [null, 0, 1, TIE].includes(value.winner) &&
    Array.isArray(value.sides) &&
    value.sides.length === 2 &&
    value.sides.every(
      (side) => isCount(side?.runs, 999) && isCount(side.wickets, 20) && isCount(side.balls, 60),
    );
  return isValid ? value : null;
};

/** Rebuilds a stored ball from the host's snapshot, resolving it again for fielder movement. */
const readBall = (match, value) => {
  const delivery = value && readDelivery(value.delivery);
  if (!delivery || !isCount(value.seq, 200)) return null;
  const ball = { key: ballKey(match, value.seq, delivery), seq: value.seq, delivery };
  if (value.outcome === undefined) return ball;
  const outcome = readOutcome(value.outcome);
  return outcome && { ...ball, shot: value.shot, ...verifyShot(delivery, value.shot, outcome) };
};

/** Compares the batter's outcome with our own; fielder movement is only usable if they agree. */
const verifyShot = (delivery, shot, outcome) => {
  const local = simulateShot(delivery, shot);
  const isMatching = computeChecksum(local.outcome) === computeChecksum(outcome);
  return { outcome, movements: isMatching ? local.movements : null, isMatching };
};

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

const PROTOCOL_VERSION = 1;
const ROOM_PREFIX = `pocket-cricket-v${PROTOCOL_VERSION}-`;
/** No vowels, so codes never spell words, and nothing that looks like a digit. */
const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
export const CODE_LENGTH = 4;

export const createRoomCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');

/** Cleans typed input down to the letters a room code can contain. */
export const normaliseRoomCode = (text) =>
  [...String(text).toUpperCase()]
    .filter((letter) => CODE_LETTERS.includes(letter))
    .slice(0, CODE_LENGTH)
    .join('');

const ERRORS = {
  noRoom: 'No room with that code. Check it with your opponent.',
  full: 'That room already has two players.',
  version: 'You and your opponent have different versions of the game. Update both and try again.',
  server: 'Could not reach the matchmaking server. Check your internet connection.',
  blocked: 'Could not connect to your opponent. One of your networks may be blocking it.',
  unsupported: 'This device does not support multiplayer.',
  left: 'Your opponent left the match.',
  lost: 'Your opponent did not reconnect in time.',
};

const DEFAULT_TIMINGS = {
  heartbeat: 2000,
  silence: 7000,
  attempt: 9000,
  retry: 1500,
  giveUp: 60_000,
  joinTimeout: 20_000,
  flush: 300,
};

/** PeerJS is loaded on demand so single player never needs it. */
const createBrowserPeer = async (id) => {
  const { Peer } = await import('peerjs');
  return id ? new Peer(id, { debug: 0 }) : new Peer({ debug: 0 });
};

/**
 * A 1v1 session. Call host({ overs }) or join(code) once; a new game needs a new session.
 * The host is side 0 and owns the room. `createPeer` and `timings` exist for testing.
 */
export const createMultiplayerSession = ({ createPeer = createBrowserPeer, timings } = {}) => {
  const time = { ...DEFAULT_TIMINGS, ...timings };
  const store = createStore({ status: 'creating' });
  const timers = {};
  let isHost = false;
  let overs = OVER_OPTIONS[0];
  let peer = null;
  let isOpeningPeer = false;
  let link = null;
  let pendingLink = null;
  /** Identifies the guest, so the host can tell a returning opponent from a stranger. */
  let guestId = null;
  let lastHeard = 0;
  let lastTick = 0;
  let codeAttempts = 0;
  let firstBatting = 0;

  const isClosed = () => store.getState().status === 'closed';
  const isJoining = () => store.getState().status === 'joining';

  const setTimer = (name, callback, delay) => {
    clearTimeout(timers[name]);
    timers[name] = setTimeout(callback, delay);
  };

  const sendTo = (connection, message) => {
    if (!connection?.open) return;
    // Sent as text so every number arrives exactly as it left.
    connection.send(JSON.stringify(message));
  };
  const send = (message) => sendTo(link, message);

  const close = (error = null) => {
    if (isClosed()) return;
    Object.values(timers).forEach(clearTimeout);
    window.removeEventListener('online', wake);
    document.removeEventListener('visibilitychange', wake);
    store.set({ status: 'closed', error });
    const oldPeer = peer;
    peer = null;
    link = null;
    // Leave time for a final message to go out.
    setTimeout(() => oldPeer?.destroy(), time.flush);
  };

  // ---- Turn sync --------------------------------------------------------

  const matchChecksum = () => computeChecksum(store.getState().match);

  const packBall = (ball) =>
    ball && {
      seq: ball.seq,
      delivery: ball.delivery,
      shot: ball.shot,
      outcome: ball.outcome,
    };

  const sendSnapshot = (type, isForced = false) => {
    const { match, ball, lastBall } = store.getState();
    send({
      type,
      isForced,
      match,
      ball: packBall(ball),
      lastBall: packBall(lastBall),
    });
  };

  const sendDelivery = (ball) => {
    const { match } = store.getState();
    send({
      type: 'delivery',
      match: match.id,
      seq: ball.seq,
      state: matchChecksum(),
      delivery: ball.delivery,
    });
  };

  const sendShot = (ball, state) => {
    const { match } = store.getState();
    send({
      type: 'shot',
      match: match.id,
      seq: ball.seq,
      state,
      shot: ball.shot,
      outcome: ball.outcome,
    });
  };

  /** The two devices disagree: go back to the host's match and re-bowl the current ball. */
  const recover = () => {
    store.set({ desyncs: store.getState().desyncs + 1 });
    if (isHost) {
      store.set({ ball: null });
      sendSnapshot('snapshot', true);
    } else {
      send({ type: 'sync' });
    }
  };

  /** Our last shot message, kept in case the bowler never received it. */
  let lastShotState = null;

  const adoptSnapshot = (message) => {
    const match = readMatch(message.match);
    if (!match) return;
    const local = store.getState();
    const isSameMatch = local.match?.id === match.id;

    if (isSameMatch && !message.isForced) {
      const { ball, lastBall } = local;
      if (local.match.seq === match.seq + 1 && lastBall && lastShotState !== null) {
        // The host missed our shot, and possibly our first ball of the next over too.
        sendShot(lastBall, lastShotState);
        if (ball) sendDelivery(ball);
        return;
      }
      if (local.match.seq === match.seq && computeChecksum(local.match) === computeChecksum(match)) {
        if (ball && !message.ball) sendDelivery(ball);
        else if (!ball && message.ball) store.set({ ball: readBall(match, message.ball) });
        return;
      }
    }

    lastShotState = null;
    store.set({
      match,
      ball: readBall(match, message.ball),
      lastBall: readBall(match, message.lastBall),
      ...(isSameMatch ? {} : { rematch: { mine: false, theirs: false } }),
    });
  };

  /** Shared checks for turn messages. Returns true when the message should be applied. */
  const isTurnValid = (message, sender) => {
    const { match } = store.getState();
    if (!match || message.match !== match.id || message.seq < match.seq) return false;
    if (message.seq > match.seq || message.state !== matchChecksum()) {
      recover();
      return false;
    }
    const expected = message.type === 'shot' ? match.batting : 1 - match.batting;
    return match.winner === null && sender === expected;
  };

  const receiveDelivery = (message, sender) => {
    if (!isTurnValid(message, sender)) return;
    const { match, ball } = store.getState();
    const delivery = readDelivery(message.delivery);
    if (ball || !delivery) return;
    store.set({ ball: { key: ballKey(match, match.seq, delivery), seq: match.seq, delivery } });
  };

  const receiveShot = (message, sender) => {
    if (!isTurnValid(message, sender)) return;
    const { ball, physicsMismatches } = store.getState();
    if (!ball) {
      recover();
      return;
    }
    const outcome = readOutcome(message.outcome);
    if (!outcome) return;
    const { movements, isMatching } = verifyShot(ball.delivery, message.shot, outcome);
    if (!isMatching) store.set({ physicsMismatches: physicsMismatches + 1 });
    lastShotState = null;
    completeBall(store, ball, message.shot, outcome, movements);
  };

  const startRematchIfReady = () => {
    const { rematch, match } = store.getState();
    if (!isHost || !rematch.mine || !rematch.theirs || match.winner === null) return;
    lastShotState = null;
    store.set({
      // Whoever bowled first last time now bats first.
      match: createMatch({ overs, batting: 1 - firstBatting }),
      ball: null,
      lastBall: null,
      rematch: { mine: false, theirs: false },
    });
    firstBatting = store.getState().match.batting;
    sendSnapshot('snapshot', true);
  };

  // ---- Connection -------------------------------------------------------

  const activate = (connection) => {
    link = connection;
    lastHeard = Date.now();
    clearTimeout(timers.giveUp);
    clearTimeout(timers.retry);
  };

  const handleLost = (connection) => {
    if (connection !== link || isClosed()) return;
    link = null;
    connection.close();
    store.set({ status: 'reconnecting', latencyMs: null });
    setTimer('giveUp', () => close(ERRORS.lost), time.giveUp);
    if (!isHost) connectToHost();
  };

  const handleHello = (connection, message) => {
    if (message.version !== PROTOCOL_VERSION) {
      sendTo(connection, { type: 'reject', reason: 'version' });
      return;
    }
    // An empty seat is open to anyone with the code, so a restarted app can rejoin by typing it.
    if (link && link !== connection && message.guestId !== guestId) {
      sendTo(connection, { type: 'reject', reason: 'full' });
      return;
    }
    const replaced = link;
    guestId = message.guestId;
    activate(connection);
    if (replaced && replaced !== connection) replaced.close();
    if (!store.getState().match) {
      firstBatting = randomInt(2);
      store.set({ match: createMatch({ overs, batting: firstBatting }) });
    }
    store.set({ status: 'connected' });
    sendSnapshot('welcome');
    if (store.getState().rematch.mine) send({ type: 'rematch' });
  };

  const handleWelcome = (connection, message) => {
    if (link) return;
    activate(connection);
    pendingLink = null;
    adoptSnapshot(message);
    if (!store.getState().match) {
      close(ERRORS.version);
      return;
    }
    store.set({ status: 'connected' });
    if (store.getState().rematch.mine) send({ type: 'rematch' });
  };

  const handleMessage = (connection, text) => {
    if (isClosed() || typeof text !== 'string' || text.length > MAX_MESSAGE_LENGTH) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (message.type === 'hello' && isHost) handleHello(connection, message);
    else if (message.type === 'welcome' && !isHost) handleWelcome(connection, message);
    else if (message.type === 'reject' && !isHost && !link) {
      close(message.reason === 'full' ? ERRORS.full : ERRORS.version);
    }
    if (connection !== link) return;

    lastHeard = Date.now();
    const opponent = isHost ? 1 : 0;
    switch (message.type) {
      case 'ping':
        send({ type: 'pong', at: message.at });
        break;
      case 'pong':
        if (Number.isFinite(message.at)) {
          store.set({ latencyMs: Math.max(0, Math.round(Date.now() - message.at)) });
        }
        break;
      case 'delivery':
        receiveDelivery(message, opponent);
        break;
      case 'shot':
        receiveShot(message, opponent);
        break;
      case 'snapshot':
        if (!isHost) adoptSnapshot(message);
        break;
      case 'sync':
        if (isHost) recover();
        break;
      case 'rematch':
        store.set({ rematch: { ...store.getState().rematch, theirs: true } });
        startRematchIfReady();
        break;
      case 'bye':
        close(ERRORS.left);
        break;
      default:
        break;
    }
  };

  const wire = (connection) => {
    connection.on('open', () => {
      if (!isHost) sendTo(connection, { type: 'hello', version: PROTOCOL_VERSION, guestId });
    });
    connection.on('data', (data) => handleMessage(connection, data));
    connection.on('close', () => handleLost(connection));
    connection.on('error', () => handleLost(connection));
  };

  const heartbeat = () => {
    if (isClosed()) return;
    const now = Date.now();
    // Phones pause timers in the background, so after a nap allow time for a reply first.
    if (now - lastTick > time.heartbeat * 2) lastHeard = Math.max(lastHeard, now - time.silence / 2);
    lastTick = now;
    if (peer?.disconnected && !peer.destroyed) peer.reconnect();
    if (isHost && peer?.destroyed) openPeer();
    if (link) {
      if (now - lastHeard > time.silence) handleLost(link);
      else send({ type: 'ping', at: now });
    }
    setTimer('heartbeat', heartbeat, time.heartbeat);
  };

  /** Checks the connection straight away when the app or the network comes back. */
  function wake() {
    if (document.hidden || isClosed()) return;
    heartbeat();
    if (!isHost && !link) connectToHost();
  }

  const handlePeerError = (source, { type }) => {
    if (source !== peer || isClosed()) return;
    const { status } = store.getState();
    if (type === 'browser-incompatible') close(ERRORS.unsupported);
    else if (type === 'unavailable-id' && status === 'creating' && codeAttempts < 5) openPeer();
    else if (type === 'peer-unavailable') {
      if (isJoining()) close(ERRORS.noRoom);
      else if (!link) setTimer('retry', connectToHost, time.retry);
    } else if (type !== 'webrtc' && (status === 'creating' || isJoining())) {
      close(ERRORS.server);
    }
    // Anything else happens mid-match, where the heartbeat and retry timers take over.
  };

  async function openPeer() {
    if (isOpeningPeer) return;
    isOpeningPeer = true;
    if (isHost && store.getState().status === 'creating') {
      codeAttempts += 1;
      store.set({ code: createRoomCode() });
    }
    let created = null;
    try {
      created = await createPeer(isHost ? ROOM_PREFIX + store.getState().code : null);
    } catch {
      isOpeningPeer = false;
      if (store.getState().status !== 'reconnecting') close(ERRORS.server);
      return;
    }
    isOpeningPeer = false;
    if (isClosed()) {
      created.destroy();
      return;
    }
    peer = created;
    created.on('error', (error) => handlePeerError(created, error));
    created.on('connection', (connection) => {
      if (isHost) wire(connection);
      else connection.close();
    });
    created.on('open', () => {
      if (created !== peer || isClosed()) return;
      if (!isHost) {
        if (!link) connectToHost();
      } else if (store.getState().status === 'creating') {
        store.set({ status: 'waiting' });
      }
    });
  }

  function connectToHost() {
    if (link || isClosed()) return;
    setTimer(
      'retry',
      connectToHost,
      // An open peer gets a full attempt; otherwise check back soon.
      peer?.open ? time.attempt : time.retry,
    );
    if (!peer || peer.destroyed) {
      openPeer();
    } else if (peer.disconnected) {
      peer.reconnect();
    } else if (peer.open) {
      pendingLink?.close();
      pendingLink = peer.connect(ROOM_PREFIX + store.getState().code, { reliable: true });
      if (pendingLink) wire(pendingLink);
    }
  }

  const start = () => {
    lastTick = Date.now();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    setTimer('heartbeat', heartbeat, time.heartbeat);
  };

  return {
    subscribe: store.subscribe,
    getState: store.getState,

    host(options) {
      isHost = true;
      overs = OVER_OPTIONS.includes(options?.overs) ? options.overs : OVER_OPTIONS[0];
      store.set({ status: 'creating', side: 0 });
      start();
      openPeer();
    },

    join(code) {
      isHost = false;
      guestId = createId();
      store.set({ status: 'joining', side: 1, code: normaliseRoomCode(code) });
      start();
      setTimer(
        'giveUp',
        () => close(peer?.open ? ERRORS.blocked : ERRORS.server),
        time.joinTimeout,
      );
      openPeer();
    },

    requestBall() {},

    bowl(rawDelivery) {
      const { match, ball, side, status } = store.getState();
      const delivery = readDelivery(rawDelivery);
      const isMyTurn = match && match.winner === null && match.batting !== side && !ball;
      if (status !== 'connected' || !isMyTurn || !delivery) return;
      const next = { key: ballKey(match, match.seq, delivery), seq: match.seq, delivery };
      store.set({ ball: next });
      sendDelivery(next);
    },

    /** Works while reconnecting too: the result is sent once the opponent is back. */
    playShot(shot) {
      const { match, ball, side, status } = store.getState();
      if (status === 'closed' || !ball || match.batting !== side) return;
      const { outcome, movements } = simulateShot(ball.delivery, shot);
      lastShotState = matchChecksum();
      completeBall(store, ball, shot, outcome, movements);
      sendShot(store.getState().lastBall, lastShotState);
    },

    rematch() {
      const { match, rematch } = store.getState();
      if (isClosed() || !match || match.winner === null || rematch.mine) return;
      store.set({ rematch: { ...rematch, mine: true } });
      send({ type: 'rematch' });
      startRematchIfReady();
    },

    leave() {
      send({ type: 'bye' });
      close();
    },
  };
};
