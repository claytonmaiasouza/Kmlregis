# Plano Altimétrico KML

Webapp 100% client-side (HTML/CSS/JS puro, sem backend) para abrir arquivos `.kml`/`.kmz`
exportados do Google Earth, Google My Maps, Strava, Wikiloc etc., visualizar a rota no mapa
e gerar o **plano altimétrico** (perfil de elevação) do trajeto.

## Como usar

Não há build nem dependências para instalar — é só servir os arquivos estáticos:

```bash
# Qualquer servidor estático funciona, por exemplo:
python3 -m http.server 8080
# depois abra http://localhost:8080/index.html
```

Ou publique a pasta em qualquer hospedagem estática (GitHub Pages, Netlify, Vercel, S3, etc.).

## Funcionalidades

1. **Upload** de `.kml` ou `.kmz` (via clique ou arrastar-e-soltar).
2. **Detecção de trajetos**: `LineString`, `gx:Track` (rotas com timestamp) e `Polygon`
   (contorno externo), inclusive dentro de `MultiGeometry`. Se houver mais de um trajeto no
   arquivo, você escolhe qual analisar.
3. **Busca de altitude** ponto a ponto via API pública de elevação
   ([OpenTopoData](https://www.opentopodata.org/) SRTM 30m/90m, com fallback para
   [Open-Elevation](https://open-elevation.com/)) — não depende da altitude (Z) já estar
   no KML, que normalmente não vem preenchida em exportações do Google Earth/My Maps.
4. **Reamostragem** do trajeto em pontos igualmente espaçados por distância (até 250 pontos)
   para manter o gráfico e as chamadas de API eficientes em rotas com milhares de vértices.
5. **Plano altimétrico**: gráfico de altitude × distância (Chart.js), com estatísticas de
   distância total, ganho/perda de elevação, altitude mín/máx e inclinação média.
6. **Mapa interativo** (Leaflet + OpenStreetMap) com a rota desenhada; ao passar o mouse no
   gráfico, um marcador se move no mapa mostrando a posição correspondente.
7. **Exportação**: CSV (distância, latitude, longitude, altitude) e PNG do gráfico.

## Estrutura

```
index.html   — layout da página
style.css    — estilos (tema claro/escuro automático)
app.js       — parsing de KML/KMZ, geometria, chamadas de API, gráfico e mapa
exemplo.kml  — arquivo de exemplo para testes rápidos
```

## Bibliotecas usadas (via CDN, sem instalação)

- [Leaflet](https://leafletjs.com/) — mapa
- [Chart.js](https://www.chartjs.org/) — gráfico de elevação
- [JSZip](https://stuk.github.io/jszip/) — leitura de `.kmz` (KML compactado)

## Limitações conhecidas

- As APIs públicas de elevação têm limite de requisições (rate limit). O app já lida com
  isso enviando lotes de até 100 pontos com um pequeno intervalo entre chamadas.
- Cobertura de dados SRTM é global entre aproximadamente 60°N e 56°S.
