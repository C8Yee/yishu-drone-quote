import { area as turfArea, buffer as turfBuffer, featureCollection, union as turfUnion } from '@turf/turf';
import { unzipSync } from 'fflate';
import { DOMParser as XmlDOMParser } from '@xmldom/xmldom';

// This module estimates survey coverage. It does not create an obstacle-avoiding
// flight mission, and none of the KML viewing-camera values are flight heights.
const EARTH_RADIUS_M = 6371008.8;
const DEG = Math.PI / 180;
const EPS_M = 1e-7;
const LIMITS = Object.freeze({
  fileBytes: 20 * 1024 * 1024,
  kmlBytes: 5 * 1024 * 1024,
  expandedZipBytes: 50 * 1024 * 1024,
  zipEntries: 256,
  features: 100,
  vertices: 10000,
  ringVertices: 5000,
  extentM: 50000,
  areaM2: 100000000,
  scanLines: 6000,
  surveySegments: 20000,
});

const fail = (message) => { throw new Error(message); };
const copy = (value) => JSON.parse(JSON.stringify(value));
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const localName = (node) => node.localName || node.nodeName?.split(':').at(-1);
const children = (node, name) => Array.from(node.childNodes || []).filter((n) => n.nodeType === 1 && (!name || localName(n) === name));
const descendants = (node, name) => Array.from(node.getElementsByTagName('*')).filter((n) => localName(n) === name);
const directText = (node, name) => children(node, name)[0]?.textContent?.trim() || '';
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function numberValue(value, label) {
  if (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    fail(`${label}不是有效數值。`);
  }
  const result = Number(value);
  if (!Number.isFinite(result)) fail(`${label}不是有限數值。`);
  return result;
}

function coordinate(point) {
  if (!Array.isArray(point) || point.length < 2 || !finite(point[0]) || !finite(point[1])) {
    fail('範圍含有空白或無效座標。');
  }
  if (point[0] < -180 || point[0] > 180 || point[1] < -90 || point[1] > 90) {
    fail('經緯度超出合法範圍；請確認座標順序為經度、緯度。');
  }
  if (Math.abs(point[1]) > 85) fail('目前的局部平面估算不支援緯度超過正負 85 度的範圍。');
  return [point[0], point[1]];
}

function geometryPolygons(feature) {
  const geometry = feature?.type === 'Feature' ? feature.geometry : null;
  if (geometry?.type === 'Polygon') return [geometry.coordinates];
  if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
  fail('請提供有效的 Polygon 或 MultiPolygon 範圍。');
}

function extentFor(polygons) {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
  for (const polygon of polygons) for (const ring of polygon) for (const point of ring) {
    west = Math.min(west, point[0]); east = Math.max(east, point[0]);
    south = Math.min(south, point[1]); north = Math.max(north, point[1]);
  }
  if (![west, east, south, north].every(Number.isFinite)) fail('範圍沒有可使用的座標。');
  if (east - west > 180) fail('目前不支援跨越國際換日線的範圍。');
  return { west, east, south, north, center: [(west + east) / 2, (south + north) / 2] };
}

function projectionFor(polygons) {
  const extent = extentFor(polygons);
  const [lng0, lat0] = extent.center;
  const scaleX = EARTH_RADIUS_M * DEG * Math.cos(lat0 * DEG);
  const scaleY = EARTH_RADIUS_M * DEG;
  if (Math.hypot((extent.east - extent.west) * scaleX, (extent.north - extent.south) * scaleY) > LIMITS.extentM) {
    fail('範圍對角線超過 50 公里，請拆成較小的基地再估算。');
  }
  return {
    extent,
    project: ([lng, lat]) => [(lng - lng0) * scaleX, (lat - lat0) * scaleY],
    unproject: ([x, y]) => [lng0 + x / scaleX, lat0 + y / scaleY],
  };
}

const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const between = (n, a, b) => n >= Math.min(a, b) - EPS_M && n <= Math.max(a, b) + EPS_M;
function onSegment(p, a, b) {
  const tolerance = EPS_M * Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
  return Math.abs(cross(a, b, p)) <= tolerance && between(p[0], a[0], b[0]) && between(p[1], a[1], b[1]);
}

function intersects(a, b, c, d) {
  if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - EPS_M || Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - EPS_M ||
      Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - EPS_M || Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - EPS_M) return false;
  if (onSegment(a, c, d) || onSegment(b, c, d) || onSegment(c, a, b) || onSegment(d, a, b)) return true;
  return (cross(a, b, c) > 0) !== (cross(a, b, d) > 0) && (cross(c, d, a) > 0) !== (cross(c, d, b) > 0);
}

function pointInRing(point, ring) {
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i], b = ring[i + 1];
    if (onSegment(point, a, b)) return 0;
    if ((a[1] > point[1]) !== (b[1] > point[1]) && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside ? 1 : -1;
}

function ringSegments(ring) {
  return ring.slice(0, -1).map((a, index) => {
    const b = ring[index + 1];
    return { a, b, index, minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]), minY: Math.min(a[1], b[1]), maxY: Math.max(a[1], b[1]) };
  });
}

function checkRing(ring) {
  let twiceArea = 0;
  const count = ring.length - 1;
  for (let i = 0; i < count; i++) {
    const a = ring[i], b = ring[i + 1], before = ring[(i + count - 1) % count];
    twiceArea += a[0] * b[1] - b[0] * a[1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < EPS_M) fail('範圍含有重複的連續頂點。');
    if (onSegment(b, before, a) || onSegment(before, a, b)) fail('範圍邊界折返重疊，請修正多邊形。');
  }
  const segments = ringSegments(ring).sort((a, b) => a.minX - b.minX);
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    for (let j = i + 1; j < segments.length && segments[j].minX <= a.maxX + EPS_M; j++) {
      const b = segments[j];
      const apart = Math.abs(a.index - b.index);
      if (apart === 1 || apart === count - 1 || a.maxY < b.minY - EPS_M || b.maxY < a.minY - EPS_M) continue;
      if (intersects(a.a, a.b, b.a, b.b)) fail('範圍邊界有自交或自我接觸，請在 Google Earth 修正後重新匯出。');
    }
  }
  if (Math.abs(twiceArea) < 0.0002) fail('範圍面積為零或過小，請檢查多邊形。');
}

function ringsIntersect(a, b) {
  const sa = ringSegments(a), sb = ringSegments(b).sort((x, y) => x.minX - y.minX);
  for (const x of sa) for (const y of sb) {
    if (y.minX > x.maxX + EPS_M) break;
    if (y.maxX < x.minX - EPS_M || y.maxY < x.minY - EPS_M || y.minY > x.maxY + EPS_M) continue;
    if (intersects(x.a, x.b, y.a, y.b)) return true;
  }
  return false;
}

function validatedFeature(input) {
  const original = geometryPolygons(input);
  if (!Array.isArray(original) || !original.length || original.length > LIMITS.features) fail('範圍的區塊數量無效或過多。');
  let vertexCount = 0;
  const polygons = original.map((polygon) => {
    if (!Array.isArray(polygon) || !polygon.length || polygon.length > 101) fail('多邊形缺少外環，或內洞過多。');
    return polygon.map((ring) => {
      if (!Array.isArray(ring) || ring.length < 4 || ring.length > LIMITS.ringVertices) fail('每個邊界環需要 4 至 5,000 個座標（含閉合點）。');
      vertexCount += ring.length;
      if (vertexCount > LIMITS.vertices) fail('範圍超過 10,000 個頂點，請先簡化邊界。');
      const clean = ring.map(coordinate);
      if (!samePoint(clean[0], clean.at(-1))) fail('多邊形邊界尚未閉合，首尾座標必須相同。');
      return clean;
    });
  });
  const projection = projectionFor(polygons);
  const projected = polygons.map((p) => p.map((r) => r.map(projection.project)));
  for (const polygon of projected) {
    for (const ring of polygon) checkRing(ring);
    const outer = polygon[0];
    for (let i = 1; i < polygon.length; i++) {
      if (pointInRing(polygon[i][0], outer) !== 1 || ringsIntersect(outer, polygon[i])) fail('內洞必須完整位於外邊界內，且不能接觸外邊界。');
      for (let j = 1; j < i; j++) {
        if (ringsIntersect(polygon[i], polygon[j]) || pointInRing(polygon[i][0], polygon[j]) >= 0 || pointInRing(polygon[j][0], polygon[i]) >= 0) {
          fail('多邊形的內洞互相重疊、接觸或巢狀，請先修正。');
        }
      }
    }
  }
  const feature = { type: 'Feature', properties: { ...(input.properties || {}) }, geometry: input.geometry.type === 'Polygon' ? { type: 'Polygon', coordinates: polygons[0] } : { type: 'MultiPolygon', coordinates: polygons } };
  if (input.id != null) feature.id = input.id;
  const areaM2 = turfArea(feature);
  if (!finite(areaM2) || areaM2 <= 0) fail('無法取得有效基地面積。');
  if (areaM2 > LIMITS.areaM2) fail('範圍超過 10,000 公頃，請分區估算。');
  return { feature, polygons, projected, projection, areaM2 };
}

function parseRing(element, metadata) {
  const linearRings = children(element, 'LinearRing');
  if (linearRings.length !== 1) fail('KML 邊界必須包含一個 LinearRing。');
  const raw = directText(linearRings[0], 'coordinates');
  if (!raw) fail('KML 多邊形缺少座標。');
  const tuples = raw.split(/\s+/);
  if (tuples.length > LIMITS.ringVertices) fail('單一邊界超過 5,000 個頂點，請先簡化。');
  return tuples.map((tuple) => {
    const parts = tuple.split(',');
    if (parts.length < 2 || parts.length > 3) fail('KML 座標格式應為經度,緯度[,高度]。');
    const point = coordinate([numberValue(parts[0], '經度'), numberValue(parts[1], '緯度')]);
    if (parts.length === 3) {
      const z = numberValue(parts[2], '高度');
      metadata.altitudes.push(z);
    }
    metadata.vertices++;
    if (metadata.vertices > LIMITS.vertices) fail('KML 超過 10,000 個頂點，請分區或簡化。');
    return point;
  });
}

/** Parse only stored polygon coordinates. No NetworkLink is fetched. */
export function parseKml(text, sourceName = '') {
  if (typeof text !== 'string' || !text.trim()) fail('KML 檔案是空的。');
  if (new TextEncoder().encode(text).byteLength > LIMITS.kmlBytes) fail('KML 超過 5 MB，請只匯出需要的基地邊界。');
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) fail('為避免外部實體與不受控內容，不能匯入包含 DOCTYPE 或 ENTITY 的 XML。');
  const problems = [];
  const Parser = globalThis.DOMParser || XmlDOMParser;
  let doc;
  try {
    const parser = globalThis.DOMParser ? new Parser() : new Parser({ onError: (level, message) => { if (level !== 'warning') problems.push(message); } });
    doc = parser.parseFromString(text, 'application/xml');
  } catch {
    fail('KML XML 格式不完整，請重新匯出。');
  }
  if (!doc?.documentElement || problems.length || descendants(doc, 'parsererror').length) fail('KML XML 格式不完整，請重新匯出。');
  const root = doc.documentElement;
  if (localName(root) !== 'kml') fail('這不是 KML 文件；請上傳 Google Earth 匯出的 KML 或 KMZ。');
  if (root.namespaceURI && !['http://www.opengis.net/kml/2.2', 'http://earth.google.com/kml/2.2', 'http://earth.google.com/kml/2.1', 'http://earth.google.com/kml/2.0'].includes(root.namespaceURI)) fail('不支援這個 KML 命名空間。');
  const polygons = descendants(root, 'Polygon');
  const links = descendants(root, 'NetworkLink');
  if (!polygons.length) fail(links.length ? '檔案只有網路連結或沒有本地多邊形；本工具不會下載 NetworkLink。請匯出實際基地範圍。' : '找不到 Polygon 範圍；地標、路徑、畫面視角不能當成基地面積。');
  if (polygons.length > LIMITS.features) fail('KML 超過 100 個多邊形，請只匯出需要的範圍。');
  const warnings = [];
  if (links.length) warnings.push('檔案含 NetworkLink，僅使用檔案內已有的多邊形；未下載任何外部資料。');
  if (descendants(root, 'Camera').length || descendants(root, 'LookAt').length) warnings.push('Camera／LookAt 是 Google Earth 觀看設定，已忽略，未用作飛行高度。');
  const groups = new Map();
  const metadata = { vertices: 0, altitudes: [] };
  for (const polygon of polygons) {
    let placemark = polygon.parentNode;
    while (placemark && placemark !== root && localName(placemark) !== 'Placemark') placemark = placemark.parentNode;
    const key = placemark && localName(placemark) === 'Placemark' ? placemark : polygon;
    if (!groups.has(key)) groups.set(key, { name: directText(key, 'name') || `範圍 ${groups.size + 1}`, coordinates: [], modes: new Set(), z: [] });
    const group = groups.get(key);
    const outers = children(polygon, 'outerBoundaryIs');
    if (outers.length !== 1) fail('每個 Polygon 必須有且只有一個外邊界。');
    const mode = directText(polygon, 'altitudeMode') || 'clampToGround';
    if (!['clampToGround', 'relativeToGround', 'absolute', 'clampToSeaFloor', 'relativeToSeaFloor'].includes(mode)) fail('KML 含未知高度模式。');
    group.modes.add(mode);
    const priorZ = metadata.altitudes.length;
    group.coordinates.push([parseRing(outers[0], metadata), ...children(polygon, 'innerBoundaryIs').map((inner) => parseRing(inner, metadata))]);
    group.z.push(...metadata.altitudes.slice(priorZ));
  }
  const features = Array.from(groups.values(), (group, index) => {
    const id = `boundary-${index + 1}`;
    const candidate = {
      type: 'Feature', id,
      properties: {
        id, name: group.name, sourceName: String(sourceName || ''),
        altitudeMode: group.modes.size === 1 ? [...group.modes][0] : 'mixed',
        hasStoredAltitude: group.z.length > 0,
        altitudeRangeM: group.z.length ? [Math.min(...group.z), Math.max(...group.z)] : null,
      },
      geometry: group.coordinates.length === 1 ? { type: 'Polygon', coordinates: group.coordinates[0] } : { type: 'MultiPolygon', coordinates: group.coordinates },
    };
    return validatedFeature(candidate).feature;
  });
  warnings.push('只從 KML 使用範圍座標。一般多邊形未附地形、樹高或建築高度，不能據此推算安全飛行高度。');
  if (metadata.altitudes.length) warnings.push('偵測到座標高度欄位，已保留其模式與範圍作參考；未當成實測地形或飛行高度。貼地模式的 0 不代表海拔 0 公尺。');
  return { features, warnings };
}

function inspectZip(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) fail('KMZ 不是完整的 ZIP 壓縮檔。');
  if (bytes.byteLength > LIMITS.fileBytes) fail('KMZ 超過 20 MB，請只保留基地邊界。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x04034b50) fail('KMZ 不是有效 ZIP，不能只把 KML 副檔名改成 KMZ。');
  let end = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) { end = i; break; }
  }
  if (end < 0) fail('KMZ 壓縮檔缺少完整的 ZIP 目錄。');
  const entries = view.getUint16(end + 10, true), countOnDisk = view.getUint16(end + 8, true);
  const size = view.getUint32(end + 12, true), offset = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || countOnDisk !== entries) fail('不支援分卷 KMZ。');
  if (entries === 65535 || size === 0xffffffff || offset === 0xffffffff) fail('不支援 ZIP64 KMZ，請匯出較小的範圍檔。');
  if (!entries || entries > LIMITS.zipEntries || offset + size > end) fail('KMZ 檔案數量或 ZIP 目錄不合理。');
  let cursor = offset, expanded = 0;
  const paths = new Set();
  const files = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) fail('KMZ ZIP 目錄已損壞。');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
    const compressed = view.getUint32(cursor + 20, true), original = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true), extra = view.getUint16(cursor + 30, true), comment = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const next = cursor + 46 + nameLength + extra + comment;
    if (next > offset + size || flags & 1 || ![0, 8].includes(method)) fail('KMZ 含加密、不支援或損壞的 ZIP 項目。');
    if (original === 0xffffffff || compressed === 0xffffffff || localOffset === 0xffffffff) fail('不支援 ZIP64 項目。');
    let path;
    try { path = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)); } catch { fail('KMZ 檔名編碼無效，請重新匯出 UTF-8 KMZ。'); }
    const normalized = path.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.split('/').includes('..') || normalized.includes('\0') || paths.has(normalized)) fail('KMZ 含重複或不安全的檔案路徑。');
    paths.add(normalized);
    expanded += original;
    if (expanded > LIMITS.expandedZipBytes) fail('KMZ 解壓後超過 50 MB，請只保留基地邊界。');
    if (localOffset + 30 > offset || view.getUint32(localOffset, true) !== 0x04034b50) fail('KMZ ZIP 項目位置錯誤。');
    const localFlags = view.getUint16(localOffset + 6, true), localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true), localExtraLength = view.getUint16(localOffset + 28, true);
    const dataEnd = localOffset + 30 + localNameLength + localExtraLength + compressed;
    if (dataEnd > offset || localFlags !== flags || localMethod !== method) fail('KMZ ZIP 資料與目錄不一致。');
    if (/\.kml$/i.test(normalized)) {
      if (original > LIMITS.kmlBytes) fail('KMZ 中的 KML 超過 5 MB，請先簡化或分區。');
      files.push({ path, normalized, original });
    }
    cursor = next;
  }
  if (cursor !== offset + size) fail('KMZ ZIP 目錄長度不一致。');
  if (!files.length) fail('KMZ 中找不到 KML 文件。');
  return files;
}

/** Read an actual ZIP/KMZ, with bounded decompression and no external access. */
export function parseKmz(bytes, sourceName = '') {
  const files = inspectZip(bytes);
  const selected = files.find((file) => file.normalized.toLowerCase() === 'doc.kml') || files.find((file) => !file.normalized.includes('/')) || files[0];
  let content;
  try {
    const unpacked = unzipSync(bytes, { filter: (file) => file.name === selected.path });
    content = unpacked[selected.path];
    if (!content || content.byteLength !== selected.original || content.byteLength > LIMITS.kmlBytes) fail('解壓內容長度不一致。');
  } catch {
    fail('KMZ 解壓失敗，檔案可能損壞或壓縮格式不相容。');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); } catch { fail('KML 不是有效 UTF-8，請從 Google Earth 重新匯出。'); }
  const result = parseKml(text, sourceName);
  if (files.length > 1) result.warnings.unshift(`KMZ 含 ${files.length} 份 KML，本次僅讀取 ${selected.normalized}；請確認是否為完整基地。`);
  return result;
}

export async function readBoundaryFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') fail('請選擇 KML 或 KMZ 檔案。');
  if (file.size > LIMITS.fileBytes) fail('檔案超過 20 MB，請只匯出基地範圍。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength || bytes.byteLength > LIMITS.fileBytes) fail('檔案是空的或超過 20 MB。');
  const name = String(file.name || 'boundary.kml');
  if (/\.kmz$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return parseKmz(bytes, name);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('檔案編碼無效，請上傳 UTF-8 KML 或真正的 KMZ。'); }
  return parseKml(text, name);
}

/** Union all selected pieces so overlapping selected areas are billed once. */
export function mergeFeatures(features, selectedIds) {
  if (!Array.isArray(features)) fail('範圍清單無效。');
  if (selectedIds != null && !Array.isArray(selectedIds) && !(selectedIds instanceof Set)) fail('選取範圍的識別碼清單無效。');
  if (!features.length) return null;
  const wanted = selectedIds == null ? null : new Set(Array.from(selectedIds, String));
  if (wanted && !wanted.size) return null;
  const selected = features.filter((f) => !wanted || wanted.has(String(f?.properties?.id ?? f?.id)));
  if (!selected.length) return null;
  const polygons = selected.flatMap((f) => {
    const { polygons: parts } = validatedFeature(f);
    return parts.map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates } }));
  });
  let result;
  try { result = polygons.length === 1 ? copy(polygons[0]) : turfUnion(featureCollection(polygons)); }
  catch { fail('範圍合併失敗，請檢查邊界是否重疊成無效形狀。'); }
  if (!result) fail('合併後沒有有效範圍。');
  result.properties = {
    id: 'merged-selection', name: selected.map((f) => f.properties?.name || '未命名範圍').join('、'),
    sourceIds: selected.map((f) => String(f.properties?.id ?? f.id ?? '')),
  };
  return validatedFeature(result).feature;
}

function distanceM(a, b) {
  const dLat = (b[1] - a[1]) * DEG, dLng = (b[0] - a[0]) * DEG;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(Math.max(0, s)), Math.sqrt(Math.max(0, 1 - s)));
}

function majorHeading(projected) {
  let A = 0, mx = 0, my = 0, xx = 0, yy = 0, xy = 0;
  for (const polygon of projected) for (let index = 0; index < polygon.length; index++) {
    const ring = polygon[index];
    let a2 = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      const [x, y] = ring[i], [u, v] = ring[i + 1], k = x * v - u * y;
      a2 += k; sx += (x + u) * k; sy += (y + v) * k;
      sxx += (x * x + x * u + u * u) * k;
      syy += (y * y + y * v + v * v) * k;
      sxy += (2 * x * y + x * v + u * y + 2 * u * v) * k;
    }
    const sign = Math.sign(a2) * (index === 0 ? 1 : -1);
    A += a2 * sign / 2; mx += sx * sign / 6; my += sy * sign / 6;
    xx += sxx * sign / 12; yy += syy * sign / 12; xy += sxy * sign / 24;
  }
  if (A <= 0) return 0;
  const varX = xx / A - (mx / A) ** 2, varY = yy / A - (my / A) ** 2, cov = xy / A - mx * my / A ** 2;
  if (Math.abs(varX - varY) + Math.abs(cov) < 1e-8) return 0;
  const angleFromEast = 0.5 * Math.atan2(2 * cov, varX - varY) / DEG;
  const heading = ((90 - angleFromEast) % 180 + 180) % 180;
  return Math.abs(heading - 180) < 1e-7 ? 0 : heading;
}

export function measureFeature(input) {
  const { polygons, projected, projection, areaM2 } = validatedFeature(input);
  let perimeterM = 0;
  for (const polygon of polygons) for (const ring of polygon) for (let i = 0; i < ring.length - 1; i++) perimeterM += distanceM(ring[i], ring[i + 1]);
  const { west, east, south, north, center } = projection.extent;
  return { areaM2, perimeterM, center, bounds: [[south, west], [north, east]], majorHeadingDeg: majorHeading(projected) };
}

export function bufferFeature(input, meters) {
  const { feature } = validatedFeature(input);
  if (!finite(meters) || meters < 0 || meters > 5000) fail('範圍緩衝距離須介於 0 至 5,000 公尺。');
  if (meters === 0) return copy(feature);
  let result;
  try { result = turfBuffer(feature, meters, { units: 'meters', steps: 8 }); }
  catch { fail('範圍緩衝計算失敗，請減少距離或檢查邊界。'); }
  if (!result) fail('緩衝後沒有有效範圍。');
  result.properties = { ...feature.properties, bufferM: meters };
  return validatedFeature(result).feature;
}

function mergedIntervals(intervals) {
  const sorted = intervals.filter(([a, b]) => b - a > EPS_M).sort((a, b) => a[0] - b[0]);
  const result = [];
  for (const interval of sorted) {
    const last = result.at(-1);
    if (last && interval[0] <= last[1] + EPS_M) last[1] = Math.max(last[1], interval[1]);
    else result.push([...interval]);
  }
  return result;
}

function buildPass(projected, spacingM, headingDeg) {
  const angle = headingDeg * DEG, u = [Math.sin(angle), Math.cos(angle)], v = [Math.cos(angle), -Math.sin(angle)];
  const rotated = projected.map((polygon) => polygon.map((ring) => ring.map(([x, y]) => [x * v[0] + y * v[1], x * u[0] + y * u[1]])));
  const ranges = rotated.map((polygon) => {
    const values = polygon[0].map((p) => p[0]);
    return [Math.min(...values), Math.max(...values)];
  });
  const min = Math.min(...ranges.map((r) => r[0])), max = Math.max(...ranges.map((r) => r[1]));
  const count = Math.max(1, Math.ceil((max - min) / spacingM - 1e-9));
  if (count > LIMITS.scanLines) fail('格網超過 6,000 列，請分區或調整間距。');
  const offsets = Array.from({ length: count }, (_, i) => (min + max) / 2 + (i - (count - 1) / 2) * spacingM);
  // Small disconnected components must not disappear between two scan lines.
  for (const [lo, hi] of ranges) if (!offsets.some((s) => s > lo + EPS_M && s < hi - EPS_M)) offsets.push((lo + hi) / 2);
  offsets.sort((a, b) => a - b);
  const uniqueOffsets = offsets.filter((s, i) => !i || Math.abs(s - offsets[i - 1]) > EPS_M);
  const unrotate = (s, t) => [s * v[0] + t * u[0], s * v[1] + t * u[1]];
  let rows = 0;
  const segments = [];
  for (const s of uniqueOffsets) {
    const intervals = [];
    for (const polygon of rotated) {
      const intersections = [];
      for (const ring of polygon) for (let i = 0; i < ring.length - 1; i++) {
        const [sa, ta] = ring[i], [sb, tb] = ring[i + 1];
        if ((sa <= s && sb > s) || (sb <= s && sa > s)) intersections.push(ta + (s - sa) / (sb - sa) * (tb - ta));
      }
      intersections.sort((a, b) => a - b);
      if (intersections.length % 2) fail('邊界交點無法配對，請檢查多邊形。');
      for (let i = 0; i < intersections.length; i += 2) intervals.push([intersections[i], intersections[i + 1]]);
    }
    const merged = mergedIntervals(intervals);
    if (!merged.length) continue;
    const reverse = rows % 2 === 1;
    for (const [lo, hi] of reverse ? merged.reverse() : merged) {
      segments.push({ a: unrotate(s, reverse ? hi : lo), b: unrotate(s, reverse ? lo : hi), row: rows });
      if (segments.length > LIMITS.surveySegments) fail('航段超過 20,000 段，請簡化範圍或分區估算。');
    }
    rows++;
  }
  if (!segments.length) fail('這個範圍無法建立格網，請檢查面積與間距。');
  return { segments, rows };
}

/** North=0°, clockwise. Five/smart modes are explicitly approximate grids. */
export function planGrid(input, { spacingM, headingDeg = 0, mode = 'nadir' } = {}) {
  if (!finite(spacingM) || spacingM < 0.5 || spacingM > 10000) fail('航線間距須介於 0.5 至 10,000 公尺。');
  if (!finite(headingDeg)) fail('航線方向必須是有效角度。');
  if (!['nadir', 'oblique5', 'smart2'].includes(mode)) fail('不支援這種拍攝模式。');
  const { projected, projection } = validatedFeature(input);
  const heading = ((headingDeg % 180) + 180) % 180;
  const headings = mode === 'oblique5' ? [heading, heading, heading, heading + 90, heading + 90] : mode === 'smart2' ? [heading, heading + 90] : [heading];
  const notes = [
    '以局部平面格網估算；總距離含拍攝段、列間、內洞與區塊間的直線轉場，不含起飛點往返。',
    '內洞只扣除拍攝航段；轉場可能穿越內洞，這不是避障或禁航區繞行航線。',
    '航線數按非空掃描列計算；轉彎數按列間轉場與組間銜接次數計算，轉彎附加秒數另計。',
  ];
  if (mode === 'oblique5') notes.push('五向以一組俯視與四組傾斜格網近似，尚未模擬傾斜視角造成的覆蓋位移；不是 DJI 官方航線規劃。');
  if (mode === 'smart2') notes.push('智慧模式僅以兩組互相垂直格網近似，不是 DJI 智慧傾斜的官方規劃或實際飛行時間。');
  if (headings.length > 1) notes.push('地圖僅繪製第一組格網；總距離、航線數與轉彎數已包含全部組數及組間銜接。');
  let totalLengthM = 0, totalLineCount = 0, totalTurns = 0, previous = null;
  const route = { type: 'FeatureCollection', features: [] };
  const addLeg = (a, b, kind, pass, row) => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length <= EPS_M) return;
    totalLengthM += length;
    if (pass === 0) route.features.push({ type: 'Feature', properties: { kind, pass: 1, row, lengthM: length }, geometry: { type: 'LineString', coordinates: [projection.unproject(a), projection.unproject(b)] } });
  };
  for (let pass = 0; pass < headings.length; pass++) {
    const built = buildPass(projected, spacingM, headings[pass]);
    let segments = built.segments;
    if (previous && Math.hypot(previous[0] - segments.at(-1).b[0], previous[1] - segments.at(-1).b[1]) < Math.hypot(previous[0] - segments[0].a[0], previous[1] - segments[0].a[1])) {
      segments = [...segments].reverse().map(({ a, b, row }) => ({ a: b, b: a, row }));
    }
    totalLineCount += built.rows;
    totalTurns += Math.max(0, built.rows - 1) + (pass > 0 ? 1 : 0);
    for (const segment of segments) {
      if (previous) addLeg(previous, segment.a, 'transit', pass, segment.row);
      addLeg(segment.a, segment.b, 'survey', pass, segment.row);
      previous = segment.b;
    }
  }
  if (![totalLengthM, totalLineCount, totalTurns].every(Number.isFinite)) fail('格網計算無法得到有限結果。');
  return { totalLengthM, totalLineCount, totalTurns, route, passCount: headings.length, notes };
}

/** Synthetic 40 m × 50 m example near Taiwan; not a real project boundary. */
export function sampleFeature() {
  const center = [120.53, 23.91];
  const dx = 20 / (EARTH_RADIUS_M * DEG * Math.cos(center[1] * DEG)), dy = 25 / (EARTH_RADIUS_M * DEG);
  return {
    type: 'Feature', id: 'sample-2000',
    properties: { id: 'sample-2000', name: '約 2,000 m² 示意基地（非真實案件）', synthetic: true },
    geometry: { type: 'Polygon', coordinates: [[
      [center[0] - dx, center[1] - dy], [center[0] + dx, center[1] - dy],
      [center[0] + dx, center[1] + dy], [center[0] - dx, center[1] + dy],
      [center[0] - dx, center[1] - dy],
    ]] },
  };
}
