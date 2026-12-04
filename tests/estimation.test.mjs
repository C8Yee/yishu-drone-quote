import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS, estimateMission, makeRuleAdvice,
  gsdAtHeight, footprintAtHeight,
} from '../src/lib/estimation.mjs';

const ROUTE = Object.freeze({
  totalLengthM: 3000, totalLineCount: 20, totalTurns: 15, passCount: 5, notes: [],
});
function quote(settings = {}, routeSummary = ROUTE, areaM2 = 2000) {
  return estimateMission({ areaM2, routeSummary, settings });
}
function approximate(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}
function hasIssue(result, code) {
  return result.issues.some((issue) => issue.code === code);
}

test('defaults are frozen examples with unknown obstacle and clearance', () => {
  assert.equal(DEFAULT_SETTINGS.flightHeightM, 80);
  assert.equal(DEFAULT_SETTINGS.mode, 'oblique5');
  assert.equal(DEFAULT_SETTINGS.obstacleTopM, null);
  assert.equal(DEFAULT_SETTINGS.clearanceM, null);
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  const result = quote();
  assert.equal(result.status, 'provisional');
  assert.ok(hasIssue(result, 'unknown_obstacle'));
  assert.ok(hasIssue(result, 'unknown_clearance'));
  assert.ok(result.assumptions.some((text) => text.includes('市場行情')));
});

test('entire-job charge is max(10 min × 300, 2000 m² × 2), never sum', () => {
  const result = quote({ manualFlightMinutes: 10 });
  assert.equal(result.quoteMinutes, 10);
  assert.equal(result.timePrice, 3000);
  assert.equal(result.areaPrice, 4000);
  assert.equal(result.basePrice, 4000);
  assert.equal(result.chargedBy, 'area');
});

test('higher time price is selected, and equal charges are charged once', () => {
  const time = quote({ manualFlightMinutes: 10, ratePerMinute: 500 });
  assert.equal(time.basePrice, 5000);
  assert.equal(time.chargedBy, 'time');
  const tie = quote({ manualFlightMinutes: 10, ratePerMinute: 400 });
  assert.equal(tie.basePrice, 4000);
  assert.equal(tie.chargedBy, 'tie');
  assert.ok(makeRuleAdvice({}, tie).some((text) => text.includes('只計收其中一個')));
});

test('zero prices are valid, but negative rates are rejected without clamping', () => {
  const zero = quote({ ratePerMinute: 0, ratePerM2: 0 });
  assert.equal(zero.basePrice, 0);
  assert.equal(zero.chargedBy, 'tie');
  for (const key of ['ratePerMinute', 'ratePerM2']) {
    const result = quote({ [key]: -0.01 });
    assert.equal(result.status, 'invalid');
    assert.equal(result.basePrice, null);
    assert.ok(hasIssue(result, `invalid_${key}`));
  }
});

test('decimal half-cent rounding is stable and ties use displayed cent amounts', () => {
  const rounded = quote({ manualFlightMinutes: 1, ratePerMinute: 1.005, ratePerM2: 0 }, ROUTE, 1);
  assert.equal(rounded.timePrice, 1.01);
  const tie = quote({ manualFlightMinutes: 1, ratePerMinute: 0.005, ratePerM2: 0.014 }, ROUTE, 1);
  assert.equal(tie.timePrice, 0.01);
  assert.equal(tie.areaPrice, 0.01);
  assert.equal(tie.chargedBy, 'tie');
  const stable = quote({ manualFlightMinutes: 10, ratePerMinute: 0.1 + 0.2, ratePerM2: 0 });
  assert.equal(stable.timePrice, 3);
});

test('blank, NaN, Infinity, object, and nondecimal required inputs are invalid', () => {
  for (const bad of ['', '   ', null, NaN, Infinity, -Infinity, 'NaN', 'Infinity', {}, true, '0x10']) {
    const result = quote({ speedMps: bad });
    assert.equal(result.status, 'invalid', `speed=${String(bad)}`);
    assert.equal(result.estimatedMinutes, null);
    assert.equal(result.basePrice, null);
    assert.ok(hasIssue(result, 'invalid_speedMps'));
  }
  for (const area of [0, -1, '', null, Infinity]) {
    assert.equal(quote({}, ROUTE, area).status, 'invalid');
  }
  assert.equal(estimateMission(null).status, 'invalid');
  assert.equal(estimateMission({ areaM2: 2000, routeSummary: ROUTE, settings: null }).status, 'invalid');
});

test('numeric strings are accepted and optional blanks remain unknown', () => {
  const result = quote({ manualFlightMinutes: '10', ratePerMinute: '300.00', obstacleTopM: '', clearanceM: ' ' }, ROUTE, '2000');
  assert.equal(result.basePrice, 4000);
  assert.equal(result.status, 'provisional');
  assert.ok(hasIssue(result, 'unknown_obstacle'));
  assert.ok(hasIssue(result, 'unknown_clearance'));
});

test('relative target elevations determine the near and far GSD, not takeoff height alone', () => {
  const result = quote({ targetMinM: -20, targetMaxM: 20, obstacleTopM: 25, clearanceM: 15 });
  assert.equal(result.aboveTargetMinM, 60);
  assert.equal(result.aboveTargetMaxM, 100);
  approximate(result.gsdMinCm, 60 / 36.4);
  approximate(result.gsdMaxCm, 100 / 36.4);
  assert.equal(result.status, 'planned');
});

test('relative heights may be negative without being silently converted to zero', () => {
  const result = quote({ flightHeightM: -10, targetMinM: -40, targetMaxM: -30, obstacleTopM: -25, clearanceM: 10 });
  assert.equal(result.aboveTargetMinM, 20);
  assert.equal(result.aboveTargetMaxM, 30);
  assert.equal(result.status, 'planned');
});

test('coarsest GSD failure conflicts even when near-surface GSD passes', () => {
  const result = quote({ targetMinM: -40, targetMaxM: 30, targetGsdCm: 3, obstacleTopM: 40, clearanceM: 10 });
  assert.ok(result.gsdMinCm < 3);
  assert.ok(result.gsdMaxCm > 3);
  assert.equal(result.status, 'conflict');
  assert.ok(hasIssue(result, 'target_gsd_exceeded'));
});

test('known obstacle plus explicit margin is checked; exact boundary satisfies only the plan', () => {
  const conflict = quote({ obstacleTopM: 70, clearanceM: 15 });
  assert.equal(conflict.status, 'conflict');
  assert.ok(hasIssue(conflict, 'obstacle_clearance_conflict'));
  const boundary = quote({ obstacleTopM: 70, clearanceM: 10 });
  assert.equal(boundary.status, 'planned');
  assert.equal(boundary.statusLabel, '規劃條件通過');
  assert.ok(boundary.assumptions.some((text) => text.includes('不表示已確認飛行安全')));
});

test('camera at or below target conflicts and does not emit a negative or zero GSD', () => {
  const result = quote({ targetMinM: 60, targetMaxM: 80 });
  assert.equal(result.status, 'conflict');
  assert.equal(result.gsdMinCm, null);
  assert.ok(hasIssue(result, 'camera_below_target'));
  assert.equal(gsdAtHeight(0), null);
  assert.equal(gsdAtHeight(-10), null);
  assert.deepEqual(footprintAtHeight(null), { widthM: null, heightM: null });
});

test('unknown target range is provisional while reversed range is invalid', () => {
  const unknown = quote({ targetMinM: null, targetMaxM: null, obstacleTopM: 20, clearanceM: 10 });
  assert.equal(unknown.status, 'provisional');
  assert.equal(unknown.gsdMaxCm, null);
  assert.equal(unknown.gsdMinCm, null);
  assert.ok(hasIssue(unknown, 'unknown_target_range'));
  const reversed = quote({ targetMinM: 20, targetMaxM: 10 });
  assert.equal(reversed.status, 'invalid');
  assert.ok(hasIssue(reversed, 'invalid_target_range'));
});

test('sorties include per-sortie transit and takeoff/landing overhead', () => {
  // 40 minutes capture, 4 minutes overhead, 22 minutes usable battery:
  // each sortie has 18 minutes for capture, therefore 3 sorties and 52 minutes.
  const route = { totalLengthM: 12000, totalLineCount: 10, totalTurns: 0, passCount: 1, notes: [] };
  const result = quote({ mode: 'nadir', transitDistanceM: 150, takeoffLandingSeconds: 180, turnSeconds: 0 }, route);
  assert.equal(result.sorties, 3);
  assert.equal(result.estimatedMinutes, 52);
  assert.equal(result.timeLowMinutes, 41.6);
  assert.equal(result.timeHighMinutes, 62.4);
});

test('already-combined oblique routes are not multiplied again by five', () => {
  const result = quote({ transitDistanceM: 0, takeoffLandingSeconds: 0, turnSeconds: 0 });
  assert.equal(result.estimatedMinutes, 10);
  assert.equal(result.sorties, 1);
});

test('calibration applies to capture and turning, not per-sortie fixed overhead', () => {
  // (3000/5 + 15*4)*2 = 1320 capture seconds; 120 overhead; 1200 available.
  // 2 sorties -> 1560 seconds -> 26 minutes.
  const result = quote({ calibrationFactor: 2, transitDistanceM: 75, takeoffLandingSeconds: 90 });
  assert.equal(result.sorties, 2);
  assert.equal(result.estimatedMinutes, 26);
});

test('battery entirely consumed by overhead is invalid rather than an infinite loop', () => {
  const result = quote({ usableBatteryMinutes: 2, transitDistanceM: 75, takeoffLandingSeconds: 90 });
  assert.equal(result.status, 'invalid');
  assert.equal(result.sorties, null);
  assert.ok(hasIssue(result, 'battery_or_time_invalid'));
});

test('manual billing minutes override price while keeping the route estimate for comparison', () => {
  const auto = quote({ ratePerMinute: 1000, ratePerM2: 0 });
  const manual = quote({ manualFlightMinutes: 10, ratePerMinute: 1000, ratePerM2: 0 });
  assert.equal(manual.estimatedMinutes, auto.estimatedMinutes);
  assert.equal(manual.sorties, auto.sorties);
  assert.equal(manual.quoteMinutes, 10);
  assert.equal(manual.basePrice, 10000);
  assert.notEqual(auto.quoteMinutes, manual.quoteMinutes);
  assert.equal(quote({ manualFlightMinutes: 0 }).status, 'invalid');
});

test('valid manual minutes price missing or invalid routes without inventing estimates', () => {
  const settings = { manualFlightMinutes: 10, mode: 'nadir', obstacleTopM: 20, clearanceM: 10 };
  for (const routeSummary of [undefined, null, {},
    { totalLengthM: 0, totalLineCount: 0, totalTurns: 0, passCount: 0 },
    { ...ROUTE, totalLengthM: -1 },
  ]) {
    const input = { areaM2: 2000, routeSummary, settings };
    const result = estimateMission(input);
    assert.equal(result.status, 'provisional');
    assert.equal(result.quoteMinutes, 10);
    assert.equal(result.timePrice, 3000);
    assert.equal(result.areaPrice, 4000);
    assert.equal(result.basePrice, 4000);
    assert.equal(result.chargedBy, 'area');
    for (const key of ['estimatedMinutes', 'timeLowMinutes', 'timeHighMinutes', 'sorties', 'photosApprox']) {
      assert.equal(result[key], null, key);
    }
    approximate(result.gsdMaxCm, 80 / 36.4);
    assert.ok(hasIssue(result, 'manual_route_unavailable'));
    assert.ok(!hasIssue(result, 'route_mode_mismatch'));
    assert.ok(makeRuleAdvice(input, result).some((text) => text.includes('未算航線時間')));
  }
});

test('manual route fallback still reports known height and GSD conflicts', () => {
  const result = estimateMission({ areaM2: 2000, routeSummary: null, settings: {
    manualFlightMinutes: 10, targetMinM: 0, targetMaxM: 90,
    obstacleTopM: 85, clearanceM: 10, targetGsdCm: 1,
  } });
  assert.equal(result.status, 'conflict');
  assert.equal(result.basePrice, 4000);
  assert.equal(result.estimatedMinutes, null);
  assert.ok(hasIssue(result, 'manual_route_unavailable'));
  assert.ok(hasIssue(result, 'camera_below_target'));
  assert.ok(hasIssue(result, 'target_gsd_exceeded'));
  assert.ok(hasIssue(result, 'obstacle_clearance_conflict'));
});

test('manual route fallback never bypasses invalid area, rates, minutes, or main settings', () => {
  for (const input of [
    { areaM2: 2000, settings: {} },
    { areaM2: 0, settings: { manualFlightMinutes: 10 } },
    { areaM2: 2000, settings: { manualFlightMinutes: 10, ratePerMinute: -1 } },
    { areaM2: 2000, settings: { manualFlightMinutes: 0 } },
    { areaM2: 2000, settings: { manualFlightMinutes: NaN } },
    { areaM2: 2000, settings: { manualFlightMinutes: 10, speedMps: 0 } },
  ]) {
    const result = estimateMission({ ...input, routeSummary: null });
    assert.equal(result.status, 'invalid');
    assert.equal(result.basePrice, null);
  }
});

test('billing-area override is explicit and never silently computes a buffered area', () => {
  const override = quote({ manualFlightMinutes: 10, billingAreaM2: 3000, billingAreaBasis: 'capture' });
  assert.equal(override.areaPrice, 6000);
  assert.equal(override.basePrice, 6000);
  const missing = quote({ billingAreaBasis: 'capture' });
  assert.ok(hasIssue(missing, 'capture_area_not_supplied'));
  assert.equal(missing.areaPrice, 4000);
});

test('uncertainty is an adjustable scenario range, including zero uncertainty', () => {
  const result = quote({ uncertaintyPct: 0 });
  assert.equal(result.timeLowMinutes, result.estimatedMinutes);
  assert.equal(result.timeHighMinutes, result.estimatedMinutes);
  assert.equal(quote({ uncertaintyPct: -1 }).status, 'invalid');
  assert.equal(quote({ uncertaintyPct: 101 }).status, 'invalid');
});

test('photo estimate is reserved for nadir and oblique does not invent photo counts', () => {
  assert.equal(quote().photosApprox, null);
  const nadir = quote({ mode: 'nadir' }, { ...ROUTE, passCount: 1 });
  assert.ok(Number.isSafeInteger(nadir.photosApprox));
  assert.ok(nadir.photosApprox > 0);
  const footprint = footprintAtHeight(100);
  approximate(footprint.widthM, 5280 * (100 / 36.4) / 100);
  approximate(footprint.heightM, 3956 * (100 / 36.4) / 100);
});

test('mode mismatch stays provisional and malformed route/overlap is invalid', () => {
  const mismatch = quote({ obstacleTopM: 10, clearanceM: 10 }, { ...ROUTE, passCount: 1 });
  assert.equal(mismatch.status, 'provisional');
  assert.ok(hasIssue(mismatch, 'route_mode_mismatch'));
  assert.equal(quote({ sideOverlapPct: 100 }).status, 'invalid');
  assert.equal(quote({ frontOverlapPct: -1 }).status, 'invalid');
  assert.equal(quote({}, { ...ROUTE, totalLengthM: -1 }).status, 'invalid');
  assert.equal(quote({}, { ...ROUTE, totalTurns: 0.5 }).status, 'invalid');
  assert.equal(quote({ mode: 'invented' }).status, 'invalid');
});

test('unrepresentable monetary range is rejected rather than losing cents', () => {
  const result = quote({ manualFlightMinutes: 10, ratePerM2: 1e20 });
  assert.equal(result.status, 'invalid');
  assert.equal(result.basePrice, null);
  assert.ok(hasIssue(result, 'money_out_of_range'));
});

test('extreme finite inputs return an invalid result rather than throwing or emitting infinities', () => {
  for (const settings of [
    { manualFlightMinutes: 1e308 },
    { flightHeightM: 1e308, targetMinM: -1e308 },
    { speedMps: Number.MIN_VALUE },
    { usableBatteryMinutes: Number.MAX_VALUE },
  ]) {
    const result = quote(settings);
    assert.equal(result.status, 'invalid');
    for (const value of Object.values(result)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value));
    }
  }
  assert.deepEqual(footprintAtHeight(Number.MAX_VALUE), { widthM: null, heightM: null });
  assert.equal(gsdAtHeight(Number.MIN_VALUE), null);
});

test('decimal strings preserve a value just below the rounding boundary', () => {
  const result = quote({ manualFlightMinutes: 1, ratePerMinute: '1.00499999999999999999', ratePerM2: 0 }, ROUTE, 1);
  assert.equal(result.timePrice, 1);
});

test('functions do not mutate settings or geometry and advice is explicitly rule-based', () => {
  const settings = Object.freeze({ obstacleTopM: 10, clearanceM: 10 });
  const routeSummary = Object.freeze({ ...ROUTE, notes: Object.freeze(['樣區航線']) });
  const input = Object.freeze({ areaM2: 2000, settings, routeSummary });
  const before = JSON.stringify(input);
  const result = estimateMission(input);
  assert.equal(JSON.stringify(input), before);
  const advice = makeRuleAdvice(input, result);
  assert.ok(advice.some((text) => text.includes('不是 AI 自動判斷')));
  assert.ok(advice.some((text) => text.includes('不是安全或量測精度認證')));
  assert.ok(makeRuleAdvice({}, quote({ speedMps: 0 }))[0].includes('暫不採用'));
});
