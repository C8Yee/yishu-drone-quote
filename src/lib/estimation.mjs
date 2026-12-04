/**
 * Planning estimates only. Defaults are editable examples, not market rates,
 * flight instructions, measured accuracy, or an official operating procedure.
 * All heights use the same datum: metres relative to the takeoff point.
 */
export const DEFAULT_SETTINGS = Object.freeze({
  flightHeightM: 80,
  targetMinM: 0,
  targetMaxM: 0,
  obstacleTopM: null,
  clearanceM: null,
  speedMps: 5,
  sideOverlapPct: 75,
  frontOverlapPct: 80,
  headingDeg: 0,
  mode: 'oblique5',
  bufferM: 10,
  transitDistanceM: 100,
  takeoffLandingSeconds: 90,
  turnSeconds: 4,
  usableBatteryMinutes: 22,
  calibrationFactor: 1,
  uncertaintyPct: 20,
  targetGsdCm: 3,
  ratePerMinute: 300,
  ratePerM2: 2,
  manualFlightMinutes: null,
  billingAreaM2: null,
  billingAreaBasis: 'delivery',
});

const MODE_PASSES = Object.freeze({ nadir: 1, oblique5: 5, smart2: 2 });
const MODE_NAMES = Object.freeze({
  nadir: '正下視', oblique5: '五向傾斜', smart2: '智慧傾斜雙航線',
});
const STATUS_LABELS = Object.freeze({
  invalid: '資料待修正',
  conflict: '規劃條件衝突',
  provisional: '暫估，待補資料',
  planned: '規劃條件通過',
});
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

const BASE_ASSUMPTIONS = Object.freeze([
  '預設參數與單價均為可編輯示例，不代表市場行情或 DJI 官方作業標準。',
  'GSD 使用 Mavic 3E 廣角 H/36.4 的正下視規劃近似，不代表斜拍全場解析度或模型量測精度。',
  '時間估算使用已包含全部模式航線的總長，不會再依模式重複乘上航線組數。',
  '校正係數套用於拍攝航線與轉彎時間；每趟另計往返起降點與起降作業，假設拍攝工作可分配至各趟。',
  '時間範圍採使用者設定的上下浮動百分比，是情境範圍，不是統計信賴區間。',
  '時間費與面積費各自計算至新臺幣小數兩位，再以整案金額取高；未加上其他費用。',
  '規劃條件通過只表示所填條件通過規則檢查，不表示已確認飛行安全、現場障礙完整性或實測精度。',
]);

function isBlank(value) {
  return value === null || value === undefined
    || (typeof value === 'string' && value.trim() === '');
}

function numberValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || !NUMBER_PATTERN.test(text) || text.length > 100) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

// Exact base-10 arithmetic for the decimal values supplied by the UI.
function decimalParts(value) {
  const text = String(value).trim();
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new TypeError('Invalid decimal');
  const fraction = match[3] ?? match[4] ?? '';
  const digits = `${match[2] ?? '0'}${fraction}`;
  return {
    coefficient: BigInt(digits) * (match[1] === '-' ? -1n : 1n),
    exponent: Number(match[5] ?? 0) - fraction.length,
  };
}

function roundedInteger(coefficient, exponent) {
  if (exponent >= 0) return coefficient * (10n ** BigInt(exponent));
  const divisor = 10n ** BigInt(-exponent);
  const sign = coefficient < 0n ? -1n : 1n;
  const magnitude = coefficient < 0n ? -coefficient : coefficient;
  return sign * ((magnitude + divisor / 2n) / divisor);
}

function round2(value) {
  const { coefficient, exponent } = decimalParts(value);
  const scaled = roundedInteger(coefficient, exponent + 2);
  const magnitude = scaled < 0n ? -scaled : scaled;
  // Convert after placing the decimal point: Number(1e310 cents) would
  // overflow even when the corresponding 1e308-unit value is finite.
  return Number(`${scaled < 0n ? '-' : ''}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, '0')}`);
}

function multiplyToCents(quantity, rate) {
  const a = decimalParts(quantity);
  const b = decimalParts(rate);
  return roundedInteger(a.coefficient * b.coefficient, a.exponent + b.exponent + 2);
}

function centsToNumber(cents) {
  if (cents < 0n || cents > MAX_SAFE_CENTS) return null;
  const amount = Number(cents) / 100;
  // Also reject numbers whose Number representation cannot round-trip a cent.
  const { coefficient, exponent } = decimalParts(amount.toFixed(2));
  return roundedInteger(coefficient, exponent + 2) === cents ? amount : null;
}

/** Positive camera-to-target height in metres -> approximate nadir cm/pixel. */
export function gsdAtHeight(heightM) {
  const height = numberValue(heightM);
  if (height === null || height <= 0) return null;
  const gsd = height / 36.4;
  return Number.isFinite(gsd) && gsd > 0 ? gsd : null;
}

/** Planning footprint from H/36.4 and the Mavic 3E's 5280 x 3956 image. */
export function footprintAtHeight(heightM) {
  const gsd = gsdAtHeight(heightM);
  if (gsd === null) return { widthM: null, heightM: null };
  const widthM = 52.8 * gsd;
  const frameHeightM = 39.56 * gsd;
  return Number.isFinite(widthM) && Number.isFinite(frameHeightM)
    ? { widthM, heightM: frameHeightM }
    : { widthM: null, heightM: null };
}

function emptyResult(issues, assumptions) {
  return {
    gsdMinCm: null,
    gsdMaxCm: null,
    aboveTargetMinM: null,
    aboveTargetMaxM: null,
    estimatedMinutes: null,
    timeLowMinutes: null,
    timeHighMinutes: null,
    quoteMinutes: null,
    sorties: null,
    photosApprox: null,
    timePrice: null,
    areaPrice: null,
    basePrice: null,
    chargedBy: null,
    status: 'invalid',
    statusLabel: STATUS_LABELS.invalid,
    issues,
    assumptions,
  };
}

/**
 * Monetary outputs are Numbers rounded to cents with exact decimal arithmetic.
 * Inputs that cannot preserve cents in that output representation are rejected.
 * Nullable settings also accept an empty input string as explicitly unknown.
 * routeSummary.totalLengthM already includes all passes for the chosen mode.
 */
export function estimateMission(input = {}) {
  const issues = [];
  const assumptions = [...BASE_ASSUMPTIONS];
  const supplied = input && typeof input === 'object' ? input : {};
  const rawSettings = supplied.settings;
  if (rawSettings !== undefined && (rawSettings === null
      || typeof rawSettings !== 'object' || Array.isArray(rawSettings))) {
    issues.push({ level: 'error', code: 'invalid_settings', text: '試算設定必須是完整的設定物件。' });
    return emptyResult(issues, assumptions);
  }
  const raw = { ...DEFAULT_SETTINGS, ...(rawSettings ?? {}) };

  function read(key, value, label, options = {}) {
    const { optional = false, min, max, positive = false, integer = false } = options;
    if (optional && isBlank(value)) return null;
    const parsed = numberValue(value);
    let text = '';
    if (parsed === null) text = `${label}請輸入有效數字。`;
    else if (integer && !Number.isSafeInteger(parsed)) text = `${label}須為可表示的整數。`;
    else if (positive && parsed <= 0) text = `${label}必須大於 0。`;
    else if (min !== undefined && parsed < min) text = `${label}不得小於 ${min}。`;
    else if (max !== undefined && parsed > max) text = `${label}不得大於 ${max}。`;
    if (text) issues.push({ level: 'error', code: `invalid_${key}`, text });
    return text ? null : parsed;
  }

  const areaM2 = read('areaM2', supplied.areaM2, '基地面積', { positive: true });
  const s = {
    flightHeightM: read('flightHeightM', raw.flightHeightM, '相對起飛點航高'),
    targetMinM: read('targetMinM', raw.targetMinM, '最低目標面相對高程', { optional: true }),
    targetMaxM: read('targetMaxM', raw.targetMaxM, '最高目標面相對高程', { optional: true }),
    obstacleTopM: read('obstacleTopM', raw.obstacleTopM, '障礙物頂部相對高程', { optional: true }),
    clearanceM: read('clearanceM', raw.clearanceM, '人為計畫預留高度', { optional: true, min: 0 }),
    speedMps: read('speedMps', raw.speedMps, '航線速度', { positive: true }),
    sideOverlapPct: read('sideOverlapPct', raw.sideOverlapPct, '旁向重疊率', { min: 0, max: 99.99 }),
    frontOverlapPct: read('frontOverlapPct', raw.frontOverlapPct, '前向重疊率', { min: 0, max: 99.99 }),
    headingDeg: read('headingDeg', raw.headingDeg, '航向角度', { min: 0, max: 360 }),
    bufferM: read('bufferM', raw.bufferM, '外擴距離', { min: 0 }),
    transitDistanceM: read('transitDistanceM', raw.transitDistanceM, '單趟轉場距離', { min: 0 }),
    takeoffLandingSeconds: read('takeoffLandingSeconds', raw.takeoffLandingSeconds, '每趟起降時間', { min: 0 }),
    turnSeconds: read('turnSeconds', raw.turnSeconds, '每次轉彎時間', { min: 0 }),
    usableBatteryMinutes: read('usableBatteryMinutes', raw.usableBatteryMinutes, '每趟電池可用分鐘', { positive: true }),
    calibrationFactor: read('calibrationFactor', raw.calibrationFactor, '時間校正係數', { positive: true }),
    uncertaintyPct: read('uncertaintyPct', raw.uncertaintyPct, '時間上下浮動比例', { min: 0, max: 100 }),
    targetGsdCm: read('targetGsdCm', raw.targetGsdCm, '目標 GSD', { positive: true }),
    ratePerMinute: read('ratePerMinute', raw.ratePerMinute, '每分鐘單價', { min: 0 }),
    ratePerM2: read('ratePerM2', raw.ratePerM2, '每平方公尺單價', { min: 0 }),
    manualFlightMinutes: read('manualFlightMinutes', raw.manualFlightMinutes, '手動計費分鐘', { optional: true, positive: true }),
    billingAreaM2: read('billingAreaM2', raw.billingAreaM2, '手動計費面積', { optional: true, positive: true }),
    mode: raw.mode,
    billingAreaBasis: raw.billingAreaBasis,
  };
  if (!Object.hasOwn(MODE_PASSES, s.mode)) {
    issues.push({ level: 'error', code: 'invalid_mode', text: '請選擇正下視、五向傾斜或智慧傾斜雙航線模式。' });
  }
  if (!['delivery', 'capture'].includes(s.billingAreaBasis)) {
    issues.push({ level: 'error', code: 'invalid_billingAreaBasis', text: '計費面積基礎須為交付範圍或拍攝範圍。' });
  }
  if (s.targetMinM !== null && s.targetMaxM !== null && s.targetMinM > s.targetMaxM) {
    issues.push({ level: 'error', code: 'invalid_target_range', text: '最低目標面高程不得高於最高目標面高程。' });
  }

  const mainInputsValid = !issues.some((issue) => issue.level === 'error');
  const routeIssueStart = issues.length;
  const route = supplied.routeSummary ?? {};
  const totalLengthM = read('totalLengthM', route.totalLengthM, '航線總長', { positive: true });
  const totalLineCount = read('totalLineCount', route.totalLineCount, '航線條數', { positive: true, integer: true });
  const totalTurns = read('totalTurns', route.totalTurns, '轉彎次數', { min: 0, integer: true });
  const passCount = read('passCount', route.passCount, '航線組數', { positive: true, integer: true });
  const routeAvailable = issues.length === routeIssueStart;
  // A valid manual duration can price the job without inventing a route.
  // Only route-field failures are relaxed; malformed main inputs still fail.
  if (!routeAvailable && mainInputsValid && s.manualFlightMinutes !== null) {
    issues.splice(routeIssueStart);
  }
  if (issues.some((issue) => issue.level === 'error')) return emptyResult(issues, assumptions);

  let conflict = false;
  let provisional = false;
  function flag(level, code, text, state = null) {
    issues.push({ level, code, text });
    if (state === 'conflict') conflict = true;
    if (state === 'provisional') provisional = true;
  }
  if (!routeAvailable) {
    flag('warning', 'manual_route_unavailable', '沒有有效格網航線，本次僅以手動分鐘與有效面積試算報價；未估算航線時間、時間範圍、趟數或照片張數。', 'provisional');
  }

  const aboveTargetMinM = s.targetMaxM === null ? null : s.flightHeightM - s.targetMaxM;
  const aboveTargetMaxM = s.targetMinM === null ? null : s.flightHeightM - s.targetMinM;
  if ([aboveTargetMinM, aboveTargetMaxM].some((value) => value !== null && !Number.isFinite(value))) {
    flag('error', 'height_out_of_range', '航高與目標面高度差超出可用數值範圍，請檢查高程資料。');
    return emptyResult(issues, assumptions);
  }
  const gsdMinCm = gsdAtHeight(aboveTargetMinM);
  const gsdMaxCm = gsdAtHeight(aboveTargetMaxM);

  if (s.targetMinM === null || s.targetMaxM === null) {
    flag('warning', 'unknown_target_range', '目標面高程範圍尚未完整填入，無法確認全區對目標面高度與 GSD。', 'provisional');
  }
  if ((aboveTargetMinM !== null && aboveTargetMinM <= 0)
      || (aboveTargetMaxM !== null && aboveTargetMaxM <= 0)) {
    flag('error', 'camera_below_target', '設定航高沒有高於已填入的目標面，無法使用本模型的正下視 GSD 估算。', 'conflict');
  }
  if (gsdMaxCm !== null && gsdMaxCm > s.targetGsdCm + 1e-10) {
    flag('error', 'target_gsd_exceeded', '最低目標面處的粗端 GSD 超過設定目標；目前航高與影像細節目標有衝突。', 'conflict');
  }
  if (s.obstacleTopM === null) {
    flag('warning', 'unknown_obstacle', '最高障礙物頂部相對高程未知，尚未檢查航高與障礙條件。', 'provisional');
  }
  if (s.clearanceM === null) {
    flag('warning', 'unknown_clearance', '人為計畫預留高度尚未填入，不能把未知值當作 0 公尺。', 'provisional');
  }
  if (s.obstacleTopM !== null && s.clearanceM !== null
      && s.flightHeightM < s.obstacleTopM + s.clearanceM - 1e-10) {
    flag('error', 'obstacle_clearance_conflict', '設定航高低於已知障礙物頂高加上人為計畫預留高度。', 'conflict');
  } else if (s.obstacleTopM !== null && s.clearanceM === null
      && s.flightHeightM <= s.obstacleTopM) {
    flag('error', 'below_known_obstacle', '設定航高沒有高於已知障礙物頂部；即使預留高度未知，仍已存在條件衝突。', 'conflict');
  }
  if (routeAvailable && passCount !== MODE_PASSES[s.mode]) {
    flag('warning', 'route_mode_mismatch', '航線組數與所選模式不同，時間先依實際傳入航線估算，請核對航線規劃。', 'provisional');
  }
  if (s.billingAreaBasis === 'capture' && s.billingAreaM2 === null) {
    flag('warning', 'capture_area_not_supplied', '已選拍攝範圍計費但未提供其面積，暫以傳入的基地面積試算。', 'provisional');
  }

  let sorties = null, totalMinutes = null;
  let estimatedMinutes = null, timeLowMinutes = null, timeHighMinutes = null;
  if (routeAvailable) {
    const captureSeconds = (totalLengthM / s.speedMps + totalTurns * s.turnSeconds) * s.calibrationFactor;
    const overheadSeconds = 2 * s.transitDistanceM / s.speedMps + s.takeoffLandingSeconds;
    const batterySeconds = s.usableBatteryMinutes * 60;
    const availableCaptureSeconds = batterySeconds - overheadSeconds;
    if (![captureSeconds, overheadSeconds, batterySeconds, availableCaptureSeconds].every(Number.isFinite)
        || captureSeconds <= 0 || availableCaptureSeconds <= 0) {
      flag('error', 'battery_or_time_invalid', availableCaptureSeconds <= 0
        ? '每趟往返與起降已耗盡設定的電池可用時間，沒有剩餘拍攝時間；請調整規劃。'
        : '時間計算超出可用數值範圍，請檢查航線長度、速度與時間設定。');
      return emptyResult(issues, assumptions);
    }
    // The tolerance only avoids an extra sortie caused by a floating-point tail.
    const sortieRatio = captureSeconds / availableCaptureSeconds;
    sorties = Math.max(1, Math.ceil(sortieRatio - Number.EPSILON * Math.max(1, sortieRatio) * 4));
    totalMinutes = (captureSeconds + sorties * overheadSeconds) / 60;
    if (!Number.isSafeInteger(sorties) || !Number.isFinite(totalMinutes) || totalMinutes <= 0) {
      flag('error', 'time_out_of_range', '估算趟數或分鐘數超出可用數值範圍。');
      return emptyResult(issues, assumptions);
    }
    estimatedMinutes = round2(totalMinutes);
    timeLowMinutes = round2(totalMinutes * (1 - s.uncertaintyPct / 100));
    timeHighMinutes = round2(totalMinutes * (1 + s.uncertaintyPct / 100));
  }
  const quoteMinutes = round2(s.manualFlightMinutes === null ? totalMinutes : raw.manualFlightMinutes);
  if (quoteMinutes <= 0) {
    flag('error', 'quote_minutes_too_small', '計費分鐘四捨五入至小數兩位後為 0，請輸入至少 0.01 分鐘或檢查航線。');
    return emptyResult(issues, assumptions);
  }
  const billingArea = s.billingAreaM2 ?? areaM2;
  const rawBillingArea = s.billingAreaM2 === null ? supplied.areaM2 : raw.billingAreaM2;
  const timeCents = multiplyToCents(quoteMinutes, raw.ratePerMinute);
  const areaCents = multiplyToCents(rawBillingArea, raw.ratePerM2);
  const timePrice = centsToNumber(timeCents);
  const areaPrice = centsToNumber(areaCents);
  if (timePrice === null || areaPrice === null) {
    flag('error', 'money_out_of_range', '計算金額過大，無法以此介面可靠保留至分；請檢查面積、時間與單價。');
    return emptyResult(issues, assumptions);
  }
  const chargedBy = timeCents === areaCents ? 'tie' : timeCents > areaCents ? 'time' : 'area';
  const basePrice = chargedBy === 'time' ? timePrice : areaPrice;

  let photosApprox = null;
  if (routeAvailable && s.mode === 'nadir' && aboveTargetMinM !== null && aboveTargetMinM > 0) {
    const footprint = footprintAtHeight(aboveTargetMinM);
    const photoSpacingM = footprint.heightM * (1 - s.frontOverlapPct / 100);
    const estimate = Math.ceil(totalLengthM / photoSpacingM) + totalLineCount;
    if (Number.isSafeInteger(estimate) && estimate > 0) photosApprox = estimate;
    assumptions.push('正下視照片張數以最高目標面影幅及前向重疊率粗估，另計各航線起點；不含補拍與轉彎拍攝。');
  } else if (routeAvailable) {
    assumptions.push('本次不估照片張數：傾斜模式的拍攝間隔、雲台切換或目標面資料不足，不能用正下視張數假裝精確。');
  } else {
    assumptions.push('沒有有效航線，本次不估算照片張數。');
  }
  if (s.targetMinM === 0 && s.targetMaxM === 0) {
    assumptions.push('目前目標面設為 0 公尺，代表假設與起飛點同高，並非系統自動查得地形。');
  }
  if (s.manualFlightMinutes !== null) {
    assumptions.push(routeAvailable
      ? '計費分鐘使用手動值；預估時間、時間範圍與趟數仍保留航線模型結果供比較。'
      : '計費分鐘使用手動值；沒有有效航線，預估時間、時間範圍與趟數均留空，不建立替代航線。');
  }
  assumptions.push(`計費面積採${s.billingAreaM2 === null ? '傳入基地' : '指定'}面積 ${billingArea} 平方公尺；面積基礎標示為${s.billingAreaBasis === 'capture' ? '拍攝範圍' : '交付範圍'}。`);
  if (Array.isArray(route.notes)) {
    for (const note of route.notes) {
      if (typeof note === 'string' && note.trim()) assumptions.push(`航線備註：${note.trim()}`);
    }
  }
  const status = conflict ? 'conflict' : provisional ? 'provisional' : 'planned';
  return {
    gsdMinCm, gsdMaxCm, aboveTargetMinM, aboveTargetMaxM,
    estimatedMinutes, timeLowMinutes, timeHighMinutes, quoteMinutes,
    sorties, photosApprox, timePrice, areaPrice, basePrice, chargedBy,
    status, statusLabel: STATUS_LABELS[status], issues, assumptions,
  };
}

/** Human-readable deterministic rules; this function does not call an AI model. */
export function makeRuleAdvice(input = {}, result) {
  if (!result || typeof result !== 'object') return ['請先提供基地範圍與航線資料，再進行規則試算。'];
  if (result.status === 'invalid') {
    const details = Array.isArray(result.issues)
      ? result.issues.filter((issue) => issue.level === 'error').map((issue) => issue.text)
      : [];
    return ['請先修正輸入資料，暫不採用本次時間或報價。', ...details];
  }
  const settings = { ...DEFAULT_SETTINGS, ...(input?.settings ?? {}) };
  const codes = new Set((result.issues ?? []).map((issue) => issue.code));
  const advice = [codes.has('manual_route_unavailable')
    ? '目前沒有有效格網航線，只依手動分鐘與面積進行報價規則計算；此處不是 AI 自動判斷。'
    : `目前依${MODE_NAMES[settings.mode] ?? '所選'}航線與填入參數進行規則計算；此處不是 AI 自動判斷。`];
  if (codes.has('unknown_obstacle') || codes.has('unknown_clearance') || codes.has('unknown_target_range')) {
    advice.push('先補齊目標面高差、最高障礙物頂高與人為預留高度；未知高程不能由基地面積或航拍畫面直接推定。');
  }
  if (codes.has('target_gsd_exceeded')) {
    advice.push('粗端 GSD 尚未符合目標；請一併檢視影像細節需求與障礙條件，再比較航高或分區方案，不能只為 GSD 直接降低航高。');
  }
  if (codes.has('obstacle_clearance_conflict') || codes.has('below_known_obstacle') || codes.has('camera_below_target')) {
    advice.push('目前高度條件有衝突，請先核對起飛點基準、地形與障礙資料並重新規劃；試算金額不代表該航線可以執行。');
  }
  if (codes.has('route_mode_mismatch')) advice.push('請讓航線組數與所選模式一致，再確認時間；不要再把已含全部航線的總長乘上模式組數。');
  if (result.sorties > 1) advice.push(`目前估算需 ${result.sorties} 趟，已按每趟計入往返及起降；現場換電與額外補拍仍需另行確認時間。`);
  if (!isBlank(settings.manualFlightMinutes)) advice.push(codes.has('manual_route_unavailable')
    ? '報價採手動填寫的計費分鐘；未算航線時間、趟數與照片張數，請另外確認 DJI 規劃值或實際作業資料。'
    : '報價採手動填寫的計費分鐘；航線估時仍列出供核對，兩者不會加總。');
  if (result.chargedBy === 'tie') advice.push('時間費與面積費相同，整案只計收其中一個金額。');
  else advice.push(`目前整案採較高的${result.chargedBy === 'time' ? '時間費' : '面積費'}，兩種費用不相加。`);
  if (result.status === 'planned') advice.push('所填條件通過規則檢查；請保留資料來源與現場覆核，這個狀態不是安全或量測精度認證。');
  return advice;
}
