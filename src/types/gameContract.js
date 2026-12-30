/**
 * Shared contract between physics-engine, ui-hud, and netcode-sync.
 */

export const createDeliveryPayload = ({
  seed = Date.now(),
  deliveryType = 'outswinger', // 'outswinger' | 'inswing_yorker' | 'cutter' | 'leg_spin' | 'googly'
  speedKmh = 135,
  targetX = 0, // -1 (off side) to +1 (leg side)
  targetZ = 14, // pitch bounce distance in meters (0 = bowler, 20.12 = batter)
  releaseTiming = 'perfect', // 'early' | 'good' | 'perfect' | 'late'
} = {}) => ({
  seed,
  deliveryType,
  speedKmh,
  targetX,
  targetZ,
  releaseTiming,
});

export const createShotOutcome = ({
  runs = 0,
  isWicket = false,
  wicketType = null, // null | 'bowled' | 'caught' | 'lbw' | 'runout'
  timing = 'good', // 'early' | 'good' | 'perfect' | 'late' | 'miss'
  shotType = 'grounded', // 'grounded' | 'lofted' | 'leave'
  angleDeg = 0, // 0 to 360 wagon wheel angle
  ballPath = [], // array of { x, y, z, t }
} = {}) => ({
  runs,
  isWicket,
  wicketType,
  timing,
  shotType,
  angleDeg,
  ballPath,
});