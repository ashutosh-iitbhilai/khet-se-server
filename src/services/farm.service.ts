import { checkPhotos } from './photo-geo.service';
import { escapeRegex } from '../utils/pagination';
import { Farm, type FarmDocument } from '../models/Farm';
import { Inventory } from '../models/Inventory';
import { toPoint } from '../models/common';
import { ApiError } from '../utils/ApiError';
import { invalidateRecommendations } from '../config/cache';
import { requireFarmer } from './farmer.service';
import type { FarmInput } from '../validators/farm.validator';
import { onFarmCreated, onFarmMoved } from '../modules/farmer-onboarding';
import { pauseFarmListings } from '../modules/listings';

/** A farmer may run several farms; keep it bounded. */
const MAX_FARMS_PER_FARMER = 5;

export async function listMine(userId: string) {
  const farmer = await requireFarmer(userId);
  return Farm.find({ farmer: farmer._id }).sort({ createdAt: 1 });
}

export async function getOwned(userId: string, farmId: string): Promise<FarmDocument> {
  const farmer = await requireFarmer(userId);
  const farm = await Farm.findOne({ _id: farmId, farmer: farmer._id });
  if (!farm) throw ApiError.notFound('Farm not found');
  return farm;
}

/** Two farms of one farmer can't share a name: they would be impossible to tell apart. */
async function assertNameFree(farmerId: unknown, name: string | undefined, exceptId?: unknown) {
  if (!name) return;
  const taken = await Farm.exists({
    farmer: farmerId,
    name: new RegExp(`^${escapeRegex(name.trim())}$`, 'i'),
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  });
  if (taken) throw new ApiError(409, 'FARM_NAME_TAKEN', 'You already have a farm with this name. Choose a different name.', [{ field: 'name', message: 'Already used for another of your farms' }]);
}

export async function create(userId: string, input: FarmInput) {
  const farmer = await requireFarmer(userId);
  const count = await Farm.countDocuments({ farmer: farmer._id });
  if (count >= MAX_FARMS_PER_FARMER) {
    throw ApiError.conflict(`You can register up to ${MAX_FARMS_PER_FARMER} farms`);
  }

  await assertNameFree(farmer._id, input.name);
  const { location, photoDevice, ...rest } = input;
  const photoChecks = rest.images?.length ? await checkPhotos(rest.images, location, photoDevice) : undefined;
  const farm = await Farm.create({ ...rest, photoChecks, farmer: farmer._id, location: toPoint(location.lng, location.lat) });
  // New farms start PENDING verification; they open a review case if the farmer has applied.
  await onFarmCreated(farm._id);
  void invalidateRecommendations();
  return farm;
}

export async function update(userId: string, farmId: string, input: Partial<FarmInput>) {
  const farm = await getOwned(userId, farmId);
  if (input.name && input.name.trim().toLowerCase() !== farm.name.toLowerCase()) await assertNameFree(farm.farmer, input.name, farm._id);
  const { location, address, photoDevice, ...rest } = input;
  const before = farm.location ? { coordinates: [...farm.location.coordinates] as [number, number] } : undefined;
  farm.set(rest);
  if (address) farm.set('address', { ...farm.toObject().address, ...address });
  if (location) farm.location = toPoint(location.lng, location.lat);
  // Farm photos are compared with the pinned location; the reviewer sees the result.
  // A photo's phone location is sent only when it is taken, so it is kept from the earlier check.
  if (rest.images || location || photoDevice?.length) {
    const earlier = (farm.photoChecks ?? [])
      .filter((c) => c.source === 'device' && c.lat !== undefined && c.lng !== undefined)
      .map((c) => ({ url: c.url, lat: c.lat!, lng: c.lng! }));
    const devices = [...(photoDevice ?? []), ...earlier.filter((e) => !photoDevice?.some((d) => d.url === e.url))];
    farm.set('photoChecks', farm.images.length ? await checkPhotos(farm.images, { lng: farm.location.coordinates[0], lat: farm.location.coordinates[1] }, devices) : undefined);
  }
  await farm.save();

  // Keep denormalised listing fields in sync so geo queries stay correct.
  if (location || input.city) {
    await Inventory.updateMany({ farm: farm._id }, { $set: { farmLocation: farm.location, city: farm.city } });
  }
  // A verified farm that moves noticeably is verified again.
  if (location && before) await onFarmMoved(farm._id, before, farm.location);
  // Pausing a farm hides its listings; re-activating does not auto-publish them.
  if (input.isActive === false) await pauseFarmListings(farm._id);
  void invalidateRecommendations();
  return farm;
}
