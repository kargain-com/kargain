/** OpenStreetMap embed URL (no extra deps). Bounding box ~ neighborhood scale. */
export function buildOsmEmbedUrl(lat: number, lng: number): string {
  const pad = 0.03;
  const left = lng - pad;
  const right = lng + pad;
  const bottom = lat - pad;
  const top = lat + pad;
  const bbox = `${left},${bottom},${right},${top}`;
  return `https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(bbox)}&layer=mapnik&marker=${lat}%2C${lng}`;
}