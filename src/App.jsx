import { useEffect, useMemo, useRef, useState } from 'react';
import { Upload, Download, FileText, FolderOpen, Save, Plus, Layers, MapPin, Plane, Clock, ScanLine, SlidersHorizontal, Sparkles, CheckCircle2, AlertTriangle, Info, ChevronDown, ChevronRight, ArrowUpRight, Trash2, X, Printer, Settings2, CircleHelp, Cloud, RefreshCw, Mountain, Coins, Database, FileJson, Check, Copy, LoaderCircle } from 'lucide-react';
import { booleanPointInPolygon, point } from '@turf/turf';
import { readBoundaryFile, mergeFeatures, measureFeature, bufferFeature, planGrid } from './lib/geometry.mjs';
import { DEFAULT_SETTINGS, estimateMission, makeRuleAdvice, footprintAtHeight } from './lib/estimation.mjs';
import { loadDraft, loadCases, makeProject, validateProject, downloadFile, safeFileName, quoteCsv, modeNames, DRAFT_KEY, CASES_KEY } from './lib/project.mjs';
import MapView from './components/MapView.jsx';
import './App.css';

const STATIC_DEMO = __STATIC_DEMO__;
const SAMPLE_KMZ_URL = `${import.meta.env.BASE_URL}samples/example-2000.kmz`;
const fmt = (value, digits = 0) => Number.isFinite(value) ? value.toLocaleString('zh-TW', { maximumFractionDigits: digits, minimumFractionDigits: digits }) : '—';
const money = value => Number.isFinite(value) ? 'NT$ ' + fmt(value, Number.isInteger(value) ? 0 : 2) : '—';
const EMPTY_ROUTE = { totalLengthM: 0, totalLineCount: 0, totalTurns: 0, passCount: 0, route: { type: 'FeatureCollection', features: [] }, notes: [] };
const tabs = [{ id: 'workspace', name: '基地與飛行', icon: Layers }, { id: 'compare', name: '方案比較', icon: SlidersHorizontal }, { id: 'quote', name: '報價預覽', icon: FileText }, { id: 'cases', name: '案件紀錄', icon: FolderOpen }];
function statusClass(result) { return ['invalid', 'conflict'].includes(result?.status) ? 'danger' : result?.status === 'provisional' ? 'warning' : 'success'; }
function Field({ label, value, onChange, unit, min, max, step = 1, hint, optional = false, disabled = false, id }) {
  return <label className="field" htmlFor={id}><span className="field-label">{label}{optional && <small>選填</small>}</span><span className="input-wrap"><input id={id} type="number" value={value ?? ''} min={min} max={max} step={step} disabled={disabled} placeholder={optional ? '尚未提供' : ''} onChange={e => onChange(e.target.value === '' ? null : Number(e.target.value))} />{unit && <span className="input-unit">{unit}</span>}</span>{hint && <span className="field-hint">{hint}</span>}</label>;
}
function Notice({ type = 'info', children }) { const Icon = type === 'danger' || type === 'warning' ? AlertTriangle : Info; return <div className={'notice ' + type}><Icon size={17} /><div>{children}</div></div>; }
function Stat({ icon: Icon, label, value, unit, foot, tone }) { return <div className={'stat-card ' + (tone || '')}><div className="stat-label"><Icon size={17} /><span>{label}</span></div><div className="stat-number">{value}<small>{unit}</small></div><div className="stat-foot">{foot}</div></div>; }
function Heading({ icon: Icon, title, subtitle, action }) { return <div className="panel-heading"><div className="heading-with-icon">{Icon && <span className="section-icon"><Icon size={18} /></span>}<div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div></div>{action}</div>; }

export default function App() {
  const [project, setProject] = useState(loadDraft), [activeTab, setActiveTab] = useState('workspace');
  const [cases, setCases] = useState(loadCases), [message, setMessage] = useState(null), [importWarnings, setImportWarnings] = useState([]);
  const [busy, setBusy] = useState(''), [picking, setPicking] = useState(false), [showSetup, setShowSetup] = useState(false), [showHelp, setShowHelp] = useState(false), [confirmAction, setConfirmAction] = useState(null);
  const [service, setService] = useState({ aiConfigured: false, elevationConfigured: false, reachable: false });
  const [aiText, setAiText] = useState(''), [aiModel, setAiModel] = useState(''), [draftStatus, setDraftStatus] = useState('已儲存草稿');
  const fileRef = useRef(null), jsonRef = useRef(null), latestProject = useRef(project);
  latestProject.current = project;
  const s = project.settings;
  const update = patch => setProject(p => ({ ...p, ...patch }));
  const setting = (key, value) => setProject(p => ({
    ...p,
    ratesConfirmed: key.startsWith('ratePer') ? false : p.ratesConfirmed,
    terrain: ['targetMinM', 'targetMaxM', 'bufferM'].includes(key) ? null : p.terrain,
    settings: { ...p.settings, ...(key === 'bufferM' && p.terrain ? { targetMinM: 0, targetMaxM: 0 } : {}), [key]: value }
  }));
  const notify = (text, type = 'success') => setMessage({ text, type });

  useEffect(() => {
    const timer = setTimeout(() => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(project)); setDraftStatus('草稿已存於此瀏覽器'); } catch { setDraftStatus('儲存空間不足，請下載案件備份'); } }, 400);
    return () => clearTimeout(timer);
  }, [project]);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(null), 6500); return () => clearTimeout(timer); }, [message]);
  useEffect(() => {
    if (STATIC_DEMO) return;
    let alive = true;
    fetch('/api/status').then(r => r.json()).then(data => { if (alive) setService({ ...data, reachable: true }); }).catch(() => { if (alive) setService({ aiConfigured: false, elevationConfigured: false, reachable: false }); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { setAiText(''); setAiModel(''); }, [project.settings, project.features, project.selectedIds, project.purpose]);

  const geometry = useMemo(() => {
    try {
      const boundary = mergeFeatures(project.features, project.selectedIds);
      const metrics = boundary ? measureFeature(boundary) : null;
      const capture = boundary ? bufferFeature(boundary, Math.max(0, s.bufferM || 0)) : null;
      const captureMetrics = capture ? measureFeature(capture) : null;
      return { boundary, capture, metrics, captureMetrics, error: '' };
    } catch (error) { return { boundary: null, capture: null, metrics: null, captureMetrics: null, error: error.message }; }
  }, [project.features, project.selectedIds, s.bufferM]);

  function calculate(settings) {
    let grid = EMPTY_ROUTE, gridError = '';
    try {
      if (geometry.capture) {
        const aboveHighestTarget = settings.flightHeightM - (Number.isFinite(settings.targetMaxM) ? settings.targetMaxM : 0);
        const footprint = footprintAtHeight(aboveHighestTarget);
        const spacingM = footprint.widthM * (1 - settings.sideOverlapPct / 100);
        if (Number.isFinite(spacingM) && spacingM > 0 && Number.isFinite(settings.headingDeg)) {
          grid = planGrid(geometry.capture, { spacingM, headingDeg: settings.headingDeg, mode: settings.mode });
          if (!Number.isFinite(settings.targetMaxM)) grid.notes.push('目標面最高高差未知，本次格網暫按與起飛點同高試算。');
        }
      }
    } catch (error) { gridError = error.message; }
    const basisArea = settings.billingAreaBasis === 'capture' ? geometry.captureMetrics?.areaM2 : geometry.metrics?.areaM2;
    const areaM2 = settings.billingAreaM2 ?? basisArea ?? 0;
    const calculationSettings = settings.billingAreaBasis === 'capture' && settings.billingAreaM2 == null
      ? { ...settings, billingAreaM2: areaM2 } : settings;
    let result = estimateMission({ areaM2, routeSummary: grid, settings: calculationSettings });
    if ((gridError || geometry.error) && !settings.manualFlightMinutes) result = { ...result, status: 'invalid', statusLabel: '範圍需確認', basePrice: null, issues: [...(result.issues || []), { level: 'error', code: 'geometry', text: gridError || geometry.error }] };
    return { result, grid, areaM2, gridError };
  }
  const analysis = useMemo(() => calculate(s), [s, geometry]);
  const { result, grid, areaM2 } = analysis;
  const scenarios = useMemo(() => {
    const h = Number.isFinite(s.flightHeightM) ? s.flightHeightM : 80;
    return [...new Set([Math.max(10, h - 20), h, h + 20])].map(height => ({ height, ...calculate({ ...s, flightHeightM: height, manualFlightMinutes: null }) }));
  }, [s, geometry]);
  const ruleAdvice = useMemo(() => {
    try { return makeRuleAdvice({ areaM2, routeSummary: grid, settings: s }, result); }
    catch { return ['請先完成範圍與作業參數，系統會依規則整理建議。']; }
  }, [s, result, grid, areaM2]);

  async function importBoundary(file) {
    if (!file) return;
    setBusy('import');
    try {
      const imported = await readBoundaryFile(file);
      update({ features: imported.features, selectedIds: imported.features.map(f => f.properties.id), fileName: file.name, isDemo: false, name: project.isDemo || project.name === '未命名空拍案件' ? file.name.replace(/\.(kmz|kml)$/i, '') : project.name, takeoffPoint: null, terrain: null, settings: { ...project.settings, targetMinM: 0, targetMaxM: 0, obstacleTopM: null, clearanceM: null, manualFlightMinutes: null, billingAreaM2: null } });
      setImportWarnings(imported.warnings || []); setActiveTab('workspace');
      notify('已匯入 ' + imported.features.length + ' 個範圍。前案的高度、指定時間及指定面積已重設，請確認本案條件。');
    } catch (error) { notify(error.message || '無法讀取此檔案。', 'danger'); }
    finally { setBusy(''); if (fileRef.current) fileRef.current.value = ''; }
  }
  async function importProject(file) {
    if (!file) return;
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error('案件備份檔過大，請確認選擇正確的 JSON。');
      const restored = validateProject(JSON.parse(await file.text()));
      setProject(restored); setImportWarnings([]); setActiveTab('workspace'); notify('案件備份已載入。');
    } catch (error) { notify(error.message || '無法讀取案件備份。', 'danger'); }
    finally { if (jsonRef.current) jsonRef.current.value = ''; }
  }
  function saveCase() {
    const saved = { ...project, savedAt: new Date().toISOString() };
    const next = [saved, ...cases.filter(c => c.id !== saved.id)].slice(0, 30);
    try { localStorage.setItem(CASES_KEY, JSON.stringify(next)); setCases(next); update({ savedAt: saved.savedAt }); notify('案件已儲存在此裝置／此瀏覽器。建議下載 JSON 備份，方便換裝置使用。'); }
    catch { notify('此瀏覽器儲存空間不足，請先下載 JSON 案件備份。', 'danger'); }
  }
  function removeCase(caseId) {
    const next = cases.filter(c => c.id !== caseId);
    try { localStorage.setItem(CASES_KEY, JSON.stringify(next)); setCases(next); notify('已移除此瀏覽器中的案件紀錄。'); }
    catch { notify('無法更新案件紀錄。', 'danger'); }
  }
  function exportProject() { downloadFile(safeFileName(project.name) + '.json', JSON.stringify({ ...project, savedAt: new Date().toISOString() }, null, 2)); notify('案件備份已下載。'); }
  async function fetchElevation() {
    if (STATIC_DEMO) { setShowSetup(true); return; }
    if (!service.elevationConfigured) { setShowSetup(true); return; }
    if (!geometry.capture) { notify('請先匯入範圍。', 'warning'); return; }
    if (!project.takeoffPoint) { setPicking(true); setActiveTab('workspace'); notify('請先在地圖點選起飛位置，再查詢地形。', 'warning'); return; }
    const requestProject = project;
    setBusy('elevation');
    try {
      const bounds = geometry.captureMetrics.bounds;
      const locations = [{ ...project.takeoffPoint }];
      for (let row = 0; row < 5; row++) for (let col = 0; col < 5; col++) {
        const lat = bounds[0][0] + (bounds[1][0] - bounds[0][0]) * row / 4;
        const lng = bounds[0][1] + (bounds[1][1] - bounds[0][1]) * col / 4;
        if (booleanPointInPolygon(point([lng, lat]), geometry.capture)) locations.push({ lat, lng });
      }
      if (locations.length < 2) throw new Error('範圍太狹長，無法建立足夠的地形取樣點，請手動輸入高差。');
      const response = await fetch('/api/elevation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locations }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || '地形查詢失敗。');
      if (latestProject.current !== requestProject) { notify('案件內容已變更，這次高度結果未套用。請重新查詢。', 'warning'); return; }
      if (!Array.isArray(data.samples) || data.samples.length < 2) throw new Error('高度服務未回傳足夠資料。');
      const origin = data.samples[0].elevation, values = data.samples.slice(1).map(p => p.elevation - origin);
      setProject(p => ({ ...p, settings: { ...p.settings, targetMinM: Math.round(Math.min(...values) * 10) / 10, targetMaxM: Math.round(Math.max(...values) * 10) / 10 }, terrain: { source: data.source || 'Google Elevation API', fetchedAt: new Date().toISOString(), sampleCount: data.samples.length, takeoffElevation: origin, warning: data.warning || '地形取樣不含完整障礙物。' } }));
      notify('已帶入地形取樣高差。建物與樹冠高度仍需另外提供。', 'warning');
    } catch (error) { notify(error.message, 'danger'); }
    finally { setBusy(''); }
  }
  async function runAi() {
    if (STATIC_DEMO) { setShowSetup(true); return; }
    if (!service.aiConfigured) { setShowSetup(true); return; }
    if (!Number.isFinite(result.basePrice) || result.status === 'invalid') { notify('請先修正試算資料，再執行 AI 分析。', 'warning'); return; }
    const requestProject = project;
    setBusy('ai'); setAiText('');
    try {
      const response = await fetch('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: { name: project.name, purpose: project.purpose }, settings: s, metrics: { areaM2, captureAreaM2: geometry.captureMetrics?.areaM2, routeLengthM: grid.totalLengthM, terrain: project.terrain }, result }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || 'AI 服務暫時無法回覆。');
      if (latestProject.current !== requestProject) { notify('案件內容已變更，這次 AI 回覆未套用。請重新分析。', 'warning'); return; }
      setAiText(data.advice); setAiModel(data.model || '');
    } catch (error) { notify(error.message, 'danger'); }
    finally { setBusy(''); }
  }
  function newProject(demo) { setProject(makeProject(demo)); setImportWarnings([]); setAiText(''); setActiveTab('workspace'); setConfirmAction(null); }
  const resetWithConfirm = demo => setConfirmAction({ title: demo ? '載入示範案？' : '建立新案件？', description: '目前草稿會被替換。若要保留，請先儲存案件或下載 JSON 備份。', run: () => newProject(demo) });
  const issueRows = (result.issues || []).slice(0, 7);

  return <div className="app-shell">
    <input ref={fileRef} type="file" accept=".kmz,.kml" hidden onChange={e => importBoundary(e.target.files?.[0])} />
    <input ref={jsonRef} type="file" accept=".json" hidden onChange={e => importProject(e.target.files?.[0])} />
    <header className="topbar no-print"><a className="brand" href="#" onClick={e => { e.preventDefault(); setActiveTab('workspace'); }}><span className="brand-symbol"><Layers size={23} strokeWidth={1.8} /></span><span><strong>藝樹館</strong><small>空拍報價工作台</small></span><span className={"version-badge" + (STATIC_DEMO ? " demo-version-badge" : "")}>{STATIC_DEMO ? "線上展示版" : "V1.0"}</span></a><div className="top-actions"><span className="local-indicator"><span />{STATIC_DEMO ? "此裝置／此瀏覽器" : "本機工作空間"}</span><button className="icon-button" aria-label="操作說明" title="操作說明" onClick={() => setShowHelp(true)}><CircleHelp size={19} /></button><button className="icon-button" aria-label="服務設定" title="服務設定" onClick={() => setShowSetup(true)}><Settings2 size={19} /></button><button className="button secondary small" onClick={() => resetWithConfirm(false)}><Plus size={16} />新案件</button></div></header>
    <main className="main-content no-print">
      <section className="page-heading"><div><div className="eyebrow">SURVEY · PLAN · QUOTE</div><h1>讓每一份報價，都有依據。</h1><p>讀取基地範圍，評估飛行條件，找到適合這個案件的方案。</p></div><div className="page-actions"><button className="button secondary" onClick={saveCase} title="儲存在此裝置／此瀏覽器"><Save size={16} />儲存案件</button><button className="button primary" onClick={() => fileRef.current?.click()} disabled={busy === 'import'}>{busy === 'import' ? <LoaderCircle className="spin" size={17} /> : <Upload size={17} />}匯入 KMZ / KML</button></div></section>
      {STATIC_DEMO && <section className="demo-banner" aria-label="線上展示版說明"><Info size={20} /><div><strong>會議展示：可試算、比較方案與匯出報價</strong><p>案件僅儲存在此裝置／此瀏覽器。AI 與 Google 地形查詢尚未啟用，可先手動填高差並查看規則分析。</p></div></section>}
      <div className="project-strip"><div className="project-title"><span className="project-label">目前案件</span><input aria-label="案件名稱" value={project.name} onChange={e => update({ name: e.target.value.slice(0, 200) })} /><span className={'tag ' + (project.isDemo ? 'demo' : 'neutral')}>{project.isDemo ? '示範資料' : '實際案件'}</span></div><span className="autosave"><Check size={13} />{draftStatus}</span></div>
      <section className="stats-grid"><Stat icon={ScanLine} label="計費面積" value={fmt(areaM2, 1)} unit="m²" foot={s.billingAreaM2 != null ? '手動指定的計費面積' : s.billingAreaBasis === 'capture' ? '依外擴後拍攝範圍' : '依約定交付範圍'} /><Stat icon={Clock} label={s.manualFlightMinutes != null ? '指定飛行時間' : '預估飛行時間'} value={fmt(result.quoteMinutes, 1)} unit="分鐘" foot={s.manualFlightMinutes != null ? '採用手動／DJI 規劃值' : '情境範圍 ' + fmt(result.timeLowMinutes, 1) + '–' + fmt(result.timeHighMinutes, 1) + ' 分鐘'} /><Stat icon={ScanLine} label="最粗參考 GSD" value={fmt(result.gsdMaxCm, 2)} unit="cm/px" foot="正下視參考值；不等於量測誤差" /><Stat icon={Coins} label="基本概估價格" value={Number.isFinite(result.basePrice) ? '$ ' + fmt(result.basePrice, Number.isInteger(result.basePrice) ? 0 : 2) : '—'} foot={result.status === 'conflict' ? '規劃條件衝突，僅供情境比較' : '時間價格與面積價格取高'} tone="featured" /></section>
      <nav className="tabbar" aria-label="主要功能">{tabs.map(tab => <button key={tab.id} className={activeTab === tab.id ? 'active' : ''} onClick={() => setActiveTab(tab.id)}><tab.icon size={17} />{tab.name}{tab.id === 'cases' && <span className="tab-count">{cases.length}</span>}</button>)}<span className="tabbar-note">DJI Mavic 3E</span></nav>

      {activeTab === 'workspace' && <div className="workspace-grid">
        <div className="column-stack">
          <section className="panel map-panel"><Heading icon={MapPin} title="基地範圍" subtitle={project.fileName || '尚未匯入檔案'} action={<button className="text-button" onClick={() => resetWithConfirm(true)}>載入示範</button>} />
            <MapView boundary={geometry.boundary} capture={geometry.capture} route={grid.route} takeoff={project.takeoffPoint} picking={picking} onPickToggle={() => setPicking(v => !v)} onTakeoff={value => { setProject(p => ({ ...p, takeoffPoint: value, terrain: null, settings: { ...p.settings, targetMinM: 0, targetMaxM: 0, obstacleTopM: null, clearanceM: null } })); setPicking(false); notify(STATIC_DEMO ? '已更換起飛基準。原高差已重設，請重新手動填寫。' : '已更換起飛基準。原高差已重設，請重新填寫或查詢。', 'warning'); }} />
            <div className="map-caption"><span>顯示第一組格網；總長含全部組數。僅供估時，無法直接匯入 DJI。</span><span>{grid.totalLengthM > 0 ? fmt(grid.totalLengthM / 1000, 2) : '—'} km · {grid.passCount || '—'} 組近似</span></div>
            <div className="boundary-details"><div><span>交付範圍</span><strong>{fmt(geometry.metrics?.areaM2, 1)} <small>m²</small></strong></div><div><span>拍攝範圍</span><strong>{fmt(geometry.captureMetrics?.areaM2, 1)} <small>m²</small></strong></div><div><span>邊界周長</span><strong>{fmt(geometry.metrics?.perimeterM, 1)} <small>m</small></strong></div></div>
            {project.features.length > 1 && <div className="boundary-list"><span className="field-label">納入本案的範圍（重疊部分合併計算）</span>{project.features.map(f => <label className="checkbox-row" key={f.properties.id}><input type="checkbox" checked={project.selectedIds.includes(f.properties.id)} onChange={e => update({ selectedIds: e.target.checked ? [...project.selectedIds, f.properties.id] : project.selectedIds.filter(id => id !== f.properties.id) })} />{f.properties.name}</label>)}</div>}
            <div className="dropzone" onDragOver={e => { e.preventDefault(); e.currentTarget.classList.add('dragging'); }} onDragLeave={e => e.currentTarget.classList.remove('dragging')} onDrop={e => { e.preventDefault(); e.currentTarget.classList.remove('dragging'); importBoundary(e.dataTransfer.files?.[0]); }}><Upload size={18} /><span>拖放 <strong>KMZ 或 KML</strong> 到這裡</span><button className="text-button" onClick={() => fileRef.current?.click()}>選擇檔案</button></div>
            {STATIC_DEMO && <div className="demo-sample-row"><p>第一次操作？下載約 2,000 m² 的假想範圍，再用上方匯入功能試試。</p><a className="button secondary small" href={SAMPLE_KMZ_URL} download="example-2000.kmz"><Download size={15} />下載示範 KMZ</a></div>}
            {geometry.error && <div className="panel-pad"><Notice type="danger">{geometry.error}</Notice></div>}{importWarnings.length > 0 && <div className="panel-pad"><Notice type="warning">{importWarnings.join('；')}</Notice></div>}
          </section>

          <section className="panel"><Heading icon={Mountain} title="高度與地形依據" subtitle="所有高度差皆相對同一個起飛點" action={<button className="button secondary small" onClick={fetchElevation} disabled={!!busy}>{busy === 'elevation' ? <LoaderCircle size={15} className="spin" /> : <Cloud size={15} />}{STATIC_DEMO ? "服務說明" : "查詢地形"}</button>} /><div className="panel-body">
            <div className="field-grid two"><Field id="target-min" label="目標面最低高差" value={s.targetMinM} onChange={v => setting('targetMinM', v)} unit="m" step={.1} hint="地面低於起飛點時，填負數。" /><Field id="target-max" label="目標面最高高差" value={s.targetMaxM} onChange={v => setting('targetMaxM', v)} unit="m" step={.1} hint="影響與目標面的實際高度差。" /><Field id="obstacle-top" label="已知障礙物頂部高差" value={s.obstacleTopM} onChange={v => setting('obstacleTopM', v)} unit="m" step={.1} optional hint="留空代表未知；不是建物自身高度。" /><Field id="clearance" label="作業計畫預留距離" value={s.clearanceM} onChange={v => setting('clearanceM', v)} unit="m" min={0} optional hint="由操作人員評估填寫，非通用安全值。" /></div>
            {project.terrain ? <div className="source-note"><Database size={15} /><div><strong>{project.terrain.source}</strong><span>{project.terrain.sampleCount} 點地形取樣 · 起飛地表高程 {fmt(project.terrain.takeoffElevation, 1)} m · {new Date(project.terrain.fetchedAt).toLocaleString('zh-TW')}</span><span>取樣只用於地面高差；未自動填入障礙物高度。</span></div></div> : <Notice>{STATIC_DEMO ? "本展示版可手動輸入高差；初始 0 m 只是與起飛點同高的假設。Google 地形查詢需後端服務，未知障礙物請留空。" : "目標面初始 0 m 代表暫假設與起飛點同高，並非查得高程。查詢地形需先指定起飛點及設定服務；未知障礙物請留空。"}</Notice>}
          </div></section>
        </div>

        <div className="column-stack">
          <section className="panel"><Heading icon={Plane} title="作業參數" subtitle="用一致的假設，比較不同案件" /><div className="panel-body"><label className="field"><span className="field-label">拍攝方式</span><span className="select-wrap"><select value={s.mode} onChange={e => setting('mode', e.target.value)}>{Object.entries(modeNames).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select><ChevronDown size={15} /></span></label>
            <div className="field-grid two"><Field id="flight-height" label="相對起飛點航高" value={s.flightHeightM} onChange={v => setting('flightHeightM', v)} unit="m" min={1} max={1000} /><Field id="target-gsd" label="目標參考 GSD" value={s.targetGsdCm} onChange={v => setting('targetGsdCm', v)} unit="cm/px" min={.1} max={100} step={.1} /><Field id="speed" label="作業飛行速度" value={s.speedMps} onChange={v => setting('speedMps', v)} unit="m/s" min={.1} max={30} step={.1} /><Field id="heading" label="航線方向角" value={s.headingDeg} onChange={v => setting('headingDeg', v)} unit="°" min={0} max={359} /></div>
            <div className="inline-note">方向角以北向為 0°、順時針增加。</div><button className="text-button with-icon" onClick={() => geometry.metrics && setting('headingDeg', Math.round(geometry.metrics.majorHeadingDeg))} disabled={!geometry.metrics}><SlidersHorizontal size={14} />依範圍長邊設定方向</button>
            <div className="field-grid two top-space"><Field id="buffer" label="額外外擴距離" value={s.bufferM} onChange={v => setting('bufferM', v)} unit="m" min={0} max={500} hint="KMZ 已外擴時可填 0。" /><Field id="manual-time" label="指定飛行時間" value={s.manualFlightMinutes} onChange={v => setting('manualFlightMinutes', v)} unit="分鐘" min={.1} step={.1} optional hint="填入後優先用於計價，例如 DJI 預估值。" /></div>
            <details className="advanced"><summary>更多估時參數 <ChevronDown size={15} /></summary><div className="field-grid two"><Field id="sidelap" label="旁向重疊率" value={s.sideOverlapPct} onChange={v => setting('sideOverlapPct', v)} unit="%" min={10} max={95} /><Field id="frontlap" label="前向重疊率" value={s.frontOverlapPct} onChange={v => setting('frontOverlapPct', v)} unit="%" min={10} max={95} /><Field id="turn" label="每次折返附加時間" value={s.turnSeconds} onChange={v => setting('turnSeconds', v)} unit="秒" min={0} max={120} /><Field id="takeoff" label="每趟起降時間" value={s.takeoffLandingSeconds} onChange={v => setting('takeoffLandingSeconds', v)} unit="秒" min={0} max={600} /><Field id="transit" label="起飛點至測區單程" value={s.transitDistanceM} onChange={v => setting('transitDistanceM', v)} unit="m" min={0} max={20000} /><Field id="battery" label="每趟可用空中時間" value={s.usableBatteryMinutes} onChange={v => setting('usableBatteryMinutes', v)} unit="分鐘" min={1} max={120} /><Field id="calibration" label="時間校正係數" value={s.calibrationFactor} onChange={v => setting('calibrationFactor', v)} min={.5} max={5} step={.05} /><Field id="uncertainty" label="情境上下浮動" value={s.uncertaintyPct} onChange={v => setting('uncertaintyPct', v)} unit="%" min={0} max={100} /></div><p className="field-hint">初始值是可調試算假設。情境區間不是統計信賴區間；前向重疊影響影像需求，格網估時尚未模擬逐張觸發與雲台切換。</p></details>
          </div></section>

          <section className="panel pricing-panel"><Heading icon={Coins} title="計價設定" subtitle="同一案件先加總，再取較高價格" /><div className="panel-body"><div className="field-grid two"><Field id="minute-rate" label="時間單價" value={s.ratePerMinute} onChange={v => setting('ratePerMinute', v)} unit="元/分" min={0} step={1} /><Field id="area-rate" label="面積單價" value={s.ratePerM2} onChange={v => setting('ratePerM2', v)} unit="元/m²" min={0} step={.1} /></div>
            <label className="field"><span className="field-label">面積計價依據</span><span className="select-wrap"><select value={s.billingAreaBasis} onChange={e => setting('billingAreaBasis', e.target.value)}><option value="delivery">交付基地面積</option><option value="capture">外擴後拍攝面積</option></select><ChevronDown size={15} /></span></label><details className="advanced compact"><summary>指定計費面積 <ChevronDown size={15} /></summary><Field id="billing-area" label="人工確認的計費面積" value={s.billingAreaM2} onChange={v => setting('billingAreaM2', v)} unit="m²" min={.1} step={.1} optional hint="留空時使用上方選擇的幾何面積。" /></details>
            <div className="price-lines"><div className={result.chargedBy === 'time' ? 'chosen' : ''}><span>時間價格</span><strong>{money(result.timePrice)}</strong></div><div className={result.chargedBy === 'area' ? 'chosen' : ''}><span>面積價格</span><strong>{money(result.areaPrice)}</strong></div></div>
            <label className="checkbox-row rate-check"><input type="checkbox" checked={project.ratesConfirmed} onChange={e => update({ ratesConfirmed: e.target.checked })} />我已確認本案單價</label>{!project.ratesConfirmed && <p className="field-hint">目前費率為示例，不代表市場行情；請依你們的成本與服務內容調整。</p>}
          </div></section>
        </div>
      </div>}

      {activeTab === 'compare' && <div className="compare-layout"><section className="panel"><Heading icon={SlidersHorizontal} title="比較高度情境" subtitle="同一範圍、相同費率，讓取捨看得見" /><div className="panel-body"><Notice>以下皆使用格網自動估時；不沿用手動指定的飛行分鐘數。這些是報價情境，未驗證現場可飛性。</Notice><div className="scenario-grid">{scenarios.map(item => <div className={'scenario-card' + (item.height === s.flightHeightM ? ' current' : '')} key={item.height}><div className="scenario-top"><span>{item.height === s.flightHeightM ? '目前高度' : item.height < s.flightHeightM ? '較低高度情境' : '較高高度情境'}</span>{item.height === s.flightHeightM && <CheckCircle2 size={16} />}</div><h3>{fmt(item.height)} <small>m</small></h3><span className={'status-badge ' + statusClass(item.result)}>{item.result.statusLabel}</span><dl><div><dt>參考 GSD</dt><dd>{fmt(item.result.gsdMaxCm, 2)} cm/px</dd></div><div><dt>預估飛行</dt><dd>{fmt(item.result.quoteMinutes, 1)} 分</dd></div><div><dt>預估趟數</dt><dd>{item.result.sorties ?? '—'} 趟</dd></div><div><dt>基本概估</dt><dd>{money(item.result.basePrice)}</dd></div></dl><button className={'button full ' + (item.height === s.flightHeightM ? 'secondary' : 'primary')} disabled={item.result.status === 'invalid'} onClick={() => { setProject(p => ({ ...p, settings: { ...p.settings, flightHeightM: item.height, manualFlightMinutes: null } })); notify('已採用此高度情境，並切換為自動估時。'); }}>採用此情境</button></div>)}</div><p className="section-note">參考 GSD 較小代表影像取樣較細，仍需確認遮蔽、覆蓋及量測檢核要求。提高航高不會自動產生折價。</p></div></section><section className="panel"><Heading icon={Sparkles} title="方案建議" subtitle={STATIC_DEMO ? "依輸入條件提供規則分析" : "固定規則先檢查，AI 再協助解釋"} /><div className="panel-body"><div className="advice-label"><CheckCircle2 size={16} /><strong>規則檢查</strong><span>本機計算，非 AI 回覆</span></div><ul className="advice-list">{(Array.isArray(ruleAdvice) ? ruleAdvice : []).map((text, i) => <li key={i}>{typeof text === 'string' ? text : text.text}</li>)}</ul><div className="ai-divider" /><div className="ai-header"><div><strong>AI 方案分析</strong><p>{STATIC_DEMO ? "線上展示版提供規則分析，AI 服務需另接後端。" : "依本案資料整理取捨與缺漏，保留原始報價公式。"}</p></div><button className={"button " + (STATIC_DEMO ? "secondary" : "primary")} onClick={runAi} disabled={!!busy}>{busy === 'ai' ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}{STATIC_DEMO ? '查看服務說明' : service.aiConfigured ? '取得 AI 分析' : '設定 AI 服務'}</button></div>{aiText ? <div className="ai-result"><span className="tag neutral">AI 回覆 · {aiModel}</span><div>{aiText}</div></div> : <div className="ai-empty"><Sparkles size={21} /><span>{STATIC_DEMO ? 'AI 分析尚未啟用。上方是依本案數字產生的規則檢查，並非 AI 回覆。' : service.aiConfigured ? '分析只會使用本案輸入與計算結果，不會自行查證現場障礙物。' : '尚未設定 AI 金鑰。上方規則檢查與所有基本試算仍可使用。'}</span></div>}</div></section></div>}

      {activeTab === 'quote' && <div className="quote-layout"><section className="panel"><Heading icon={FileText} title="報價資料" subtitle="儲存這次計價的規格與假設" /><div className="panel-body"><div className="field-grid two"><label className="field"><span className="field-label">服務單位</span><input value={project.company} onChange={e => update({ company: e.target.value.slice(0, 200) })} /></label><label className="field"><span className="field-label">客戶／聯絡單位</span><input value={project.client} placeholder="輸入客戶名稱" onChange={e => update({ client: e.target.value.slice(0, 200) })} /></label></div><label className="field"><span className="field-label">成果用途</span><span className="select-wrap"><select value={project.purpose} onChange={e => update({ purpose: e.target.value })}><option>景觀設計參考</option><option>基地展示與紀錄</option><option>需量測檢核的成果</option><option>其他用途</option></select><ChevronDown size={15} /></span></label><label className="field"><span className="field-label">交付內容與補充說明</span><textarea rows={5} value={project.notes} placeholder="例如：交付 3D 模型與正射底圖；量測檢核、CAD 線圖、交通及後製範圍另議。" onChange={e => update({ notes: e.target.value.slice(0, 5000) })} /></label><div className="export-actions"><button className="button primary" onClick={() => window.print()} disabled={!Number.isFinite(result.basePrice)}><Printer size={16} />列印／另存 PDF</button><button className="button secondary" onClick={() => downloadFile(safeFileName(project.name) + '-報價.csv', quoteCsv(project, result, areaM2), 'text/csv;charset=utf-8')} disabled={!Number.isFinite(result.basePrice)}><Download size={16} />匯出 CSV</button><button className="button secondary" onClick={exportProject}><FileJson size={16} />案件 JSON</button></div><p className="section-note">PDF 由瀏覽器列印功能另存。價格為基本作業概估，未自動加入稅額、交通、建模後製或其他另議服務。</p></div></section><QuotePreview project={project} result={result} areaM2={areaM2} metrics={geometry.metrics} grid={grid} /></div>}

      {activeTab === 'cases' && <section className="panel"><Heading icon={FolderOpen} title="已儲存案件" subtitle="僅儲存在此裝置／此瀏覽器；下載 JSON 備份可帶到其他裝置" action={<button className="button secondary small" onClick={() => jsonRef.current?.click()}><Upload size={15} />匯入案件 JSON</button>} /><div className="panel-body">{cases.length ? <div className="case-list">{cases.map(item => <div className="case-row" key={item.id}><span className="case-icon"><FileText size={21} /></span><div className="case-info"><strong>{item.name}</strong><span>{item.client || '尚未填寫客戶'} · {item.savedAt ? new Date(item.savedAt).toLocaleString('zh-TW') : '未記錄時間'}</span></div><span className="tag neutral">{item.isDemo ? '示範' : '案件'}</span><button className="button secondary small" onClick={() => setConfirmAction({ title: '載入此案件？', description: '目前草稿會被替換，請先儲存需要保留的修改。', run: () => { setProject(validateProject(item)); setActiveTab('workspace'); setImportWarnings([]); setConfirmAction(null); notify('已載入案件。'); } })}>開啟</button><button className="icon-button" title="下載備份" aria-label={'下載 ' + item.name} onClick={() => downloadFile(safeFileName(item.name) + '.json', JSON.stringify(item, null, 2))}><Download size={17} /></button><button className="icon-button" title="移除紀錄" aria-label={'移除 ' + item.name} onClick={() => setConfirmAction({ title: '移除這筆案件紀錄？', description: '只移除此瀏覽器中的紀錄，已下載的備份不受影響。', run: () => { removeCase(item.id); setConfirmAction(null); } })}><Trash2 size={17} /></button></div>)}</div> : <div className="empty-state"><FolderOpen size={34} /><h3>把第一個案件保存下來</h3><p>在工作台完成試算後，點選「儲存案件」。</p><button className="button primary" onClick={saveCase}><Save size={16} />儲存目前案件</button></div>}<Notice>清除瀏覽器資料可能移除這些紀錄；請定期下載 JSON 備份。不同電腦與瀏覽器不會自動同步。</Notice></div></section>}

      {activeTab !== 'cases' && <section className="assessment-strip"><div className="assessment-title"><span className={'status-badge ' + statusClass(result)}>{result.statusLabel || '等待資料'}</span><strong>本案規劃檢查</strong><span>航前概估，交付成果仍需另行驗收。</span></div>{issueRows.length > 0 && <ul>{issueRows.map((issue, i) => <li key={issue.code || i}><span className={issue.level === 'error' ? 'issue-dot red' : 'issue-dot'} />{issue.text}</li>)}</ul>}</section>}
      <footer className="app-footer"><span>藝樹館 · 空拍作業概估 V1.0</span><div><button onClick={() => setShowHelp(true)}>計算依據與使用說明</button><button onClick={exportProject}>下載案件備份</button><span>所有金額以新臺幣表示</span></div></footer>
    </main>

    <div className="print-only"><QuotePreview project={project} result={result} areaM2={areaM2} metrics={geometry.metrics} grid={grid} /></div>
    {message && <div className={'toast no-print ' + message.type} role="status">{message.type === 'success' ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}<span>{message.text}</span><button aria-label="關閉提示" onClick={() => setMessage(null)}><X size={16} /></button></div>}
    {showSetup && <Modal title={STATIC_DEMO ? '展示版服務說明' : '外部服務設定'} subtitle={STATIC_DEMO ? '手動高差、規則分析與報價功能可直接使用' : '服務金鑰保留在本機後端，不放入網頁程式'} onClose={() => setShowSetup(false)}>
      {STATIC_DEMO ? <>
        <div className="service-list">
          <div><Cloud size={20} /><span><strong>Google 地形查詢</strong><small>本版請手動提供目標面高差與已知障礙物頂部高差。</small></span><span className="tag neutral">未啟用</span></div>
          <div><Sparkles size={20} /><span><strong>AI 方案分析</strong><small>可查看依本案數字產生的規則分析；本版沒有呼叫 AI。</small></span><span className="tag neutral">未啟用</span></div>
        </div>
        <div className="top-space"><Notice>AI 與 Google 地形查詢需另接後端服務。線上展示版可使用 KMZ、面積、手動高差、估時、方案比較與報價輸出；此頁不需要輸入服務金鑰。</Notice></div>
        <p className="section-note">案件僅儲存在此裝置／此瀏覽器。若要換裝置或保留會議結果，請下載案件 JSON 備份。</p>
        <p className="section-note">KMZ 解析與報價計算在瀏覽器內進行，原檔不會上傳；顯示底圖時會向 OpenStreetMap 請求目前視野的圖磚。</p>
      </> : <><div className="service-list"><div><Cloud size={20} /><span><strong>Google 高度查詢</strong><small>只取地形高程，不能自動取得完整樹高與建物障礙。</small></span><span className={'tag ' + (service.elevationConfigured ? 'ok' : 'neutral')}>{service.elevationConfigured ? '已設定' : '未設定'}</span></div><div><Sparkles size={20} /><span><strong>AI 方案分析</strong><small>{service.model || '模型由 OPENAI_MODEL 設定'}</small></span><span className={'tag ' + (service.aiConfigured ? 'ok' : 'neutral')}>{service.aiConfigured ? '已設定' : '未設定'}</span></div></div><ol className="instruction-list"><li>在專案根目錄將 <code>.env.example</code> 複製為 <code>.env</code>。</li><li>填入需要使用的服務金鑰；不使用的項目可留空。</li><li>在終端機停止服務，再重新執行 <code>npm run dev</code>，並重新整理網頁。</li></ol><Notice>沒有設定服務時，KMZ、面積、手動高度、估時、規則檢查及報價功能仍可使用。外部 API 的使用費依供應商帳戶計收。</Notice>{!service.reachable && <Notice type="warning">目前未連上本機 API。請依操作說明用 npm run dev 或 npm start 啟動，不能直接雙擊 index.html。</Notice>}</>}
    </Modal>}
    {showHelp && <Modal title="這份概估如何計算？" subtitle="每個結果，都能回到原始條件" onClose={() => setShowHelp(false)}><div className="help-content"><h3>面積與範圍</h3><p>讀取多邊形的經緯度，扣除內孔並合併重疊範圍。面積為水平面積；外擴距離是額外輸入，不會自動知道 KMZ 是否已經外擴。</p><h3>航高與參考 GSD</h3><p>M3E 廣角正下視規劃近似採 H / 36.4（cm/px）。H 是相機至目標面的垂直高度差。斜拍、遮蔽與不同表面無法用單一 GSD 保證完整模型品質。</p><h3>飛行時間</h3><p>依側向重疊與參考影幅產生格網，計算拍攝線與轉場距離，再加入折返、往返、起降及換趟影響。傳統傾斜用五組、智慧傾斜用兩組格網近似，未重現 DJI 規劃器、雲台切換與逐張觸發。建議逐案對照 DJI 規劃值或實飛紀錄校正。</p><h3>報價</h3><p>取「整案飛行分鐘數 × 每分鐘單價」與「計費面積 × 每平方公尺單價」的較高者。指定分鐘數會取代自動估時用於計價；未加入隱藏附加費或稅額。</p><h3>資料與狀態</h3><p>未知障礙物保持未知。已知條件衝突時，金額只能供情境比較；條件初步通過也不代表已核實飛行安全或測量精度。{STATIC_DEMO ? "本展示版提供規則分析，未啟用雲端 AI 回覆。" : "規則建議與真正的雲端 AI 回覆會分別標示。"}</p><div className="reference-links"><a href="https://developers.google.com/kml/documentation/kmlreference" target="_blank" rel="noreferrer">Google KML 格式 <ArrowUpRight size={13} /></a><a href="https://support.dji.com/help/content?customId=zh-cn03400007051&documentType=artical&lang=zh-CN&paperDocType=paper&re=CN&spaceId=34" target="_blank" rel="noreferrer">DJI M3E GSD 公式 <ArrowUpRight size={13} /></a><a href="https://support.pix4d.com/hc/en-us/articles/202558889" target="_blank" rel="noreferrer">影像與模型精度 <ArrowUpRight size={13} /></a></div></div></Modal>}
    {confirmAction && <Modal title={confirmAction.title} onClose={() => setConfirmAction(null)}><p>{confirmAction.description}</p><div className="modal-actions"><button className="button secondary" onClick={() => setConfirmAction(null)}>取消</button><button className="button primary" onClick={confirmAction.run}>確定</button></div></Modal>}
  </div>;
}

function Modal({ title, subtitle, onClose, children }) {
  const closeRef = useRef(null);
  useEffect(() => { const previous = document.activeElement; closeRef.current?.focus(); const key = event => { if (event.key === 'Escape') onClose(); if (event.key === 'Tab') { const focusable = closeRef.current?.closest('.modal')?.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]'); if (!focusable?.length) return; const first = focusable[0], last = focusable[focusable.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } } }; document.addEventListener('keydown', key); const before = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.removeEventListener('keydown', key); document.body.style.overflow = before; previous?.focus?.(); }; }, []);
  return <div className="modal-backdrop no-print" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}><section className="modal" role="dialog" aria-modal="true" aria-label={title}><header><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button ref={closeRef} className="icon-button" aria-label="關閉視窗" onClick={onClose}><X size={20} /></button></header><div className="modal-body">{children}</div></section></div>;
}

function QuotePreview({ project, result, areaM2, metrics, grid }) {
  const s = project.settings;
  return <article className="quote-paper"><div className="quote-paper-top"><div className="quote-logo"><Layers size={23} /><strong>{project.company || '藝樹館'}</strong></div><span>作業概估單</span></div><div className="quote-title"><span>SURVEY ESTIMATE</span><h2>{project.name || '未命名案件'}</h2><p>{project.client || '客戶待填'} · {new Date().toLocaleDateString('zh-TW')}</p></div><div className="quote-status"><span className={'status-badge ' + statusClass(result)}>{result.statusLabel}</span>{project.isDemo && <span className="tag demo">示範資料</span>}{!project.ratesConfirmed && <span className="tag demo">費率尚未確認</span>}</div><table className="quote-table"><tbody><tr><th>成果用途</th><td>{project.purpose}</td></tr><tr><th>拍攝方式</th><td>M3E · {modeNames[s.mode]}</td></tr><tr><th>計費面積</th><td>{fmt(areaM2, 2)} m² {s.billingAreaM2 != null ? '（人工指定）' : s.billingAreaBasis === 'capture' ? '（拍攝範圍）' : '（交付範圍）'}</td></tr><tr><th>計費飛行時間</th><td>{fmt(result.quoteMinutes, 2)} 分鐘{s.manualFlightMinutes != null ? '（手動指定）' : '（格網近似）'}</td></tr><tr><th>規劃航高</th><td>{fmt(s.flightHeightM, 1)} m，相對起飛點</td></tr><tr><th>參考影像取樣</th><td>{fmt(result.gsdMinCm, 2)}–{fmt(result.gsdMaxCm, 2)} cm/px，正下視參考</td></tr></tbody></table><div className="quote-calculation"><div><span>時間價格</span><small>{fmt(result.quoteMinutes, 2)} 分 × {fmt(s.ratePerMinute, 2)} 元</small><strong>{money(result.timePrice)}</strong></div><div><span>面積價格</span><small>{fmt(areaM2, 2)} m² × {fmt(s.ratePerM2, 2)} 元</small><strong>{money(result.areaPrice)}</strong></div></div><div className="quote-total"><div><strong>基本作業概估</strong><span>兩種計價取高 · 未計稅及另議項目</span></div><strong>{money(result.basePrice)}</strong></div>{['conflict', 'invalid'].includes(result.status) && <div className="quote-warning">本案存在規劃衝突或資料錯誤；此金額僅供情境比較，不能作為原規格已可交付的承諾。</div>}<div className="quote-notes"><h3>交付與補充說明</h3><p>{project.notes || '交付格式、範圍、建模後製、檢核要求與其他服務，須另行確認。'}</p><h3>計算假設與待確認事項</h3><ul><li>格網近似航線 {grid.totalLengthM > 0 ? fmt(grid.totalLengthM / 1000, 2) : '—'} km；預估 {result.sorties ?? '—'} 趟。未重現 DJI 官方航線規劃。</li><li>幾何面積以完整值計價，畫面顯示至小數兩位；金額四捨五入至分。高度依輸入資料概估；{project.terrain ? '地形來源：' + project.terrain.source + '。' : '尚未接入本案外部高程查詢。'}</li><li>GSD 為影像取樣參考，非模型量測誤差。傾斜面、遮蔽與成果品質需另行確認。</li>{(result.issues || []).slice(0, 5).map((issue, i) => <li key={i}>{issue.text}</li>)}</ul></div><div className="quote-paper-footer">藝樹館空拍報價工作台 V1.0 · 航前概估，成果依約定驗收</div></article>;
}
