import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import {
  parseKml, parseKmz, readBoundaryFile, mergeFeatures, measureFeature,
  bufferFeature, planGrid, sampleFeature,
} from '../src/lib/geometry.mjs';

const R = 6371008.8, DEG = Math.PI / 180, ORIGIN = [120.53, 23.91];
const ll = ([x, y]) => [ORIGIN[0] + x / (R * DEG * Math.cos(ORIGIN[1] * DEG)), ORIGIN[1] + y / (R * DEG)];
const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]].map(ll);
const rectangle = (x0, y0, x1, y1, id = 'a') => ({ type: 'Feature', properties: { id, name: id }, geometry: { type: 'Polygon', coordinates: [ring(x0, y0, x1, y1)] } });
const kml = (body) => `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>${body}</Document></kml>`;
const kmlPolygon = (feature, extra = '') => `<Placemark><name>測試基地</name>${extra}<Polygon>${feature.geometry.coordinates.map((r, i) => `<${i ? 'inner' : 'outer'}BoundaryIs><LinearRing><coordinates>${r.map((p) => `${p[0]},${p[1]},0`).join(' ')}</coordinates></LinearRing></${i ? 'inner' : 'outer'}BoundaryIs>`).join('')}</Polygon></Placemark>`;
const close = (actual, expected, tolerance = 0.02) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);

test('synthetic example measures about 2000 m² and has north-facing major axis', () => {
  const measured = measureFeature(sampleFeature());
  close(measured.areaM2, 2000, 0.02);
  close(measured.perimeterM, 180, 0.02);
  close(measured.majorHeadingDeg, 0, 0.001);
  assert.deepEqual(measured.center, ORIGIN);
  assert.ok(measured.bounds[0][0] < measured.bounds[1][0]);
});

test('KML parsing preserves altitude metadata but never uses viewing height', () => {
  const text = kml(kmlPolygon(rectangle(0, 0, 100, 100), '<LookAt><altitude>9876</altitude><range>9999</range></LookAt>'));
  const parsed = parseKml(text, 'test.kml');
  assert.equal(parsed.features.length, 1);
  assert.equal(parsed.features[0].properties.name, '測試基地');
  assert.equal(parsed.features[0].properties.altitudeMode, 'clampToGround');
  assert.deepEqual(parsed.features[0].properties.altitudeRangeM, [0, 0]);
  close(measureFeature(parsed.features[0]).areaM2, 10000, 0.1);
  assert.ok(parsed.warnings.some((w) => w.includes('LookAt')));
});

test('one Placemark with several Polygon elements produces MultiPolygon', () => {
  const a = kmlPolygon(rectangle(0, 0, 10, 10)).replace(/<\/?Placemark>|<name>.*?<\/name>/g, '');
  const b = kmlPolygon(rectangle(20, 0, 30, 10)).replace(/<\/?Placemark>|<name>.*?<\/name>/g, '');
  const parsed = parseKml(kml(`<Placemark><name>兩塊地</name><MultiGeometry>${a}${b}</MultiGeometry></Placemark>`));
  assert.equal(parsed.features[0].geometry.type, 'MultiPolygon');
  close(measureFeature(parsed.features[0]).areaM2, 200, 0.01);
});

test('holes subtract area and remain excluded from survey legs', () => {
  const feature = rectangle(0, 0, 100, 100);
  feature.geometry.coordinates.push(ring(30, 30, 70, 70));
  const parsed = parseKml(kml(kmlPolygon(feature))).features[0];
  close(measureFeature(parsed).areaM2, 8400, 0.1);
  close(measureFeature(parsed).perimeterM, 560, 0.02);
  const grid = planGrid(parsed, { spacingM: 20, headingDeg: 0, mode: 'nadir' });
  assert.equal(grid.totalLineCount, 5);
  assert.equal(grid.totalTurns, 4);
  let surveyedLength = 0;
  for (const segment of grid.route.features.filter((f) => f.properties.kind === 'survey')) {
    const [a, b] = segment.geometry.coordinates;
    const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const x = (middle[0] - ORIGIN[0]) * R * DEG * Math.cos(ORIGIN[1] * DEG);
    const y = (middle[1] - ORIGIN[1]) * R * DEG;
    assert.ok(!(x > 30.001 && x < 69.999 && y > 30.001 && y < 69.999), 'survey segment crossed a hole');
    surveyedLength += segment.properties.lengthM;
  }
  assert.ok(surveyedLength < 500);
  assert.ok(grid.route.features.some((f) => f.properties.kind === 'transit'));
  close(grid.totalLengthM, grid.route.features.reduce((sum, f) => sum + f.properties.lengthM, 0), 1e-6);
});

test('overlapping selected polygons are unioned once; no selection returns null', () => {
  const a = rectangle(0, 0, 100, 100, 'a'), b = rectangle(50, 0, 150, 100, 'b');
  const before = JSON.stringify(a);
  const merged = mergeFeatures([a, b], ['a', 'b']);
  close(measureFeature(merged).areaM2, 15000, 0.2);
  close(measureFeature(mergeFeatures([a, b], ['a'])).areaM2, 10000, 0.1);
  assert.equal(mergeFeatures([a, b], []), null);
  assert.equal(mergeFeatures([], undefined), null);
  assert.equal(JSON.stringify(a), before, 'input must not be mutated');
});

test('valid KMZ is a real ZIP and multiple KML files use root doc.kml', async () => {
  const text = kml(kmlPolygon(sampleFeature()));
  const packed = zipSync({ 'doc.kml': strToU8(text), 'other.kml': strToU8(kml(kmlPolygon(rectangle(0, 0, 100, 100)))) });
  const result = parseKmz(packed, 'real.kmz');
  close(measureFeature(result.features[0]).areaM2, 2000, 0.02);
  assert.ok(result.warnings.some((w) => w.includes('2 份 KML')));
  const file = { name: 'real.kmz', size: packed.byteLength, arrayBuffer: async () => packed.buffer };
  assert.equal((await readBoundaryFile(file)).features.length, 1);
  assert.throws(() => parseKmz(strToU8(text)), /ZIP/);
});

test('ZIP decompression is bounded before allocation and unsafe paths are rejected', () => {
  const packed = zipSync({ 'doc.kml': strToU8(kml(kmlPolygon(sampleFeature()))) });
  const forged = packed.slice();
  const view = new DataView(forged.buffer);
  let central = -1;
  for (let i = 0; i < forged.length - 4; i++) if (view.getUint32(i, true) === 0x02014b50) { central = i; break; }
  assert.ok(central > 0);
  view.setUint32(central + 24, 60 * 1024 * 1024, true);
  assert.throws(() => parseKmz(forged), /50 MB/);
  assert.throws(() => parseKmz(zipSync({ '../doc.kml': strToU8('<kml/>') })), /路徑/);
  assert.throws(() => parseKmz(packed.slice(0, -4)), /目錄/);
});

test('XML entities, link-only files, malformed XML, and non-polygons fail explicitly', () => {
  assert.throws(() => parseKml('<!DOCTYPE kml [<!ENTITY x SYSTEM "file:///etc/passwd">]><kml>&x;</kml>'), /DOCTYPE/);
  assert.throws(() => parseKml(kml('<NetworkLink><Link><href>https://example.invalid/a.kml</href></Link></NetworkLink>')), /NetworkLink/);
  assert.throws(() => parseKml(kml('<Placemark><Point><coordinates>120,24</coordinates></Point></Placemark>')), /Polygon/);
  assert.throws(() => parseKml('<kml><Document>'), /XML/);
  assert.throws(() => parseKml(''), /空/);
});

test('invalid coordinates, self-intersections, and invalid holes are rejected', () => {
  const invalid = rectangle(0, 0, 10, 10);
  invalid.geometry.coordinates[0][1] = [200, 24];
  assert.throws(() => measureFeature(invalid), /合法範圍/);
  const bow = rectangle(0, 0, 10, 10);
  bow.geometry.coordinates[0] = [[0, 0], [100, 100], [0, 100], [100, 0], [0, 0]].map(ll);
  assert.throws(() => measureFeature(bow), /自交/);
  const outsideHole = rectangle(0, 0, 100, 100);
  outsideHole.geometry.coordinates.push(ring(90, 90, 110, 110));
  assert.throws(() => measureFeature(outsideHole), /內洞/);
  const badAltitude = kml(kmlPolygon(sampleFeature())).replace(',0 ', ',NaN ');
  assert.throws(() => parseKml(badAltitude), /高度/);
  assert.throws(() => measureFeature(null), /Polygon/);
});

test('grid length includes all connectors, uses compass headings, and expands approximate passes', () => {
  const feature = rectangle(0, 0, 100, 60);
  const north = planGrid(feature, { spacingM: 20, headingDeg: 0, mode: 'nadir' });
  assert.equal(north.totalLineCount, 5);
  close(north.totalLengthM, 5 * 60 + 4 * 20, 0.002);
  const first = north.route.features.find((f) => f.properties.kind === 'survey').geometry.coordinates;
  close(first[0][0], first[1][0], 1e-10);
  const east = planGrid(feature, { spacingM: 20, headingDeg: 90, mode: 'nadir' });
  assert.equal(east.totalLineCount, 3);
  close(east.totalLengthM, 3 * 100 + 2 * 20, 0.002);
  const five = planGrid(feature, { spacingM: 20, headingDeg: 0, mode: 'oblique5' });
  const smart = planGrid(feature, { spacingM: 20, headingDeg: 0, mode: 'smart2' });
  assert.equal(five.passCount, 5);
  assert.equal(five.totalLineCount, 5 * 3 + 3 * 2);
  assert.ok(five.totalLengthM >= north.totalLengthM * 3 + east.totalLengthM * 2 - 0.01);
  assert.equal(smart.passCount, 2);
  assert.equal(smart.totalLineCount, 8);
  assert.ok(smart.notes.some((note) => note.includes('不是 DJI')));
  assert.deepEqual(five.route, north.route);
  assert.throws(() => planGrid(feature, { spacingM: 0 }), /間距/);
});

test('small disconnected polygon components receive a survey strip', () => {
  const a = rectangle(0, 0, 5, 20, 'a'), b = rectangle(95, 0, 100, 20, 'b');
  const combined = mergeFeatures([a, b]);
  const grid = planGrid(combined, { spacingM: 40, headingDeg: 0, mode: 'nadir' });
  assert.equal(grid.totalLineCount, 2);
  assert.equal(grid.route.features.filter((f) => f.properties.kind === 'survey').length, 2);
  assert.ok(grid.totalLengthM > 100, 'the between-component transit must be counted');
});

test('buffer returns expanded geometry without mutating the input', () => {
  const feature = sampleFeature();
  const buffered = bufferFeature(feature, 10);
  assert.ok(measureFeature(buffered).areaM2 > 4000);
  close(measureFeature(feature).areaM2, 2000, 0.02);
  assert.notEqual(bufferFeature(feature, 0), feature);
  assert.throws(() => bufferFeature(feature, -1), /緩衝/);
});
