import { DEFAULT_SETTINGS } from './estimation.mjs';
import { sampleFeature } from './geometry.mjs';

export const DRAFT_KEY = 'yishu-drone-quote-demo-draft-v1';
export const CASES_KEY = 'yishu-drone-quote-demo-cases-v1';
export const SCHEMA = 'yishu-drone-quote/v1';
export const modeNames = { oblique5: '傳統五向傾斜', smart2: '智慧傾斜（兩組格網近似）', nadir: '正下視測繪' };
export function id() { return globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2); }
export function makeProject(demo = false) {
  const feature = demo ? sampleFeature() : null;
  return { schema: SCHEMA, id: id(), name: demo ? '田尾景觀基地｜示範案' : '未命名空拍案件', client: '', purpose: '景觀設計參考', notes: '', company: '藝樹館', fileName: demo ? '內建示範範圍（非實測）' : '', isDemo: demo, ratesConfirmed: false, features: feature ? [feature] : [], selectedIds: feature ? [feature.properties.id] : [], settings: { ...DEFAULT_SETTINGS }, takeoffPoint: null, terrain: null, createdAt: new Date().toISOString(), savedAt: null };
}
function cleanText(value, max = 200) { return typeof value === 'string' ? value.slice(0, max) : ''; }
export function validateProject(raw) {
  if (!raw || raw.schema !== SCHEMA || !Array.isArray(raw.features)) throw new Error('這不是本工作台的案件備份檔，請選擇匯出的 JSON 檔。');
  if (raw.features.length > 100) throw new Error('案件包含過多範圍，請拆分後再匯入。');
  let coordinateCount = 0;
  const checkCoords = (value, depth = 0) => {
    if (depth > 4) throw new Error('範圍座標層級不正確。');
    if (!Array.isArray(value)) throw new Error('範圍座標格式不正確。');
    if (typeof value[0] === 'number') {
      coordinateCount++;
      if (coordinateCount > 25000 || value.length < 2 || !Number.isFinite(value[0]) || !Number.isFinite(value[1]) || Math.abs(value[0]) > 180 || Math.abs(value[1]) > 85) throw new Error('範圍座標超出支援限制。');
    } else { for (const child of value) checkCoords(child, depth + 1); }
  };
  const features = raw.features.map((feature, i) => {
    if (!feature?.geometry || !['Polygon', 'MultiPolygon'].includes(feature.geometry.type)) throw new Error('案件只支援多邊形範圍。');
    checkCoords(feature.geometry.coordinates);
    return { type: 'Feature', geometry: feature.geometry, properties: { id: cleanText(feature.properties?.id, 100) || 'boundary-' + i, name: cleanText(feature.properties?.name) || '範圍 ' + (i + 1) } };
  });
  if (new Set(features.map(f => f.properties.id)).size !== features.length) throw new Error('範圍識別碼重複，請重新匯入原始 KMZ。');
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(settings)) {
    const v = raw.settings?.[key];
    if (v === undefined) continue;
    if (typeof settings[key] === 'string') { if (typeof v === 'string' && v.length < 100) settings[key] = v; }
    else if (v === null || (typeof v === 'number' && Number.isFinite(v))) settings[key] = v;
  }
  const point = raw.takeoffPoint;
  const takeoffPoint = point && Number.isFinite(point.lat) && Number.isFinite(point.lng) && Math.abs(point.lat) < 85 && Math.abs(point.lng) <= 180 ? { lat: point.lat, lng: point.lng } : null;
  return { schema: SCHEMA, id: cleanText(raw.id, 100) || id(), name: cleanText(raw.name) || '匯入案件', client: cleanText(raw.client), company: cleanText(raw.company) || '藝樹館', purpose: cleanText(raw.purpose), notes: cleanText(raw.notes, 5000), fileName: cleanText(raw.fileName), isDemo: !!raw.isDemo, ratesConfirmed: !!raw.ratesConfirmed, features, selectedIds: features.filter(f => raw.selectedIds?.includes(f.properties.id)).map(f => f.properties.id), settings, takeoffPoint, terrain: raw.terrain && typeof raw.terrain === 'object' ? { source: cleanText(raw.terrain.source), fetchedAt: cleanText(raw.terrain.fetchedAt), sampleCount: Number(raw.terrain.sampleCount) || 0, takeoffElevation: Number.isFinite(raw.terrain.takeoffElevation) ? raw.terrain.takeoffElevation : null, warning: cleanText(raw.terrain.warning, 1000) } : null, createdAt: cleanText(raw.createdAt) || new Date().toISOString(), savedAt: cleanText(raw.savedAt) || null };
}
export function loadDraft() {
  try { const text = localStorage.getItem(DRAFT_KEY); return text ? validateProject(JSON.parse(text)) : makeProject(true); }
  catch { return makeProject(true); }
}
export function loadCases() {
  try { const rows = JSON.parse(localStorage.getItem(CASES_KEY) || '[]'); return Array.isArray(rows) ? rows.map(row => { try { return validateProject(row); } catch { return null; } }).filter(Boolean) : []; }
  catch { return []; }
}
export function downloadFile(name, data, type = 'application/json;charset=utf-8') {
  const blob = new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = name; document.body.appendChild(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function safeFileName(name) { return (name || '空拍案件').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80); }
export function quoteCsv(project, result, areaM2) {
  const rows = [['項目', '內容'], ['案件', project.name], ['客戶', project.client], ['用途', project.purpose], ['計費面積（平方公尺）', areaM2], ['計費飛行時間（分鐘）', result.quoteMinutes], ['時間單價', project.settings.ratePerMinute], ['面積單價', project.settings.ratePerM2], ['時間價格', result.timePrice], ['面積價格', result.areaPrice], ['取高價格（元）', result.basePrice], ['規劃狀態', result.statusLabel], ['相對起飛點高度（公尺）', project.settings.flightHeightM], ['最粗正下視參考 GSD（公分/像素）', result.gsdMaxCm], ['備註', '規劃概估；航線為簡化模型；GSD非量測誤差；未含另議服務與稅額。'], ['案件說明', project.notes]];
  const cell = value => { let s = value == null ? '' : String(value); if (/^[=+@\-\t\r]/.test(s) && typeof value !== 'number') s = "'" + s; return '"' + s.replaceAll('"', '""') + '"'; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}
