'use strict';

/* ---------------------------------------------------------------------- */
/* Estado global                                                          */
/* ---------------------------------------------------------------------- */

const state = {
  routes: [],        // [{ name, points: [{lat, lon}], closed }]
  selectedRoute: null,
  profile: null,      // { points: [{lat, lon, dist, ele}], stats }
  map: null,
  mapLine: null,
  mapMarker: null,
  chart: null,
  classifyLayer: null,   // grupo de retângulos da classificação de área (ver classify.js)
  contourLayer: null,    // curvas de nível (ver classify.js)
  kmzZip: null,          // instância JSZip do KMZ carregado, se houver (ver vegetation.js)
  groundOverlays: [],    // [{ name, href, box:{north,south,east,west,rotation}, supported }]
  vegetationLayer: null, // overlay de imagem com a análise de cor (ver vegetation.js)
};

const MAX_PROFILE_POINTS = 250;
const ELEVATION_BATCH_SIZE = 100;
const ELEVATION_REQUEST_DELAY_MS = 1100;

/* ---------------------------------------------------------------------- */
/* Elementos DOM                                                          */
/* ---------------------------------------------------------------------- */

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const fileError = document.getElementById('fileError');
const routePanel = document.getElementById('routePanel');
const routeSelect = document.getElementById('routeSelect');
const routeSummary = document.getElementById('routeSummary');
const generateBtn = document.getElementById('generateBtn');
const classifyBtn = document.getElementById('classifyBtn');
const progress = document.getElementById('progress');
const progressBar = document.getElementById('progressBar');
const progressLabel = document.getElementById('progressLabel');
const mapPanel = document.getElementById('mapPanel');
const resultsPanel = document.getElementById('resultsPanel');
const statsGrid = document.getElementById('statsGrid');
const exportCsvBtn = document.getElementById('exportCsvBtn');
const exportPngBtn = document.getElementById('exportPngBtn');

/* ---------------------------------------------------------------------- */
/* Upload (click / drag&drop)                                             */
/* ---------------------------------------------------------------------- */

dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) handleFile(e.target.files[0]);
});

['dragenter', 'dragover'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
  });
});
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});

async function handleFile(file) {
  hideError();
  resultsPanel.hidden = true;
  routePanel.hidden = true;
  mapPanel.hidden = true;
  if (typeof classifyPanel !== 'undefined') classifyPanel.hidden = true;
  if (typeof vegetationPanel !== 'undefined') vegetationPanel.hidden = true;
  state.kmzZip = null;
  state.groundOverlays = [];

  try {
    const isKmz = /\.kmz$/i.test(file.name) || file.type === 'application/vnd.google-earth.kmz';
    let kmlText;
    if (isKmz) {
      const zip = await JSZip.loadAsync(file);
      state.kmzZip = zip;
      kmlText = await extractKmlFromKmz(zip);
    } else {
      kmlText = await file.text();
    }

    const routes = parseKml(kmlText);
    state.groundOverlays = parseGroundOverlaysFromText(kmlText);

    if (routes.length === 0) {
      showError('Nenhuma rota (LineString, Track ou Polígono) foi encontrada neste arquivo KML.');
      return;
    }

    state.routes = routes;
    populateRouteSelect(routes);
    routePanel.hidden = false;

    if (typeof vegetationPanel !== 'undefined') {
      vegetationPanel.hidden = false;
      if (typeof onKmlLoaded === 'function') onKmlLoaded(state.groundOverlays);
    }
  } catch (err) {
    console.error(err);
    showError('Não foi possível ler o arquivo: ' + err.message);
  }
}

function showError(msg) {
  fileError.textContent = msg;
  fileError.hidden = false;
}
function hideError() {
  fileError.hidden = true;
  fileError.textContent = '';
}

async function extractKmlFromKmz(zip) {
  const kmlEntry = Object.values(zip.files).find((f) => /\.kml$/i.test(f.name));
  if (!kmlEntry) throw new Error('O arquivo KMZ não contém nenhum .kml interno.');
  return kmlEntry.async('text');
}

// Lê <GroundOverlay> (imagem sobreposta à área, ex: foto de drone importada no Google Earth
// Pro). Usado por vegetation.js para analisar cor/vegetação a partir de uma imagem real.
function parseGroundOverlaysFromText(kmlText) {
  const xml = new DOMParser().parseFromString(kmlText, 'text/xml');
  const overlays = [];

  for (const go of Array.from(xml.getElementsByTagName('GroundOverlay'))) {
    const nameEl = go.getElementsByTagName('name')[0];
    const hrefEl = go.getElementsByTagName('href')[0];
    const boxEl = go.getElementsByTagName('LatLonBox')[0];
    const quadEl = go.getElementsByTagName('gx:LatLonQuad')[0];
    if (!hrefEl) continue;

    const name = nameEl ? nameEl.textContent.trim() : 'Imagem do KML';
    const href = hrefEl.textContent.trim();

    if (boxEl) {
      const num = (tag) => {
        const el = boxEl.getElementsByTagName(tag)[0];
        return el ? Number(el.textContent) : 0;
      };
      overlays.push({
        name,
        href,
        box: { north: num('north'), south: num('south'), east: num('east'), west: num('west'), rotation: num('rotation') },
        supported: true,
      });
    } else if (quadEl) {
      // gx:LatLonQuad descreve um quadrilátero livre (4 cantos arbitrários);
      // não suportado nesta versão, que só lida com LatLonBox retangular.
      overlays.push({ name, href, box: null, supported: false });
    }
  }

  return overlays;
}

/* ---------------------------------------------------------------------- */
/* Parsing do KML                                                         */
/* ---------------------------------------------------------------------- */

function parseKml(kmlText) {
  const xml = new DOMParser().parseFromString(kmlText, 'text/xml');
  const parserError = xml.querySelector('parsererror');
  if (parserError) throw new Error('XML inválido.');

  const routes = [];
  const placemarks = Array.from(xml.getElementsByTagName('Placemark'));

  for (const placemark of placemarks) {
    const nameEl = placemark.getElementsByTagName('name')[0];
    const baseName = nameEl ? nameEl.textContent.trim() : `Trajeto ${routes.length + 1}`;

    const segments = [];

    // LineString (dentro do Placemark ou de um MultiGeometry)
    for (const ls of Array.from(placemark.getElementsByTagName('LineString'))) {
      const coordsEl = ls.getElementsByTagName('coordinates')[0];
      if (coordsEl) segments.push(parseCoordinatesText(coordsEl.textContent));
    }

    // gx:Track (rotas com timestamp, ex: gravações de GPS)
    for (const track of Array.from(placemark.getElementsByTagName('gx:Track'))) {
      const coords = [];
      for (const coordEl of Array.from(track.getElementsByTagName('gx:coord'))) {
        const parts = coordEl.textContent.trim().split(/\s+/).map(Number);
        if (parts.length >= 2 && parts.every((n) => !Number.isNaN(n))) {
          coords.push({ lon: parts[0], lat: parts[1], alt: parts[2] || 0 });
        }
      }
      if (coords.length) segments.push(coords);
    }

    // Polygon -> anel externo, tratado como trajeto fechado
    let closed = false;
    for (const poly of Array.from(placemark.getElementsByTagName('Polygon'))) {
      const ring = poly.getElementsByTagName('outerBoundaryIs')[0];
      const coordsEl = ring ? ring.getElementsByTagName('coordinates')[0] : null;
      if (coordsEl) {
        segments.push(parseCoordinatesText(coordsEl.textContent));
        closed = true;
      }
    }

    if (segments.length === 0) continue;

    // Concatena todos os segmentos do mesmo Placemark em um único trajeto contínuo
    const points = segments.flat().map((p) => ({ lat: p.lat, lon: p.lon }));
    if (points.length < 2) continue;

    routes.push({ name: baseName, points, closed });
  }

  return routes;
}

function parseCoordinatesText(text) {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tuple) => {
      const [lon, lat, alt] = tuple.split(',').map(Number);
      return { lon, lat, alt: alt || 0 };
    })
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

/* ---------------------------------------------------------------------- */
/* Seleção de rota                                                        */
/* ---------------------------------------------------------------------- */

function populateRouteSelect(routes) {
  routeSelect.innerHTML = '';
  routes.forEach((route, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = `${route.name} (${route.points.length} pontos${route.closed ? ', fechado' : ''})`;
    routeSelect.appendChild(opt);
  });
  routeSelect.onchange = () => {
    updateRouteSummary(Number(routeSelect.value));
    if (typeof classifyPanel !== 'undefined') classifyPanel.hidden = true;
  };
  updateRouteSummary(0);
}

function updateRouteSummary(index) {
  const route = state.routes[index];
  state.selectedRoute = route;
  const distMeters = totalDistance(route.points);

  let summaryHtml = `
    <span>Pontos: <b>${route.points.length}</b></span>
    <span>Distância aproximada: <b>${formatDistance(distMeters)}</b></span>
  `;

  classifyBtn.disabled = !route.closed;
  if (route.closed) {
    const areaM2 = polygonAreaM2(route.points);
    summaryHtml += `<span>Área aproximada: <b>${formatArea(areaM2)}</b></span>`;
  }

  routeSummary.innerHTML = summaryHtml;
}

/* ---------------------------------------------------------------------- */
/* Geometria: distância (Haversine) e reamostragem                        */
/* ---------------------------------------------------------------------- */

function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function totalDistance(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += haversineMeters(points[i - 1], points[i]);
  return d;
}

// Área de um polígono lat/lon via fórmula do shoelace, projetando para um
// plano local (equiretangular) centrado no próprio polígono. Erro desprezível
// para a escala de uma propriedade rural.
function polygonAreaM2(points) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const lat0 = toRad(points[0].lat);
  const xy = points.map((p) => ({
    x: toRad(p.lon) * R * Math.cos(lat0),
    y: toRad(p.lat) * R,
  }));

  let area = 0;
  for (let i = 0; i < xy.length; i++) {
    const a = xy[i];
    const b = xy[(i + 1) % xy.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

function cumulativeDistances(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + haversineMeters(points[i - 1], points[i]));
  }
  return cum;
}

// Reamostra o trajeto em N pontos igualmente espaçados por distância,
// interpolando linearmente lat/lon ao longo dos segmentos originais.
function resamplePath(points, targetCount) {
  const cum = cumulativeDistances(points);
  const total = cum[cum.length - 1];
  if (total === 0) return points.map((p) => ({ ...p, dist: 0 }));

  const step = total / (targetCount - 1);
  const result = [];
  let segIndex = 0;

  for (let i = 0; i < targetCount; i++) {
    const targetDist = i === targetCount - 1 ? total : i * step;
    while (segIndex < cum.length - 2 && cum[segIndex + 1] < targetDist) segIndex++;

    const segStart = cum[segIndex];
    const segEnd = cum[segIndex + 1];
    const ratio = segEnd > segStart ? (targetDist - segStart) / (segEnd - segStart) : 0;

    const a = points[segIndex];
    const b = points[segIndex + 1] || a;
    result.push({
      lat: a.lat + (b.lat - a.lat) * ratio,
      lon: a.lon + (b.lon - a.lon) * ratio,
      dist: targetDist,
    });
  }
  return result;
}

/* ---------------------------------------------------------------------- */
/* Elevação (OpenTopoData com fallback para Open-Elevation)               */
/* ---------------------------------------------------------------------- */

async function fetchElevations(points, onProgress) {
  const chunks = [];
  for (let i = 0; i < points.length; i += ELEVATION_BATCH_SIZE) {
    chunks.push(points.slice(i, i + ELEVATION_BATCH_SIZE));
  }

  const elevations = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const chunkElevations = await fetchElevationChunk(chunk);
    elevations.push(...chunkElevations);
    onProgress((i + 1) / chunks.length);
    if (i < chunks.length - 1) await sleep(ELEVATION_REQUEST_DELAY_MS);
  }
  return elevations;
}

async function fetchElevationChunk(points) {
  const locations = points.map((p) => `${p.lat},${p.lon}`).join('|');

  // 1ª tentativa: OpenTopoData (SRTM 30m, bom para a maior parte do globo entre 60N-56S)
  try {
    const res = await fetch(`https://api.opentopodata.org/v1/srtm30m?locations=${locations}`);
    if (res.ok) {
      const data = await res.json();
      if (data.results && data.results.length === points.length) {
        return data.results.map((r) => r.elevation ?? 0);
      }
    }
  } catch (_) { /* segue para o fallback */ }

  // 2ª tentativa: OpenTopoData (SRTM 90m, cobertura global maior)
  try {
    const res = await fetch(`https://api.opentopodata.org/v1/srtm90m?locations=${locations}`);
    if (res.ok) {
      const data = await res.json();
      if (data.results && data.results.length === points.length) {
        return data.results.map((r) => r.elevation ?? 0);
      }
    }
  } catch (_) { /* segue para o fallback */ }

  // 3ª tentativa: Open-Elevation
  const res = await fetch('https://api.open-elevation.com/api/v1/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locations: points.map((p) => ({ latitude: p.lat, longitude: p.lon })) }),
  });
  if (!res.ok) throw new Error('Falha ao consultar serviços de altitude (OpenTopoData e Open-Elevation).');
  const data = await res.json();
  return data.results.map((r) => r.elevation ?? 0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------------------------------------------------------------- */
/* Geração do plano altimétrico                                           */
/* ---------------------------------------------------------------------- */

generateBtn.addEventListener('click', async () => {
  if (!state.selectedRoute) return;
  const route = state.selectedRoute;

  generateBtn.disabled = true;
  progress.hidden = false;
  setProgress(0, 'Preparando pontos…');

  try {
    const targetCount = Math.min(MAX_PROFILE_POINTS, Math.max(20, route.points.length));
    const sampled =
      route.points.length > MAX_PROFILE_POINTS
        ? resamplePath(route.points, targetCount)
        : (() => {
            const cum = cumulativeDistances(route.points);
            return route.points.map((p, i) => ({ ...p, dist: cum[i] }));
          })();

    setProgress(0, 'Buscando altitudes…');
    const elevations = await fetchElevations(sampled, (frac) =>
      setProgress(frac, `Buscando altitudes… ${Math.round(frac * 100)}%`)
    );

    const profilePoints = sampled.map((p, i) => ({ ...p, ele: elevations[i] }));
    const stats = computeStats(profilePoints);

    state.profile = { points: profilePoints, stats, rawRoute: route.points };
    renderResults(state.profile);

    mapPanel.hidden = false;
    resultsPanel.hidden = false;
    mapPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    showError(err.message);
  } finally {
    generateBtn.disabled = false;
    progress.hidden = true;
  }
});

function setProgress(frac, label) {
  progressBar.style.width = `${Math.round(frac * 100)}%`;
  progressLabel.textContent = label;
}

function computeStats(points) {
  let gain = 0;
  let loss = 0;
  let min = Infinity;
  let max = -Infinity;

  for (let i = 0; i < points.length; i++) {
    const ele = points[i].ele;
    min = Math.min(min, ele);
    max = Math.max(max, ele);
    if (i > 0) {
      const delta = ele - points[i - 1].ele;
      if (delta > 0) gain += delta;
      else loss += -delta;
    }
  }

  const totalDist = points[points.length - 1].dist;
  const avgSlope = totalDist > 0 ? ((points[points.length - 1].ele - points[0].ele) / totalDist) * 100 : 0;

  return {
    distance: totalDist,
    gain,
    loss,
    min,
    max,
    avgSlope,
  };
}

/* ---------------------------------------------------------------------- */
/* Renderização: estatísticas, gráfico e mapa                             */
/* ---------------------------------------------------------------------- */

function renderResults(profile) {
  renderStats(profile.stats);
  renderChart(profile.points);
  renderMap(profile.rawRoute, profile.points);
}

function renderStats(stats) {
  const items = [
    { label: 'Distância', value: formatDistance(stats.distance) },
    { label: 'Ganho de elevação', value: `+${Math.round(stats.gain)} m`, cls: 'up' },
    { label: 'Perda de elevação', value: `-${Math.round(stats.loss)} m`, cls: 'down' },
    { label: 'Altitude mínima', value: `${Math.round(stats.min)} m` },
    { label: 'Altitude máxima', value: `${Math.round(stats.max)} m` },
    { label: 'Inclinação média', value: `${stats.avgSlope.toFixed(1)}%` },
  ];

  statsGrid.innerHTML = items
    .map(
      (it) => `
      <div class="stat ${it.cls || ''}">
        <div class="value">${it.value}</div>
        <div class="label">${it.label}</div>
      </div>`
    )
    .join('');
}

function renderChart(points) {
  const ctx = document.getElementById('elevationChart');
  const labels = points.map((p) => (p.dist / 1000).toFixed(2));
  const data = points.map((p) => Math.round(p.ele));

  if (state.chart) state.chart.destroy();
  state.chart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Elevação (m)',
          data,
          borderColor: '#4f8cff',
          backgroundColor: 'rgba(79,140,255,0.18)',
          fill: true,
          pointRadius: 0,
          borderWidth: 2,
          tension: 0.15,
        },
      ],
    },
    options: {
      responsive: true,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => `Distância: ${items[0].label} km`,
            label: (item) => `Altitude: ${item.formattedValue} m`,
          },
        },
      },
      scales: {
        x: { title: { display: true, text: 'Distância (km)' } },
        y: { title: { display: true, text: 'Altitude (m)' } },
      },
      onHover: (_evt, elements) => {
        if (elements && elements.length) {
          updateMapMarker(points[elements[0].index]);
        }
      },
    },
  });
}

// Cria (uma única vez) e devolve a instância compartilhada do mapa Leaflet.
// Usada tanto pelo perfil altimétrico quanto pela classificação de área.
function ensureMap() {
  mapPanel.hidden = false;
  if (!state.map) {
    state.map = L.map('map');
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(state.map);
  }
  setTimeout(() => state.map.invalidateSize(), 50);
  return state.map;
}

function renderMap(rawPoints, profilePoints) {
  const latlngs = rawPoints.map((p) => [p.lat, p.lon]);
  ensureMap();

  if (state.mapLine) state.map.removeLayer(state.mapLine);
  state.mapLine = L.polyline(latlngs, { color: '#4f8cff', weight: 4 }).addTo(state.map);
  state.map.fitBounds(state.mapLine.getBounds(), { padding: [24, 24] });

  if (state.mapMarker) state.map.removeLayer(state.mapMarker);
  state.mapMarker = L.circleMarker(latlngs[0], {
    radius: 7,
    color: '#e5584f',
    fillColor: '#e5584f',
    fillOpacity: 1,
  }).addTo(state.map);
}

function updateMapMarker(point) {
  if (state.mapMarker) state.mapMarker.setLatLng([point.lat, point.lon]);
}

/* ---------------------------------------------------------------------- */
/* Exportação                                                             */
/* ---------------------------------------------------------------------- */

exportCsvBtn.addEventListener('click', () => {
  if (!state.profile) return;
  const rows = [['distancia_m', 'latitude', 'longitude', 'altitude_m']];
  state.profile.points.forEach((p) => rows.push([p.dist.toFixed(1), p.lat, p.lon, p.ele.toFixed(1)]));

  const csv = rows.map((r) => r.join(',')).join('\n');
  downloadBlob(csv, 'plano-altimetrico.csv', 'text/csv');
});

exportPngBtn.addEventListener('click', () => {
  if (!state.chart) return;
  const link = document.createElement('a');
  link.href = state.chart.toBase64Image();
  link.download = 'perfil-altimetrico.png';
  link.click();
});

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/* ---------------------------------------------------------------------- */
/* Formatação                                                             */
/* ---------------------------------------------------------------------- */

function formatDistance(meters) {
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
}

function formatArea(m2) {
  const ha = m2 / 10000;
  return ha >= 1 ? `${ha.toFixed(2)} ha` : `${Math.round(m2)} m²`;
}
