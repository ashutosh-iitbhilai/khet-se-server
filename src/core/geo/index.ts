/**
 * Geo engine (pure functions). Coordinates are [lng, lat] like GeoJSON / MongoDB.
 * Earth radius matches MongoDB's spherical calculations so results agree with $geoNear.
 */
export const EARTH_RADIUS_M = 6_378_100;

export type LngLat = { lng: number; lat: number };

/** Great-circle distance in metres. */
export function distanceM(a: LngLat, b: LngLat): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const fromPoint = (p: { coordinates: [number, number] }): LngLat => ({ lng: p.coordinates[0], lat: p.coordinates[1] });

/** Point-in-polygon (ray casting) for a GeoJSON Polygon's outer ring. Fine at farm scale. */
export function insidePolygon(p: LngLat, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
