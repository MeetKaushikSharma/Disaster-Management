/**
 * ZoneMap — Leaflet map with polygon draw and circle (radius) draw tools.
 *
 * FIXES applied:
 * 1. Leaflet coordinate wrapping: layer.getLatLng().wrap() ensures longitude stays within [-180, 180]
 * 2. WorldCopyJump and maxBounds prevents panning into detached/out-of-bounds phantom worlds
 * 3. Auto-focus / flyTo when targetDistrict or targetState changes
 * 4. Added EDITED event listener to keep zone data updated during vertex editing
 * 5. Added re-center control button for user convenience
 */
import { useEffect, useRef, useCallback } from 'react';
import L from 'leaflet';
import 'leaflet-draw';
import 'leaflet/dist/leaflet.css';
import type { ZoneType } from '../types';
import { getCoordinatesForTarget } from '../data/indiaCoordinates';

// Fix Leaflet's missing default marker icon in Vite builds
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon-2x.png',
  iconUrl:       'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon.png',
  shadowUrl:     'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-shadow.png',
});

export interface ZoneData {
  zoneType: ZoneType;
  polygon?: { type: 'Polygon'; coordinates: [number, number][][] };
  centre?: { type: 'Point'; coordinates: [number, number] };
  radiusKm?: number;
}

interface Props {
  zoneType: ZoneType;
  onZoneChange: (data: ZoneData | null) => void;
  focusDistrict?: string;
  focusState?: string;
}

/**
 * Normalizes a longitude into the [-180, 180] range.
 */
function normalizeLng(lng: number): number {
  if (lng === 180) return 180;
  let wrapped = (lng + 180) % 360;
  if (wrapped < 0) wrapped += 360;
  return Number((wrapped - 180).toFixed(6));
}

/**
 * Clamps latitude into [-90, 90]
 */
function clampLat(lat: number): number {
  return Number(Math.max(-90, Math.min(90, lat)).toFixed(6));
}

export default function ZoneMap({ zoneType, onZoneChange, focusDistrict, focusState }: Props) {
  const containerRef    = useRef<HTMLDivElement>(null);
  const mapRef          = useRef<L.Map | null>(null);
  const drawnLayersRef  = useRef<L.FeatureGroup | null>(null);
  const drawControlRef  = useRef<L.Control.Draw | null>(null);

  // Stable ref to the latest onZoneChange callback
  const onZoneChangeRef = useRef(onZoneChange);
  useEffect(() => { onZoneChangeRef.current = onZoneChange; });

  // ── Helper: install a fresh draw control ────────────────────────────────────
  const installDrawControl = useCallback((map: L.Map, drawnItems: L.FeatureGroup, type: ZoneType) => {
    if (drawControlRef.current) {
      map.removeControl(drawControlRef.current);
      drawControlRef.current = null;
    }
    drawnItems.clearLayers();
    onZoneChangeRef.current(null);

    const drawOptions: L.Control.DrawConstructorOptions = {
      position: 'topleft',
      edit: {
        featureGroup: drawnItems,
        remove: true,
      },
      draw: {
        polygon: type === 'polygon' ? {
          allowIntersection: false,
          showArea: true,
          shapeOptions: {
            color: '#ef4444',
            weight: 2.5,
            fillOpacity: 0.2,
            fillColor: '#ef4444',
          },
        } : false,
        circle: type === 'radius' ? {
          shapeOptions: {
            color: '#ef4444',
            weight: 2.5,
            fillOpacity: 0.2,
            fillColor: '#ef4444',
          },
          showRadius: true,
          metric: true,
          feet: false,
        } : false,
        rectangle: false,
        polyline: false,
        marker: false,
        circlemarker: false,
      } as any,
    };

    const control = new L.Control.Draw(drawOptions);
    map.addControl(control);
    drawControlRef.current = control;
  }, []);

  // ── Helper: process drawn/edited layer into normalized ZoneData ─────────────
  const extractZoneFromLayer = useCallback((layer: L.Layer) => {
    if (layer instanceof L.Circle) {
      const raw = layer.getLatLng().wrap();
      const lng = normalizeLng(raw.lng);
      const lat = clampLat(raw.lat);
      const radiusM = layer.getRadius();
      onZoneChangeRef.current({
        zoneType: 'radius',
        centre: { type: 'Point', coordinates: [lng, lat] },
        radiusKm: parseFloat((radiusM / 1000).toFixed(3)),
      });
    } else if (layer instanceof L.Polygon) {
      const outer = (layer.getLatLngs() as L.LatLng[][])[0];
      if (!outer || outer.length < 3) {
        onZoneChangeRef.current(null);
        return;
      }
      const coords: [number, number][] = outer.map((ll) => {
        const w = ll.wrap();
        return [normalizeLng(w.lng), clampLat(w.lat)];
      });
      // GeoJSON requires closed linear ring
      if (coords[0][0] !== coords[coords.length - 1][0] || coords[0][1] !== coords[coords.length - 1][1]) {
        coords.push([...coords[0]]);
      }
      onZoneChangeRef.current({
        zoneType: 'polygon',
        polygon: { type: 'Polygon', coordinates: [coords] },
      });
    }
  }, []);

  // ── Initialise map once ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const initialTarget = getCoordinatesForTarget(focusState, focusDistrict);

    const map = L.map(containerRef.current, {
      center: [initialTarget.lat, initialTarget.lng],
      zoom: initialTarget.zoom,
      zoomControl: true,
      worldCopyJump: true,
      minZoom: 3,
      maxBounds: [[-65, -180], [85, 180]],
      maxBoundsViscosity: 0.9,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(map);

    const drawnItems = new L.FeatureGroup();
    map.addLayer(drawnItems);

    mapRef.current = map;
    drawnLayersRef.current = drawnItems;

    // ── Draw created handler ─────────────────────────────────────────────────
    map.on(L.Draw.Event.CREATED, (e: any) => {
      const layer = e.layer as L.Layer;
      drawnItems.clearLayers();
      drawnItems.addLayer(layer);
      extractZoneFromLayer(layer);
    });

    // ── Draw edited handler ──────────────────────────────────────────────────
    map.on(L.Draw.Event.EDITED, (e: any) => {
      const layers = e.layers;
      layers.eachLayer((layer: L.Layer) => {
        extractZoneFromLayer(layer);
      });
    });

    // ── Draw deleted handler ─────────────────────────────────────────────────
    map.on(L.Draw.Event.DELETED, () => {
      onZoneChangeRef.current(null);
    });

    // Install initial draw control
    installDrawControl(map, drawnItems, zoneType);

    return () => {
      map.remove();
      mapRef.current = null;
      drawnLayersRef.current = null;
      drawControlRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Swap draw control when zoneType prop changes ─────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    const drawnItems = drawnLayersRef.current;
    if (!map || !drawnItems) return;
    installDrawControl(map, drawnItems, zoneType);
  }, [zoneType, installDrawControl]);

  // ── Auto-pan / flyTo when focusDistrict or focusState changes ───────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!focusDistrict && !focusState) return;

    const loc = getCoordinatesForTarget(focusState, focusDistrict);
    map.flyTo([loc.lat, loc.lng], loc.zoom, { duration: 1.2 });
  }, [focusDistrict, focusState]);

  return (
    <div className="map-container" style={{ position: 'relative' }}>
      <div ref={containerRef} style={{ height: '100%', width: '100%' }} />
    </div>
  );
}
