/** Row and column (both from 1) for each point, with north at the top and west on the left. */
export function gridPositions(
  points: Array<{ lat: number | string; lng: number | string }>,
  gridSize: number,
): Array<{ row: number; column: number } | null> {
  const coords = points.map(p => ({ lat: Number(p.lat), lng: Number(p.lng) }));
  const valid = coords.filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lng));
  const lats = valid.map(c => c.lat);
  const lngs = valid.map(c => c.lng);
  const north = Math.max(...lats), south = Math.min(...lats);
  const west = Math.min(...lngs), east = Math.max(...lngs);
  const cell = (offset: number, span: number) => span > 0 ? Math.round((offset / span) * (gridSize - 1)) + 1 : 1;
  return coords.map(c => Number.isFinite(c.lat) && Number.isFinite(c.lng)
    ? { row: cell(north - c.lat, north - south), column: cell(c.lng - west, east - west) }
    : null);
}
