'use strict';

/*
 * Análise de vegetação/coloração a partir de uma imagem real (foto aérea/drone):
 *   - Detecta automaticamente um <GroundOverlay> já embutido no KML/KMZ (ex: foto
 *     colada sobre a área no Google Earth Pro), ou aceita upload manual + limites.
 *   - Calcula um índice de verde (Excess Green, a partir de RGB comum) por pixel
 *     e classifica em vegetação densa / rala / solo exposto-outra coloração.
 *   - Desenha o resultado como uma imagem sobreposta no mapa (mesma instância
 *     Leaflet compartilhada com o plano altimétrico e a classificação de área).
 *
 * Depende de funções já definidas em app.js e classify.js (mesmo escopo global
 * de scripts clássicos): state, ensureMap, showError, hideError, pointInPolygon.
 */

const MAX_ANALYSIS_DIM = 500;

const VEG_STYLE = {
  vegetacao_densa: { color: [26, 122, 60], label: 'Vegetação densa' },
  vegetacao_rala: { color: [150, 189, 88], label: 'Vegetação rala / pastagem' },
  solo_outro: { color: [161, 124, 80], label: 'Solo exposto / outra coloração' },
};

const overlaySelectRow = document.getElementById('overlaySelectRow');
const overlaySelect = document.getElementById('overlaySelect');
const vegImageInput = document.getElementById('vegImageInput');
const boundsGrid = document.getElementById('boundsGrid');
const boundNorth = document.getElementById('boundNorth');
const boundSouth = document.getElementById('boundSouth');
const boundEast = document.getElementById('boundEast');
const boundWest = document.getElementById('boundWest');
const analyzeVegBtn = document.getElementById('analyzeVegBtn');
const vegProgress = document.getElementById('vegProgress');
const vegProgressBar = document.getElementById('vegProgressBar');
const vegProgressLabel = document.getElementById('vegProgressLabel');
const vegLegend = document.getElementById('vegLegend');
const vegStatsGrid = document.getElementById('vegStatsGrid');

let pendingImage = null; // { img: HTMLImageElement, box: {north,south,east,west,rotation}|null, isManual }

/* ---------------------------------------------------------------------- */
/* Chamado por app.js quando um novo KML/KMZ termina de carregar          */
/* ---------------------------------------------------------------------- */

function onKmlLoaded(overlays) {
  pendingImage = null;
  overlaySelect.innerHTML = '';
  overlaySelectRow.hidden = true;
  boundsGrid.hidden = true;
  vegImageInput.value = '';
  analyzeVegBtn.disabled = true;
  vegLegend.innerHTML = '';
  vegStatsGrid.innerHTML = '';

  if (!overlays.length) return;

  overlaySelectRow.hidden = false;
  overlays.forEach((ov, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = ov.supported ? ov.name : `${ov.name} (formato de overlay não suportado)`;
    opt.disabled = !ov.supported;
    overlaySelect.appendChild(opt);
  });

  const firstSupported = overlays.findIndex((o) => o.supported);
  if (firstSupported >= 0) {
    overlaySelect.value = String(firstSupported);
    selectOverlay(firstSupported);
  }
}

overlaySelect.addEventListener('change', () => selectOverlay(Number(overlaySelect.value)));

async function selectOverlay(index) {
  const overlay = state.groundOverlays[index];
  if (!overlay || !overlay.supported) return;

  try {
    hideError();
    const img = await loadOverlayImage(overlay);
    pendingImage = { img, box: overlay.box, isManual: false };
    boundsGrid.hidden = true;
    analyzeVegBtn.disabled = false;
  } catch (err) {
    console.error(err);
    showError('Não foi possível carregar a imagem do KML: ' + err.message);
    pendingImage = null;
    analyzeVegBtn.disabled = true;
  }
}

async function loadOverlayImage(overlay) {
  let url;
  if (state.kmzZip) {
    url = await resolveKmzImage(state.kmzZip, overlay.href);
  } else if (/^https?:\/\//i.test(overlay.href)) {
    url = overlay.href;
  } else {
    throw new Error(
      'a imagem é referenciada por um caminho relativo, mas o arquivo carregado não é um .kmz (não há como localizar o arquivo de imagem).'
    );
  }
  return loadImageElement(url);
}

async function resolveKmzImage(zip, href) {
  let entry = zip.file(href);
  if (!entry) {
    const base = href.split('/').pop();
    entry = Object.values(zip.files).find((f) => f.name.endsWith(base)) || null;
  }
  if (!entry) throw new Error(`imagem "${href}" não encontrada dentro do KMZ.`);
  const blob = await entry.async('blob');
  return URL.createObjectURL(blob);
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('falha ao carregar a imagem.'));
    img.src = url;
  });
}

/* ---------------------------------------------------------------------- */
/* Upload manual + limites geográficos                                    */
/* ---------------------------------------------------------------------- */

vegImageInput.addEventListener('change', () => {
  const file = vegImageInput.files[0];
  if (!file) return;

  hideError();
  loadImageElement(URL.createObjectURL(file))
    .then((img) => {
      pendingImage = { img, box: null, isManual: true };
      boundsGrid.hidden = false;
      overlaySelectRow.hidden = true;
      validateManualBounds();
    })
    .catch((err) => showError('Não foi possível carregar a imagem enviada: ' + err.message));
});

[boundNorth, boundSouth, boundEast, boundWest].forEach((input) => {
  input.addEventListener('input', validateManualBounds);
});

function validateManualBounds() {
  if (!pendingImage || !pendingImage.isManual) return;

  const north = Number(boundNorth.value);
  const south = Number(boundSouth.value);
  const east = Number(boundEast.value);
  const west = Number(boundWest.value);
  const valid = [north, south, east, west].every(Number.isFinite) && north > south && east > west;

  pendingImage.box = valid ? { north, south, east, west, rotation: 0 } : null;
  analyzeVegBtn.disabled = !valid;
}

/* ---------------------------------------------------------------------- */
/* Análise                                                                */
/* ---------------------------------------------------------------------- */

analyzeVegBtn.addEventListener('click', () => {
  runVegetationAnalysis().catch((err) => {
    console.error(err);
    showError(err.message);
    vegProgress.hidden = true;
    analyzeVegBtn.disabled = false;
  });
});

async function runVegetationAnalysis() {
  if (!pendingImage || !pendingImage.box) return;

  const route = state.selectedRoute;
  if (!route || !route.closed) {
    showError('Selecione um trajeto fechado (Polígono, o contorno da propriedade) antes de analisar a imagem.');
    return;
  }

  hideError();
  analyzeVegBtn.disabled = true;
  vegProgress.hidden = false;
  setVegProgress(0.1, 'Processando imagem…');

  const result = analyzeVegetationImage(pendingImage.img, pendingImage.box, route.points);

  setVegProgress(0.85, 'Desenhando resultado no mapa…');
  renderVegetationOverlay(result, pendingImage.box);
  renderVegetationStats(result);

  setVegProgress(1, 'Concluído');
  vegProgress.hidden = true;
  analyzeVegBtn.disabled = false;
}

function setVegProgress(frac, label) {
  vegProgressBar.style.width = `${Math.round(frac * 100)}%`;
  vegProgressLabel.textContent = label;
}

// Processa a imagem num canvas: para cada pixel dentro do contorno da
// propriedade, calcula o índice de verde (Excess Green = 2G-R-B, um proxy de
// vegetação a partir de RGB comum, sem precisar de banda infravermelha) e
// classifica em 3 faixas. Gera uma nova imagem colorida (transparente fora
// da propriedade) pronta para sobrepor no mapa.
function analyzeVegetationImage(img, box, polygon) {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(srcW, srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = width;
  srcCanvas.height = height;
  const srcCtx = srcCanvas.getContext('2d');
  srcCtx.drawImage(img, 0, 0, width, height);

  let imageData;
  try {
    imageData = srcCtx.getImageData(0, 0, width, height);
  } catch (err) {
    throw new Error(
      'Não foi possível ler os pixels desta imagem (bloqueio de CORS do navegador). Baixe a imagem e envie pelo campo de upload manual.'
    );
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext('2d');
  const outData = outCtx.createImageData(width, height);

  const counts = { vegetacao_densa: 0, vegetacao_rala: 0, solo_outro: 0 };
  let totalInside = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = imageData.data[idx];
      const g = imageData.data[idx + 1];
      const b = imageData.data[idx + 2];

      const { lat, lon } = pixelToLatLon(x, y, width, height, box);
      const inside = pointInPolygon({ lat, lon }, polygon);

      let rgba = [0, 0, 0, 0];
      if (inside) {
        totalInside++;
        const exg = 2 * g - r - b;
        let cat;
        if (exg > 40) cat = 'vegetacao_densa';
        else if (exg > 10) cat = 'vegetacao_rala';
        else cat = 'solo_outro';
        counts[cat]++;
        const [cr, cg, cb] = VEG_STYLE[cat].color;
        rgba = [cr, cg, cb, 165];
      }

      outData.data[idx] = rgba[0];
      outData.data[idx + 1] = rgba[1];
      outData.data[idx + 2] = rgba[2];
      outData.data[idx + 3] = rgba[3];
    }
  }

  outCtx.putImageData(outData, 0, 0);
  return { dataUrl: outCanvas.toDataURL(), counts, total: totalInside || 1 };
}

// Converte pixel (x,y) da imagem para lat/lon usando a LatLonBox do overlay,
// aplicando a rotação (se houver) em torno do centro da caixa — mesma
// convenção usada pelo <LatLonBox><rotation> do KML.
function pixelToLatLon(px, py, width, height, box) {
  const lon0 = box.west + (px / width) * (box.east - box.west);
  const lat0 = box.north - (py / height) * (box.north - box.south);
  if (!box.rotation) return { lat: lat0, lon: lon0 };

  const centerLat = (box.north + box.south) / 2;
  const centerLon = (box.east + box.west) / 2;
  const rad = (box.rotation * Math.PI) / 180;
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * Math.cos((centerLat * Math.PI) / 180);
  const dx = (lon0 - centerLon) * mPerDegLon;
  const dy = (lat0 - centerLat) * mPerDegLat;
  const rx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ry = dx * Math.sin(rad) + dy * Math.cos(rad);
  return { lat: centerLat + ry / mPerDegLat, lon: centerLon + rx / mPerDegLon };
}

/* ---------------------------------------------------------------------- */
/* Renderização                                                           */
/* ---------------------------------------------------------------------- */

function renderVegetationOverlay(result, box) {
  const map = ensureMap();
  if (state.vegetationLayer) map.removeLayer(state.vegetationLayer);

  const bounds = [
    [box.south, box.west],
    [box.north, box.east],
  ];
  const overlay = L.imageOverlay(result.dataUrl, bounds, { opacity: 0.85 });
  overlay.addTo(map);
  state.vegetationLayer = overlay;

  if (box.rotation) {
    console.warn('GroundOverlay com rotação: o alinhamento visual da imagem pode não ser exato (apenas a classificação leva a rotação em conta).');
  }
}

function renderVegetationStats(result) {
  vegStatsGrid.innerHTML = Object.entries(VEG_STYLE)
    .map(([key, style]) => {
      const pct = (result.counts[key] / result.total) * 100;
      return `
        <div class="stat">
          <div class="value">${pct.toFixed(0)}%</div>
          <div class="label">${style.label}</div>
        </div>`;
    })
    .join('');

  vegLegend.innerHTML = Object.values(VEG_STYLE)
    .map(
      (style) => `
      <span class="legend-item">
        <span class="legend-swatch" style="background:rgb(${style.color.join(',')})"></span>
        ${style.label}
      </span>`
    )
    .join('');
}
