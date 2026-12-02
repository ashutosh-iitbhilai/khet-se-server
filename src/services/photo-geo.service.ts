/**
 * Geotag cross-check for farm and produce photos.
 *
 * Where a photo was taken comes, in order of trust, from:
 *   1. its GPS tag (EXIF), read by the server from our Cloudinary account (the browser can't fake
 *      it, and uploads keep their original for this reason: see upload.service);
 *   2. the phone's own location at the moment the farmer took it in the app (sent by the browser;
 *      weaker, but phone browsers often strip the GPS tag from camera photos).
 *
 * A photo within PHOTO_GEO_MAX_M of the farm counts as taken at the farm. One taken further away
 * is refused for a product listing; one with no location at all is accepted but marked unverified.
 */
import { env } from '../config/env';
import { distanceM, type LngLat } from '../core/geo';
import { logger } from '../utils/logger';
import { uploadsEnabled } from './upload.service';

export type PhotoGeoStatus = 'at_farm' | 'away' | 'no_location';
export type PhotoGeoSource = 'photo' | 'device';

export interface PhotoCheck {
  url: string;
  status: PhotoGeoStatus;
  source?: PhotoGeoSource;
  lat?: number;
  lng?: number;
  /** Metres from the farm (when both are known). */
  distanceM?: number;
  takenAt?: Date;
}

/** Location the phone reported when the farmer took the photo in the app. */
export interface DeviceFix {
  url: string;
  lat: number;
  lng: number;
  accuracyM?: number;
}

/** `21 deg 12' 30.60" N` (Cloudinary/exiftool style) → 21.2085; also accepts plain decimals. */
export function parseDms(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = v.match(/(-?\d+(?:\.\d+)?)\s*deg\s*(\d+(?:\.\d+)?)'\s*(\d+(?:\.\d+)?)"?\s*([NSEW])?/i);
  if (m) {
    const val = Number(m[1]) + Number(m[2]) / 60 + Number(m[3]) / 3600;
    return /[SW]/i.test(m[4] ?? '') ? -val : val;
  }
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** Our own Cloudinary photo → its public id; anything else → null (no metadata to trust). */
export function cloudinaryPublicId(url: string): string | null {
  if (!env.CLOUDINARY_CLOUD_NAME) return null;
  const m = url.match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/image\/upload\/(?:.*?\/)?v\d+\/(.+)\.[a-z0-9]+$/i);
  if (!m || m[1] !== env.CLOUDINARY_CLOUD_NAME) return null;
  return m[2]!;
}

/** Replaceable in tests: fetches a photo's metadata from the Cloudinary Admin API. */
export const cloudinaryMetadata = {
  async get(publicId: string): Promise<Record<string, unknown> | null> {
    const auth = Buffer.from(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`).toString('base64');
    const res = await fetch(
      `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/resources/image/upload/${publicId.split('/').map(encodeURIComponent).join('/')}?image_metadata=true`,
      { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { image_metadata?: Record<string, unknown> };
    return json.image_metadata ?? null;
  },
};

/** "2026:12:02 10:00:00" → Date */
const exifDate = (v: unknown) => {
  if (typeof v !== 'string') return undefined;
  const d = new Date(v.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'));
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/** GPS tag of one of our photos, read server-side. Null when there is none or it can't be read. */
export async function photoGps(url: string): Promise<{ lat: number; lng: number; takenAt?: Date } | null> {
  const id = cloudinaryPublicId(url);
  if (!id || !uploadsEnabled()) return null;
  try {
    const meta = await cloudinaryMetadata.get(id);
    if (!meta) return null;
    let lat = parseDms(meta.GPSLatitude);
    let lng = parseDms(meta.GPSLongitude);
    if (lat === null || lng === null) return null;
    if (/^S/i.test(String(meta.GPSLatitudeRef ?? '')) && lat > 0) lat = -lat;
    if (/^W/i.test(String(meta.GPSLongitudeRef ?? '')) && lng > 0) lng = -lng;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    return { lat, lng, takenAt: exifDate(meta.DateTimeOriginal ?? meta.CreateDate ?? meta.ModifyDate) };
  } catch (err) {
    logger.warn(`Photo GPS not read for ${id}: ${(err as Error).message}`);
    return null;
  }
}

/** Where one photo was taken, and whether that is at the farm. */
export async function checkPhoto(url: string, farm: LngLat | null, device?: DeviceFix): Promise<PhotoCheck> {
  const gps = await photoGps(url);
  const at = gps ? { ...gps, source: 'photo' as const } : device ? { lat: device.lat, lng: device.lng, source: 'device' as const } : null;
  if (!at) return { url, status: 'no_location' };
  const check: PhotoCheck = { url, status: 'no_location', source: at.source, lat: at.lat, lng: at.lng, takenAt: gps?.takenAt };
  if (!farm) return check;
  // A phone fix that is itself imprecise gets that much more room, up to double the limit.
  const slack = at.source === 'device' ? Math.min(device?.accuracyM ?? 0, env.PHOTO_GEO_MAX_M) : 0;
  check.distanceM = Math.round(distanceM(farm, at));
  check.status = check.distanceM <= env.PHOTO_GEO_MAX_M + slack ? 'at_farm' : 'away';
  return check;
}

export async function checkPhotos(urls: string[], farm: LngLat | null, devices: DeviceFix[] = []) {
  return Promise.all(urls.map((u) => checkPhoto(u, farm, devices.find((d) => d.url === u))));
}

/** "12.3 km" / "450 m" */
export const formatDistance = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`);

/**
 * The check behind the upload form: where a just-uploaded photo was taken and, for a farm the
 * user owns (admins: any farm), how far that is from it. Without a farm it only reports the
 * location, so a new farm can be pinned from its photo.
 */
export async function checkForUser(user: { userId: string; role: string }, input: { url: string; farm?: string; lat?: number; lng?: number; accuracyM?: number }) {
  const { Farm } = await import('../models/Farm');
  const { Farmer } = await import('../models/Farmer');
  const { ApiError } = await import('../utils/ApiError');
  let farm: { name: string; location: { coordinates: [number, number] } } | null = null;
  if (input.farm) {
    const f = await Farm.findById(input.farm, 'name location farmer').lean();
    if (!f) throw ApiError.notFound('Farm not found');
    if (user.role !== 'admin') {
      const me = await Farmer.findOne({ user: user.userId }, '_id').lean();
      if (!me || String(me._id) !== String(f.farmer)) throw ApiError.forbidden();
    }
    farm = f;
  }
  const device = input.lat !== undefined && input.lng !== undefined ? { url: input.url, lat: input.lat, lng: input.lng, accuracyM: input.accuracyM } : undefined;
  const { distanceM: _d, ...rest } = await checkPhoto(input.url, farm ? { lng: farm.location.coordinates[0], lat: farm.location.coordinates[1] } : null, device);
  return { ...rest, distanceM: _d, farmName: farm?.name, maxM: env.PHOTO_GEO_MAX_M };
}
