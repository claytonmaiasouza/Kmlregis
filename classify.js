'use strict';

/*
 * Classificação aproximada de área da propriedade em:
 *   - Água               (corpos d'água do OpenStreetMap)
 *   - Reserva (APP)       (faixa de proteção hídrica ao redor da água)
 *   - Reserva (declividade) (declividade acima do limite do Código Florestal)
 *   - Agricultável        (o que sobra)
 *
 * Depende de funções/estado já definidos em app.js (mesmo escopo global de
 * script clássico): state, haversineMeters, fetchElevations, polygonAreaM2,
 * formatArea, ensureMap, mapPanel, showError.
 */

const MAX_GRID_NODES = 700;
const SLOPE_THRESHOLD_DEG = 45; // Lei 12.651/2012: declividade > 45° é sempre APP
const RIVER_BUFFER_M = 30;      // faixa mínima de APP para cursos d'água estreitos
const LAKE_BUFFER_M = 50;       // faixa mínima de APP para lagos/lagoas naturais
const WATER_QUERY_PADDING_M = Math.max(RIVER_BUFFER_M, LAKE_BUFFER_M) + 50;

const CATEGORY_STYLE = {
  agua: { color: '#2f6fed', label: 'Água' },
  reserva_app: { color: '#1f7a8c', label: 'Reserva (faixa de proteção hídrica)' },
  reserva_declividade: { color: '#2f9e52', label: 'Reserva (declividade alta)' },
  agricultavel: { color: '#c8a24d', label: 'Agricultável' },
};

const classifyProgress = document.getElementById('classifyProgress');
const classifyProgressBar = document.getElementById('classifyProgressBar');
const classifyProgressLabel = document.getElementById('classifyProgressLabel');
const classifyPanel = document.getElementById('classifyPanel');
const classifyLegend = document.getElementById('classifyLegend');
const classifyStatsGrid = document.getElementById('classifyStatsGrid');

classifyBtn.addEventListener('click', () => {
  classifyArea().catch((err) => {
    console.error(err);
    showError(err.message);
    classifyBtn.disabled = !state.selectedRoute || !state.selectedRoute.closed;
    classifyProgress.hidden = true;
  });
});

/* ---------------------------------------------------------------------- */
/* Fluxo principal                                                        */
/* ---------------------------------------------------------------------- */

async function classifyArea() {
  const route = state.selectedRoute;
  if (!route || !route.closed) return;

  classifyBtn.disabled = true;
  classifyProgress.hidden = false;
  setClassifyProgress(0, 'Gerando grade de pontos…');

  const polygon = route.points;
  const grid = buildGrid(polygon, MAX_GRID_NODES);

  setClassifyProgress(0.05, 'Buscando altitudes (SRTM)…');
  const elevations = await fetchElevations(grid.nodes, (frac) =>
    setClassifyProgress(0.05 + frac * 0.55, `Buscando altitudes… ${Math.round(frac * 100)}%`)
  );
  grid.nodes.forEach((n, i) => (n.ele = elevations[i]));

  setClassifyProgress(0.65, 'Buscando corpos d’água (OpenStreetMap)…');
  let waterFeatures = [];
  try {
    waterFeatures = await fetchWaterFeatures(gridBBoxWithPadding(grid, WATER_QUERY_PADDING_M));
  } catch (err) {
    console.warn('Overpass indisponível, seguindo apenas com declividade:', err);
  }

  setClassifyProgress(0.9, 'Classificando pontos…');
  const classified = classifyNodes(grid, polygon, waterFeatures);

  renderClassification(classified, grid, polygon);

  classifyPanel.hidden = false;
  classifyPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });

  classifyBtn.disabled = false;
  classifyProgress.hidden = true;
}

function setClassifyProgress(frac, label) {
  classifyProgressBar.style.width = `${Math.round(frac * 100)}%`;
  classifyProgressLabel.textContent = label;
}

/* ---------------------------------------------------------------------- */
/* Grade de amostragem                                                    */
/* ---------------------------------------------------------------------- */

function buildGrid(polygon, maxNodes) {
  const lats = polygon.map((p) => p.lat);
  const lons = polygon.map((p) => p.lon);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);

  const midLat = (minLat + maxLat) / 2;
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * Math.cos((midLat * Math.PI) / 180);

  const bboxWidthM = (maxLon - minLon) * mPerDegLon;
  const bboxHeightM = (maxLat - minLat) * mPerDegLat;

  // Nunca mais fino que a resolução do SRTM usado (~30m) — não ganharíamos precisão real.
  let spacing = Math.max(30, Math.sqrt((bboxWidthM * bboxHeightM) / maxNodes));
  let cols = Math.max(2, Math.round(bboxWidthM / spacing) + 1);
  let rows = Math.max(2, Math.round(bboxHeightM / spacing) + 1);

  while (rows * cols > maxNodes * 1.3) {
    spacing *= 1.15;
    cols = Math.max(2, Math.round(bboxWidthM / spacing) + 1);
    rows = Math.max(2, Math.round(bboxHeightM / spacing) + 1);
  }

  const dLat = (maxLat - minLat) / (rows - 1 || 1);
  const dLon = (maxLon - minLon) / (cols - 1 || 1);

  const nodes = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      nodes.push({ row: r, col: c, lat: minLat + r * dLat, lon: minLon + c * dLon });
    }
  }

  return {
    nodes,
    rows,
    cols,
    spacingLatM: dLat * mPerDegLat,
    spacingLonM: dLon * mPerDegLon,
    minLat,
    maxLat,
    minLon,
    maxLon,
  };
}

function nodeAt(grid, r, c) {
  return grid.nodes[r * grid.cols + c];
}

function computeSlopeDegrees(grid, r, c) {
  const node = nodeAt(grid, r, c);
  let dzdx = 0;
  let dzdy = 0;

  if (c > 0 && c < grid.cols - 1) {
    dzdx = (nodeAt(grid, r, c + 1).ele - nodeAt(grid, r, c - 1).ele) / (2 * grid.spacingLonM);
  } else if (c < grid.cols - 1) {
    dzdx = (nodeAt(grid, r, c + 1).ele - node.ele) / grid.spacingLonM;
  } else if (c > 0) {
    dzdx = (node.ele - nodeAt(grid, r, c - 1).ele) / grid.spacingLonM;
  }

  if (r > 0 && r < grid.rows - 1) {
    dzdy = (nodeAt(grid, r + 1, c).ele - nodeAt(grid, r - 1, c).ele) / (2 * grid.spacingLatM);
  } else if (r < grid.rows - 1) {
    dzdy = (nodeAt(grid, r + 1, c).ele - node.ele) / grid.spacingLatM;
  } else if (r > 0) {
    dzdy = (node.ele - nodeAt(grid, r - 1, c).ele) / grid.spacingLatM;
  }

  const gradMag = Math.hypot(dzdx, dzdy);
  return (Math.atan(gradMag) * 180) / Math.PI;
}

function gridBBoxWithPadding(grid, paddingM) {
  const midLat = (grid.minLat + grid.maxLat) / 2;
  const dLat = paddingM / 111320;
  const dLon = paddingM / (111320 * Math.cos((midLat * Math.PI) / 180));
  return {
    south: grid.minLat - dLat,
    north: grid.maxLat + dLat,
    west: grid.minLon - dLon,
    east: grid.maxLon + dLon,
  };
}

/* ---------------------------------------------------------------------- */
/* Geometria auxiliar                                                     */
/* ---------------------------------------------------------------------- */

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lon;
    const yi = polygon[i].lat;
    const xj = polygon[j].lon;
    const yj = polygon[j].lat;
    const intersect =
      yi > point.lat !== yj > point.lat &&
      point.lon < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// Distância aproximada (metros) de um ponto a um segmento, projetando ambos
// para um plano local centrado no próprio ponto — preciso o bastante para
// as distâncias curtas (dezenas/centenas de metros) usadas nas faixas de APP.
function pointToSegmentMeters(p, a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const lat0 = toRad(p.lat);
  const proj = (pt) => ({
    x: toRad(pt.lon - p.lon) * R * Math.cos(lat0),
    y: toRad(pt.lat - p.lat) * R,
  });

  const A = proj(a);
  const B = proj(b);
  const abx = B.x - A.x;
  const aby = B.y - A.y;
  const apx = -A.x;
  const apy = -A.y;
  const abLenSq = abx * abx + aby * aby;
  let t = abLenSq > 0 ? (apx * abx + apy * aby) / abLenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const closestX = A.x + abx * t;
  const closestY = A.y + aby * t;
  return Math.hypot(closestX, closestY);
}

/* ---------------------------------------------------------------------- */
/* Hidrografia (OpenStreetMap / Overpass)                                 */
/* ---------------------------------------------------------------------- */

async function fetchWaterFeatures(bbox) {
  const bboxStr = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  const query = `[out:json][timeout:25];(
    way["natural"="water"](${bboxStr});
    way["waterway"~"river|stream|canal|drain|ditch"](${bboxStr});
    relation["natural"="water"](${bboxStr});
  );out geom;`;

  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(query),
  });
  if (!res.ok) throw new Error('Falha ao consultar hidrografia no OpenStreetMap.');

  const data = await res.json();
  return (data.elements || []).map(parseOverpassElement).filter(Boolean);
}

function parseOverpassElement(el) {
  if (el.type === 'way' && el.geometry && el.geometry.length > 1) {
    const points = el.geometry.map((g) => ({ lat: g.lat, lon: g.lon }));
    const isWaterBody = !!(el.tags && el.tags.natural === 'water');
    const isClosed =
      points.length > 2 &&
      points[0].lat === points[points.length - 1].lat &&
      points[0].lon === points[points.length - 1].lon;

    return {
      rings: isWaterBody && isClosed ? [points] : [],
      lines: isWaterBody && isClosed ? [] : [points],
      buffer: isWaterBody ? LAKE_BUFFER_M : RIVER_BUFFER_M,
    };
  }

  if (el.type === 'relation' && el.members) {
    // Simplificação: trata todos os membros com geometria como anéis externos
    // de um corpo d'água (ignora furos/ilhas internas — conservador para APP).
    const rings = el.members.filter((m) => m.geometry && m.geometry.length > 1).map((m) => m.geometry.map((g) => ({ lat: g.lat, lon: g.lon })));
    if (!rings.length) return null;
    return { rings, lines: [], buffer: LAKE_BUFFER_M };
  }

  return null;
}

function isPointInsideFeature(point, feature) {
  return feature.rings.some((ring) => pointInPolygon(point, ring));
}

function minDistanceToFeature(point, feature) {
  let min = Infinity;
  const polylines = [...feature.rings.map((ring) => [...ring, ring[0]]), ...feature.lines];
  for (const line of polylines) {
    for (let i = 0; i < line.length - 1; i++) {
      const d = pointToSegmentMeters(point, line[i], line[i + 1]);
      if (d < min) min = d;
    }
  }
  return min;
}

/* ---------------------------------------------------------------------- */
/* Classificação                                                          */
/* ---------------------------------------------------------------------- */

function classifyNodes(grid, polygon, waterFeatures) {
  const results = [];

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const node = nodeAt(grid, r, c);
      if (!pointInPolygon(node, polygon)) continue;

      let category = 'agricultavel';
      let reason = '';

      const insideWater = waterFeatures.some((f) => isPointInsideFeature(node, f));
      if (insideWater) {
        category = 'agua';
        reason = 'Dentro de corpo d’água (OSM)';
      } else {
        const hit = waterFeatures.find((f) => minDistanceToFeature(node, f) <= f.buffer);
        if (hit) {
          category = 'reserva_app';
          reason = `Dentro da faixa de proteção hídrica (${hit.buffer} m)`;
        } else {
          const slopeDeg = computeSlopeDegrees(grid, r, c);
          if (slopeDeg >= SLOPE_THRESHOLD_DEG) {
            category = 'reserva_declividade';
            reason = `Declividade ${slopeDeg.toFixed(0)}°`;
          }
        }
      }

      results.push({ lat: node.lat, lon: node.lon, category, reason });
    }
  }

  return results;
}

/* ---------------------------------------------------------------------- */
/* Renderização                                                           */
/* ---------------------------------------------------------------------- */

function renderClassification(nodes, grid, polygon) {
  const map = ensureMap();

  if (state.classifyLayer) map.removeLayer(state.classifyLayer);
  const layer = L.layerGroup();

  const halfLat = grid.rows > 1 ? (grid.maxLat - grid.minLat) / (grid.rows - 1) / 2 : 0.0002;
  const halfLon = grid.cols > 1 ? (grid.maxLon - grid.minLon) / (grid.cols - 1) / 2 : 0.0002;

  for (const n of nodes) {
    const style = CATEGORY_STYLE[n.category];
    const bounds = [
      [n.lat - halfLat, n.lon - halfLon],
      [n.lat + halfLat, n.lon + halfLon],
    ];
    L.rectangle(bounds, { color: style.color, weight: 0, fillColor: style.color, fillOpacity: 0.55 })
      .bindTooltip(`${style.label}${n.reason ? ' — ' + n.reason : ''}`)
      .addTo(layer);
  }

  const outline = L.polygon(
    polygon.map((p) => [p.lat, p.lon]),
    { color: '#e8ecf6', weight: 2, fillOpacity: 0 }
  );
  outline.addTo(layer);

  layer.addTo(map);
  state.classifyLayer = layer;
  map.fitBounds(outline.getBounds(), { padding: [24, 24] });

  renderClassifyStats(nodes, polygon);
  renderClassifyLegend();
}

function renderClassifyStats(nodes, polygon) {
  const totalAreaM2 = polygonAreaM2(polygon);
  const total = nodes.length || 1;
  const counts = {};
  Object.keys(CATEGORY_STYLE).forEach((key) => (counts[key] = 0));
  nodes.forEach((n) => counts[n.category]++);

  const items = [{ label: 'Área total da propriedade', value: formatArea(totalAreaM2) }];
  Object.entries(CATEGORY_STYLE).forEach(([key, style]) => {
    const areaM2 = (counts[key] / total) * totalAreaM2;
    const pct = (counts[key] / total) * 100;
    items.push({ label: style.label, value: `${formatArea(areaM2)} (${pct.toFixed(0)}%)` });
  });

  classifyStatsGrid.innerHTML = items
    .map(
      (it) => `
      <div class="stat">
        <div class="value">${it.value}</div>
        <div class="label">${it.label}</div>
      </div>`
    )
    .join('');
}

function renderClassifyLegend() {
  classifyLegend.innerHTML = Object.values(CATEGORY_STYLE)
    .map(
      (style) => `
      <span class="legend-item">
        <span class="legend-swatch" style="background:${style.color}"></span>
        ${style.label}
      </span>`
    )
    .join('');
}
