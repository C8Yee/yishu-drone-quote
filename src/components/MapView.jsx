import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Compass, Crosshair, Layers, Map as MapIcon } from 'lucide-react';

export default function MapView({ boundary, capture, route, takeoff, onTakeoff, picking, onPickToggle }) {
  const host = useRef(null), mapRef = useRef(null), shapeRef = useRef(null), tileRef = useRef(null), clickRef = useRef(null);
  const [basemap, setBasemap] = useState(true), [tileError, setTileError] = useState(false);
  clickRef.current = { picking, onTakeoff };
  useEffect(() => {
    if (!host.current) return;
    const map = L.map(host.current, { zoomControl: false, attributionControl: true, scrollWheelZoom: false }).setView([23.91, 120.53], 16);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>' });
    tiles.on('tileerror', () => setTileError(true));
    tiles.addTo(map); tileRef.current = tiles; mapRef.current = map;
    shapeRef.current = L.layerGroup().addTo(map);
    map.on('click', e => { if (clickRef.current.picking) clickRef.current.onTakeoff({ lat: e.latlng.lat, lng: e.latlng.lng }); });
    const observer = new ResizeObserver(() => map.invalidateSize()); observer.observe(host.current);
    return () => { observer.disconnect(); map.remove(); mapRef.current = null; };
  }, []);
  useEffect(() => {
    const map = mapRef.current, group = shapeRef.current;
    if (!map || !group) return;
    group.clearLayers();
    if (capture) L.geoJSON(capture, { style: { color: '#bf8a39', weight: 1.5, fillColor: '#f7c168', fillOpacity: .12, dashArray: '5 6' } }).addTo(group);
    if (boundary) {
      const layer = L.geoJSON(boundary, { style: { color: '#107c67', weight: 2.5, fillColor: '#279d84', fillOpacity: .17 } }).addTo(group);
      if (layer.getBounds().isValid()) map.fitBounds(layer.getBounds(), { padding: [65, 65], maxZoom: 18, animate: false });
    }
    if (route?.features?.length) L.geoJSON(route, { style: feature => ({ color: feature.properties?.kind === 'transit' ? '#8f79b9' : '#176ba1', opacity: .85, weight: 2, dashArray: feature.properties?.kind === 'transit' ? '3 5' : undefined }) }).addTo(group);
    if (takeoff) L.circleMarker([takeoff.lat, takeoff.lng], { radius: 7, color: '#fff', weight: 3, fillColor: '#163f37', fillOpacity: 1 }).bindTooltip('起飛點', { direction: 'top' }).addTo(group);
  }, [boundary, capture, route, takeoff]);
  useEffect(() => {
    const map = mapRef.current, layer = tileRef.current;
    if (!map || !layer) return;
    if (basemap) layer.addTo(map); else map.removeLayer(layer);
  }, [basemap]);
  return <div className={'map-shell' + (picking ? ' picking' : '')}>
    <div ref={host} className="map-canvas" aria-label="基地範圍與航線示意地圖" />
    <div className="map-top-label"><MapIcon size={14} /> {picking ? '請在地圖點選起飛位置' : '基地與拍攝範圍'} </div>
    <div className="north-label"><Compass size={20} /><span>N</span></div>
    <div className="map-actions"><button className={'map-button' + (picking ? ' active' : '')} onClick={onPickToggle}><Crosshair size={15} />{picking ? '取消選點' : '設定起飛點'}</button><button className="map-button" onClick={() => setBasemap(v => !v)}><Layers size={15} />{basemap ? '隱藏底圖' : '顯示底圖'}</button></div>
    {!boundary && <div className="map-empty"><MapIcon size={29} /><strong>從一個基地開始</strong><span>匯入 KML／KMZ，或載入示範案</span></div>}
    <div className="map-legend"><span><i className="legend-site" />交付範圍</span><span><i className="legend-capture" />外擴拍攝</span><span><i className="legend-route" />格網示意</span></div>
    {tileError && basemap && <div className="map-offline">部分底圖未載入；範圍與試算仍可使用。</div>}
  </div>;
}
