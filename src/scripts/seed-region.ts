/**
 * Demo marketplace for the Durg–Bhilai region: fictional farmers at real village locations, with
 * products on sale, plus a few demo customers. For showing and testing the app before real
 * farmers join.
 *
 *   npm run seed:region             # create the demo data (skips what already exists)
 *   npm run seed:region -- --remove # delete every demo account and its farms, products, orders
 *
 * Everything goes through the app's own services (sign-up, farms, listings, harvest batches),
 * so states, batches and stock are exactly what a real farmer would get. Only verification is
 * shortcut: demo farmers are marked verified directly.
 *
 * Demo accounts use the @demo.khetse.test domain. Password: DEMO_PASSWORD from .env (or a
 * random one, printed once). Run `npm run seed:logins` afterwards for a list of logins.
 * Refused when NODE_ENV=production.
 */
import crypto from 'crypto';

const DOMAIN = 'demo.khetse.test';

type Item = [slug: string, price: number, qty: number];

interface DemoFarm {
  key: string;
  farmer: string;
  phone: string;
  village: string;
  district: string;
  pincode: string;
  lat: number;
  lng: number;
  radiusKm: number;
  years: number;
  practices: ('natural-farming' | 'no-chemical-pesticides' | 'drip-irrigation' | 'vermicompost' | 'crop-rotation')[];
  items: Item[];
}

// Approximate village / locality centres in Durg district (Durg, Bhilai and around).
const FARMS: DemoFarm[] = [
  { key: 'durg-pulgaon', farmer: 'Ramesh Sahu', phone: '9100000101', village: 'Pulgaon', district: 'Durg', pincode: '491001', lat: 21.1712, lng: 81.2712, radiusKm: 15, years: 22, practices: ['vermicompost', 'crop-rotation'], items: [['tomato', 28, 120], ['brinjal', 32, 80], ['green-chilli', 60, 25]] },
  { key: 'durg-borsi', farmer: 'Sunita Verma', phone: '9100000102', village: 'Borsi', district: 'Durg', pincode: '491001', lat: 21.1765, lng: 81.3003, radiusKm: 12, years: 15, practices: ['natural-farming'], items: [['spinach', 20, 60], ['coriander', 15, 50], ['tomato', 30, 70]] },
  { key: 'durg-pottiya', farmer: 'Govind Yadav', phone: '9100000103', village: 'Pottiya', district: 'Durg', pincode: '491001', lat: 21.2178, lng: 81.2822, radiusKm: 15, years: 30, practices: ['crop-rotation'], items: [['onion', 32, 200], ['potato', 26, 250], ['garlic', 140, 40]] },
  { key: 'durg-khapri', farmer: 'Kamla Nishad', phone: '9100000104', village: 'Khapri', district: 'Durg', pincode: '491001', lat: 21.2201, lng: 81.2402, radiusKm: 18, years: 12, practices: ['drip-irrigation'], items: [['okra', 40, 60], ['green-beans', 55, 40], ['tomato', 27, 90]] },
  { key: 'durg-thanod', farmer: 'Bhagwat Patel', phone: '9100000105', village: 'Thanod', district: 'Durg', pincode: '491001', lat: 21.1038, lng: 81.2530, radiusKm: 20, years: 25, practices: ['vermicompost'], items: [['cauliflower', 35, 70], ['cabbage', 25, 80], ['carrot', 38, 60]] },
  { key: 'durg-machandur', farmer: 'Rekha Sinha', phone: '9100000106', village: 'Machandur', district: 'Durg', pincode: '491001', lat: 21.1437, lng: 81.2003, radiusKm: 20, years: 9, practices: ['no-chemical-pesticides'], items: [['tomato', 26, 150], ['green-peas', 70, 40], ['spinach', 18, 50]] },
  { key: 'durg-rasmada', farmer: 'Dinesh Banjare', phone: '9100000107', village: 'Rasmada', district: 'Durg', pincode: '491001', lat: 21.2636, lng: 81.1906, radiusKm: 22, years: 18, practices: ['crop-rotation'], items: [['onion', 30, 180], ['dried-onion', 90, 30], ['dried-red-chilli', 120, 30]] },
  { key: 'bhilai-jewra', farmer: 'Bhagwati Chandrakar', phone: '9100000108', village: 'Jewra Sirsa', district: 'Durg', pincode: '490020', lat: 21.2258, lng: 81.3374, radiusKm: 15, years: 20, practices: ['natural-farming', 'vermicompost'], items: [['tomato', 32, 100], ['coriander', 18, 40], ['kasuri-methi', 80, 25]] },
  { key: 'bhilai-anjora', farmer: 'Shyam Lal Sahu', phone: '9100000109', village: 'Anjora', district: 'Durg', pincode: '491001', lat: 21.1745, lng: 81.3364, radiusKm: 18, years: 27, practices: ['drip-irrigation'], items: [['brinjal', 30, 90], ['okra', 42, 50], ['green-chilli', 55, 30]] },
  { key: 'bhilai-kachandur', farmer: 'Meena Dewangan', phone: '9100000110', village: 'Kachandur', district: 'Durg', pincode: '490024', lat: 21.1330, lng: 81.3790, radiusKm: 15, years: 11, practices: ['no-chemical-pesticides'], items: [['spinach', 22, 60], ['tomato', 29, 80]] },
  { key: 'bhilai-utai', farmer: 'Narayan Thakur', phone: '9100000111', village: 'Utai', district: 'Durg', pincode: '491107', lat: 21.1157, lng: 81.3879, radiusKm: 20, years: 24, practices: ['crop-rotation'], items: [['potato', 24, 300], ['onion', 31, 200], ['sun-dried-tomato', 150, 20]] },
  { key: 'bhilai-risali', farmer: 'Anita Markam', phone: '9100000112', village: 'Risali', district: 'Durg', pincode: '490006', lat: 21.1773, lng: 81.3620, radiusKm: 10, years: 8, practices: ['natural-farming'], items: [['coriander', 16, 50], ['green-chilli', 58, 20], ['tomato', 31, 60]] },
  { key: 'bhilai-supela', farmer: 'Rajesh Tandon', phone: '9100000113', village: 'Supela', district: 'Durg', pincode: '490023', lat: 21.2020, lng: 81.3550, radiusKm: 8, years: 6, practices: ['drip-irrigation'], items: [['okra', 44, 40], ['green-beans', 58, 30]] },
  { key: 'bhilai-jamul', farmer: 'Pushpa Kurre', phone: '9100000114', village: 'Jamul', district: 'Durg', pincode: '490024', lat: 21.2496, lng: 81.4190, radiusKm: 15, years: 19, practices: ['vermicompost'], items: [['cauliflower', 33, 60], ['cabbage', 24, 70], ['tomato', 28, 90]] },
  { key: 'bhilai-3', farmer: 'Mohan Dhruw', phone: '9100000115', village: 'Bhilai-3', district: 'Durg', pincode: '490021', lat: 21.2260, lng: 81.4470, radiusKm: 15, years: 14, practices: ['crop-rotation'], items: [['carrot', 40, 60], ['green-peas', 72, 30], ['spinach', 20, 40]] },
  { key: 'charoda', farmer: 'Savitri Patel', phone: '9100000116', village: 'Charoda', district: 'Durg', pincode: '490025', lat: 21.2397, lng: 81.4669, radiusKm: 20, years: 21, practices: ['natural-farming'], items: [['tomato', 27, 140], ['brinjal', 29, 70], ['dehydrated-vegetable-mix', 160, 20]] },
  { key: 'kumhari', farmer: 'Hemant Verma', phone: '9100000117', village: 'Kumhari', district: 'Durg', pincode: '490042', lat: 21.2650, lng: 81.5120, radiusKm: 22, years: 16, practices: ['drip-irrigation'], items: [['onion', 33, 150], ['garlic', 135, 30], ['tomato', 30, 100]] },
  { key: 'ahiwara', farmer: 'Lalita Yadav', phone: '9100000118', village: 'Ahiwara', district: 'Durg', pincode: '490036', lat: 21.3320, lng: 81.4560, radiusKm: 20, years: 23, practices: ['crop-rotation'], items: [['potato', 25, 220], ['cauliflower', 34, 50], ['green-chilli', 52, 25]] },
  { key: 'nandini', farmer: 'Kishore Sahu', phone: '9100000119', village: 'Nandini Khundini', district: 'Durg', pincode: '490036', lat: 21.3070, lng: 81.4180, radiusKm: 18, years: 17, practices: ['vermicompost'], items: [['tomato', 29, 110], ['okra', 41, 40]] },
  { key: 'dhamdha', farmer: 'Ghanshyam Netam', phone: '9100000120', village: 'Dhamdha', district: 'Durg', pincode: '491331', lat: 21.3857, lng: 81.3360, radiusKm: 25, years: 28, practices: ['natural-farming', 'crop-rotation'], items: [['onion', 29, 250], ['garlic', 130, 50], ['dried-red-chilli', 115, 40]] },
  { key: 'selud', farmer: 'Sarita Chandrakar', phone: '9100000121', village: 'Selud', district: 'Durg', pincode: '491107', lat: 21.1110, lng: 81.4660, radiusKm: 20, years: 13, practices: ['no-chemical-pesticides'], items: [['spinach', 19, 60], ['coriander', 14, 60], ['carrot', 36, 50]] },
  { key: 'patan', farmer: 'Ishwar Sahu', phone: '9100000122', village: 'Patan', district: 'Durg', pincode: '491111', lat: 21.0390, lng: 81.5310, radiusKm: 25, years: 26, practices: ['drip-irrigation', 'vermicompost'], items: [['tomato', 25, 180], ['brinjal', 28, 90], ['green-peas', 68, 40]] },
  { key: 'amleshwar', farmer: 'Kavita Dewangan', phone: '9100000123', village: 'Amleshwar', district: 'Durg', pincode: '491111', lat: 21.1830, lng: 81.5960, radiusKm: 20, years: 10, practices: ['natural-farming'], items: [['tomato', 31, 80], ['spinach', 21, 50], ['sun-dried-tomato', 145, 15]] },
  { key: 'gunderdehi', farmer: 'Tularam Sinha', phone: '9100000124', village: 'Gunderdehi', district: 'Balod', pincode: '491223', lat: 20.9400, lng: 81.2800, radiusKm: 30, years: 31, practices: ['crop-rotation'], items: [['potato', 23, 300], ['onion', 28, 200]] },
  { key: 'arjunda', farmer: 'Geeta Nishad', phone: '9100000125', village: 'Arjunda', district: 'Balod', pincode: '491225', lat: 20.9900, lng: 81.2400, radiusKm: 30, years: 12, practices: ['vermicompost'], items: [['tomato', 24, 150], ['kasuri-methi', 75, 30]] },
  { key: 'durg-kolihapuri', farmer: 'Prakash Banjare', phone: '9100000126', village: 'Kolihapuri', district: 'Durg', pincode: '491001', lat: 21.1500, lng: 81.2900, radiusKm: 12, years: 7, practices: ['no-chemical-pesticides'], items: [['okra', 39, 50], ['tomato', 27, 70], ['coriander', 15, 40]] },
];

// Demo shoppers at real localities, to try ordering.
const CUSTOMERS = [
  { key: 'c-bhilai-sec6', name: 'Neha Agrawal', phone: '9200000101', line1: 'Street 12, Sector 6', city: 'Bhilai', pincode: '490006', lat: 21.2085, lng: 81.3790 },
  { key: 'c-bhilai-nehru', name: 'Arjun Mishra', phone: '9200000102', line1: 'Nehru Nagar East', city: 'Bhilai', pincode: '490020', lat: 21.2150, lng: 81.3450 },
  { key: 'c-durg-civil', name: 'Pooja Sharma', phone: '9200000103', line1: 'Civil Lines', city: 'Durg', pincode: '491001', lat: 21.1904, lng: 81.2849 },
  { key: 'c-durg-padmanabhpur', name: 'Vikas Tiwari', phone: '9200000104', line1: 'Padmanabhpur', city: 'Durg', pincode: '491001', lat: 21.2060, lng: 81.2950 },
  { key: 'c-smriti', name: 'Ritu Saxena', phone: '9200000105', line1: 'Smriti Nagar', city: 'Bhilai', pincode: '490020', lat: 21.2210, lng: 81.3280 },
  { key: 'c-kumhari', name: 'Sanjay Gupta', phone: '9200000106', line1: 'Station Road', city: 'Kumhari', pincode: '490042', lat: 21.2660, lng: 81.5090 },
];

const emailOf = (key: string) => `${key}@${DOMAIN}`;

async function main() {
  const { env } = await import('../config/env');
  if (env.NODE_ENV === 'production') throw new Error('seed:region is for development and demos only');
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  await connectDatabase();
  try {
    if (process.argv.includes('--remove')) await remove();
    else await seed(process.env.DEMO_PASSWORD);
  } finally {
    await disconnectDatabase();
  }
}

async function seed(demoPassword?: string) {
  const { User } = await import('../models/User');
  const { Product } = await import('../models/Product');
  const { Farm } = await import('../models/Farm');
  const { Farmer } = await import('../models/Farmer');
  const { Address } = await import('../models/Address');
  const { toPoint } = await import('../models/common');
  const auth = await import('../services/auth.service');
  const farms = await import('../services/farm.service');
  const inventory = await import('../services/inventory.service');
  const { OnboardingApplication } = await import('../core/onboarding');
  const { syncFarmer } = await import('../modules/farmer-onboarding');

  const password = demoPassword || `Demo-${crypto.randomInt(1000, 9999)}-${crypto.randomBytes(3).toString('hex')}`;
  const products = new Map((await Product.find({}, 'slug type defaultUnit').lean()).map((p) => [p.slug, p]));
  const today = new Date();
  let madeFarms = 0;
  let madeListings = 0;

  for (const d of FARMS) {
    if (await User.exists({ email: emailOf(d.key) })) continue;
    await auth.register({ name: d.farmer, email: emailOf(d.key), phone: d.phone, password, role: 'farmer' } as never, {});
    const user = (await User.findOne({ email: emailOf(d.key) }, '_id'))!;
    const userId = String(user._id);
    const farm = await farms.create(userId, {
      name: `${d.village} ${['Bagicha', 'Kheti', 'Farm', 'Fields'][madeFarms % 4]}`,
      city: d.district,
      address: { line1: `Near ${d.village} panchayat`, village: d.village, district: d.district, state: 'Chhattisgarh', pincode: d.pincode },
      location: { lng: d.lng, lat: d.lat },
      deliveryRadiusKm: d.radiusKm,
      pickupAvailable: madeFarms % 3 === 0,
      description: `Family farm at ${d.village}. Demo data.`,
    } as never);
    await Farmer.updateOne(
      { user: user._id },
      { $set: { bio: `${d.farmer} grows vegetables at ${d.village}, ${d.district}. (Demo farmer for Khet Se.)`, experienceYears: d.years, practices: d.practices, languages: ['Hindi', 'Chhattisgarhi'] } },
    );
    // Demo shortcut: verified without the admin review.
    await OnboardingApplication.updateOne({ 'subject.id': farm.farmer }, { $set: { 'workflow.state': 'ACTIVE' }, $inc: { 'workflow.version': 1 } });
    await Farm.updateMany({ farmer: farm.farmer }, { $set: { 'workflow.state': 'ACTIVE' }, $inc: { 'workflow.version': 1 } });
    await syncFarmer(farm.farmer);
    madeFarms++;

    for (const [slug, price, qty] of d.items) {
      const p = products.get(slug);
      if (!p) continue;
      const dates =
        p.type === 'fresh'
          ? { harvestDate: new Date(today.getTime() - (madeListings % 2) * 86_400_000) }
          : { processedDate: new Date(today.getTime() - 10 * 86_400_000), expiryDate: new Date(today.getTime() + 180 * 86_400_000), packSizeGrams: 200 };
      await inventory.create(userId, { farm: String(farm._id), product: String(p._id), price, unit: p.defaultUnit, quantityAvailable: qty, ...dates } as never);
      madeListings++;
    }
  }

  let madeCustomers = 0;
  for (const c of CUSTOMERS) {
    if (await User.exists({ email: emailOf(c.key) })) continue;
    await auth.register({ name: c.name, email: emailOf(c.key), phone: c.phone, password, role: 'customer' } as never, {});
    const user = (await User.findOne({ email: emailOf(c.key) }, '_id'))!;
    await Address.create({ user: user._id, name: c.name, phone: c.phone, line1: c.line1, city: c.city, pincode: c.pincode, location: toPoint(c.lng, c.lat), isDefault: true });
    madeCustomers++;
  }

  console.log(`Demo region ready: ${madeFarms} new farms with ${madeListings} products, ${madeCustomers} new customers (Durg–Bhilai).`);
  if (!demoPassword && (madeFarms || madeCustomers)) console.log(`Password for the new demo accounts: ${password}`);
  console.log('Logins: npm run seed:logins (writes .demo-logins.md). Remove everything: npm run seed:region -- --remove');
}

/** Deletes every @demo.khetse.test account and what belongs to it (audit records are kept). */
async function remove() {
  const { User } = await import('../models/User');
  const { Farmer } = await import('../models/Farmer');
  const { Farm } = await import('../models/Farm');
  const { Inventory } = await import('../models/Inventory');
  const { Address } = await import('../models/Address');
  const { Order } = await import('../models/Order');
  const { Payment } = await import('../models/Payment');
  const { Delivery } = await import('../models/Delivery');
  const { Session } = await import('../models/Session');
  const { ProductBatch } = await import('../modules/listings');
  const { OnboardingApplication } = await import('../core/onboarding');
  const { Notification, OutboxMessage } = await import('../modules/notifications');

  const users = (await User.find({ email: new RegExp(`@${DOMAIN.replace(/\./g, '\\.')}$`) }, '_id').lean()).map((u) => u._id);
  if (!users.length) return console.log('No demo accounts found.');
  const farmers = (await Farmer.find({ user: { $in: users } }, '_id').lean()).map((f) => f._id);
  const listings = (await Inventory.find({ farmer: { $in: farmers } }, '_id').lean()).map((l) => l._id);
  const orders = (await Order.find({ $or: [{ customer: { $in: users } }, { 'groups.farmer': { $in: farmers } }] }, '_id').lean()).map((o) => o._id);
  const r = {
    deliveries: (await Delivery.deleteMany({ order: { $in: orders } })).deletedCount,
    payments: (await Payment.deleteMany({ order: { $in: orders } })).deletedCount,
    orders: (await Order.deleteMany({ _id: { $in: orders } })).deletedCount,
    batches: (await ProductBatch.deleteMany({ listing: { $in: listings } })).deletedCount,
    listings: (await Inventory.deleteMany({ _id: { $in: listings } })).deletedCount,
    farms: (await Farm.deleteMany({ farmer: { $in: farmers } })).deletedCount,
    applications: (await OnboardingApplication.deleteMany({ 'subject.id': { $in: farmers } })).deletedCount,
    farmers: (await Farmer.deleteMany({ _id: { $in: farmers } })).deletedCount,
    addresses: (await Address.deleteMany({ user: { $in: users } })).deletedCount,
    notifications: (await Notification.deleteMany({ user: { $in: users } })).deletedCount + (await OutboxMessage.deleteMany({ user: { $in: users } })).deletedCount,
    sessions: (await Session.deleteMany({ user: { $in: users } })).deletedCount,
    users: (await User.deleteMany({ _id: { $in: users } })).deletedCount,
  };
  const { invalidateRecommendations } = await import('../config/cache');
  await invalidateRecommendations();
  console.log('Demo data removed:', JSON.stringify(r));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
