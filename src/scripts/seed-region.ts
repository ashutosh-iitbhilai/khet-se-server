/**
 * Demo marketplace for Durg–Bhilai and the wider region (Raipur, Nava Raipur, Rajnandgaon,
 * Bemetara, Balod, Dhamtari): fictional farmers at real (approximate) village locations, with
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
 * Refused when NODE_ENV=production, unless the server is a demo or staging server and the
 * command says so: `node dist/scripts/seed-region.js --demo-server` (add `--remove` to delete).
 *
 * `--orders` also adds ~160 demo orders from the demo customers over the last 60 days (for the
 * admin Analytics page); `--remove-orders` deletes just those.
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
  // Wider region: Raipur, Nava Raipur, Rajnandgaon, Bemetara, Balod, Dhamtari (approximate locations).
  { key: 'raipur-tatibandh', farmer: 'Lakshmi Sahu', phone: '9100000200', village: 'Tatibandh', district: 'Raipur', pincode: '492099', lat: 21.2585, lng: 81.5855, radiusKm: 15, years: 6, practices: ['natural-farming'], items: [['tomato', 28, 120], ['onion', 31, 150], ['coriander', 16, 40]] },
  { key: 'raipur-saddu', farmer: 'Mahesh Yadav', phone: '9100000201', village: 'Saddu', district: 'Raipur', pincode: '492014', lat: 21.299, lng: 81.663, radiusKm: 12, years: 13, practices: ['vermicompost'], items: [['potato', 26, 200], ['cauliflower', 35, 60], ['green-chilli', 57, 25]] },
  { key: 'raipur-hasaud', farmer: 'Shanti Verma', phone: '9100000202', village: 'Mandir Hasaud', district: 'Raipur', pincode: '492101', lat: 21.226, lng: 81.7738, radiusKm: 18, years: 20, practices: ['drip-irrigation'], items: [['spinach', 22, 60], ['okra', 44, 50], ['brinjal', 32, 70]] },
  { key: 'raipur-gondwara', farmer: 'Ravi Dhruw', phone: '9100000203', village: 'Gondwara', district: 'Raipur', pincode: '492003', lat: 21.2805, lng: 81.6105, radiusKm: 15, years: 27, practices: ['crop-rotation'], items: [['cabbage', 27, 70], ['carrot', 41, 50], ['green-peas', 73, 30]] },
  { key: 'raipur-dharsiwa', farmer: 'Basant Sahu', phone: '9100000204', village: 'Dharsiwa', district: 'Raipur', pincode: '493221', lat: 21.374, lng: 81.66, radiusKm: 20, years: 9, practices: ['no-chemical-pesticides'], items: [['tomato', 30, 150], ['green-beans', 59, 40], ['garlic', 139, 30]] },
  { key: 'raipur-birgaon', farmer: 'Usha Netam', phone: '9100000205', village: 'Birgaon', district: 'Raipur', pincode: '492003', lat: 21.304, lng: 81.623, radiusKm: 12, years: 16, practices: ['natural-farming'], items: [['onion', 29, 200], ['dried-red-chilli', 118, 30], ['kasuri-methi', 78, 25]] },
  { key: 'raipur-siltara', farmer: 'Kailash Patel', phone: '9100000206', village: 'Siltara', district: 'Raipur', pincode: '493111', lat: 21.372, lng: 81.678, radiusKm: 15, years: 23, practices: ['vermicompost'], items: [['brinjal', 29, 90], ['tomato', 31, 100], ['sun-dried-tomato', 149, 15]] },
  { key: 'raipur-bhatagaon', farmer: 'Neelam Sinha', phone: '9100000207', village: 'Bhatagaon', district: 'Raipur', pincode: '492013', lat: 21.212, lng: 81.645, radiusKm: 10, years: 30, practices: ['drip-irrigation'], items: [['okra', 42, 60], ['coriander', 17, 50], ['dehydrated-vegetable-mix', 162, 20]] },
  { key: 'raipur-mana', farmer: 'Dharmendra Kurre', phone: '9100000208', village: 'Mana', district: 'Raipur', pincode: '492015', lat: 21.196, lng: 81.73, radiusKm: 15, years: 12, practices: ['crop-rotation'], items: [['tomato', 31, 120], ['onion', 34, 150], ['coriander', 19, 40]] },
  { key: 'naya-raipur-rakhi', farmer: 'Jamuna Chandrakar', phone: '9100000209', village: 'Rakhi', district: 'Raipur', pincode: '492101', lat: 21.16, lng: 81.79, radiusKm: 25, years: 19, practices: ['no-chemical-pesticides'], items: [['potato', 29, 200], ['cauliflower', 38, 60], ['green-chilli', 60, 25]] },
  { key: 'raipur-abhanpur', farmer: 'Hiralal Sahu', phone: '9100000210', village: 'Abhanpur', district: 'Raipur', pincode: '493661', lat: 21.054, lng: 81.744, radiusKm: 25, years: 26, practices: ['natural-farming'], items: [['spinach', 20, 60], ['okra', 42, 50], ['brinjal', 30, 70]] },
  { key: 'raipur-arang', farmer: 'Sunil Banjare', phone: '9100000211', village: 'Arang', district: 'Raipur', pincode: '493441', lat: 21.196, lng: 81.969, radiusKm: 25, years: 8, practices: ['vermicompost'], items: [['cabbage', 25, 70], ['carrot', 39, 50], ['green-peas', 71, 30]] },
  { key: 'raipur-tilda', farmer: 'Parvati Yadav', phone: '9100000212', village: 'Tilda', district: 'Raipur', pincode: '493114', lat: 21.553, lng: 81.79, radiusKm: 25, years: 15, practices: ['drip-irrigation'], items: [['tomato', 28, 150], ['green-beans', 57, 40], ['garlic', 137, 30]] },
  { key: 'raipur-kharora', farmer: 'Gopal Verma', phone: '9100000213', village: 'Kharora', district: 'Raipur', pincode: '493225', lat: 21.406, lng: 81.933, radiusKm: 25, years: 22, practices: ['crop-rotation'], items: [['onion', 32, 200], ['dried-red-chilli', 121, 30], ['kasuri-methi', 81, 25]] },
  { key: 'raipur-mandhar', farmer: 'Sushila Dewangan', phone: '9100000214', village: 'Mandhar', district: 'Raipur', pincode: '492015', lat: 21.205, lng: 81.548, radiusKm: 15, years: 29, practices: ['no-chemical-pesticides'], items: [['brinjal', 32, 90], ['tomato', 34, 100], ['sun-dried-tomato', 152, 15]] },
  { key: 'raipur-sarona', farmer: 'Manoj Thakur', phone: '9100000215', village: 'Sarona', district: 'Raipur', pincode: '492010', lat: 21.228, lng: 81.598, radiusKm: 12, years: 11, practices: ['natural-farming'], items: [['okra', 40, 60], ['coriander', 15, 50], ['dehydrated-vegetable-mix', 160, 20]] },
  { key: 'durg-somni', farmer: 'Kanti Sahu', phone: '9100000216', village: 'Somni', district: 'Durg', pincode: '491001', lat: 21.133, lng: 81.27, radiusKm: 15, years: 18, practices: ['vermicompost'], items: [['tomato', 29, 120], ['onion', 32, 150], ['coriander', 17, 40]] },
  { key: 'durg-bori', farmer: 'Ramprasad Nishad', phone: '9100000217', village: 'Bori', district: 'Durg', pincode: '491335', lat: 21.07, lng: 81.18, radiusKm: 20, years: 25, practices: ['drip-irrigation'], items: [['potato', 27, 200], ['cauliflower', 36, 60], ['green-chilli', 58, 25]] },
  { key: 'durg-nikum', farmer: 'Jyoti Markam', phone: '9100000218', village: 'Nikum', district: 'Durg', pincode: '491001', lat: 21.062, lng: 81.355, radiusKm: 20, years: 7, practices: ['crop-rotation'], items: [['spinach', 23, 60], ['okra', 45, 50], ['brinjal', 33, 70]] },
  { key: 'durg-andha', farmer: 'Tikaram Verma', phone: '9100000219', village: 'Andha', district: 'Durg', pincode: '491001', lat: 21.24, lng: 81.2, radiusKm: 18, years: 14, practices: ['no-chemical-pesticides'], items: [['cabbage', 28, 70], ['carrot', 42, 50], ['green-peas', 74, 30]] },
  { key: 'durg-kumhari-jamgaon', farmer: 'Saroj Patel', phone: '9100000220', village: 'Jamgaon M', district: 'Durg', pincode: '491111', lat: 21.15, lng: 81.57, radiusKm: 20, years: 21, practices: ['natural-farming'], items: [['tomato', 26, 150], ['green-beans', 55, 40], ['garlic', 135, 30]] },
  { key: 'durg-ruwabandha', farmer: 'Raju Sahu', phone: '9100000221', village: 'Ruwabandha', district: 'Durg', pincode: '490023', lat: 21.19, lng: 81.39, radiusKm: 10, years: 28, practices: ['vermicompost'], items: [['onion', 30, 200], ['dried-red-chilli', 119, 30], ['kasuri-methi', 79, 25]] },
  { key: 'bhilai-marodaa', farmer: 'Asha Chandrakar', phone: '9100000222', village: 'Maroda', district: 'Durg', pincode: '490024', lat: 21.155, lng: 81.405, radiusKm: 12, years: 10, practices: ['drip-irrigation'], items: [['brinjal', 30, 90], ['tomato', 32, 100], ['sun-dried-tomato', 150, 15]] },
  { key: 'bhilai-hathkhoj', farmer: 'Vinod Yadav', phone: '9100000223', village: 'Hathkhoj', district: 'Durg', pincode: '490026', lat: 21.24, lng: 81.4, radiusKm: 12, years: 17, practices: ['crop-rotation'], items: [['okra', 43, 60], ['coriander', 18, 50], ['dehydrated-vegetable-mix', 163, 20]] },
  { key: 'bhilai-khursipar', farmer: 'Nirmala Kurre', phone: '9100000224', village: 'Khursipar', district: 'Durg', pincode: '490011', lat: 21.188, lng: 81.395, radiusKm: 10, years: 24, practices: ['no-chemical-pesticides'], items: [['tomato', 32, 120], ['onion', 35, 150], ['coriander', 20, 40]] },
  { key: 'bhilai-dhaba', farmer: 'Deepak Dewangan', phone: '9100000225', village: 'Dhaba', district: 'Durg', pincode: '490024', lat: 21.275, lng: 81.465, radiusKm: 15, years: 6, practices: ['natural-farming'], items: [['potato', 25, 200], ['cauliflower', 34, 60], ['green-chilli', 56, 25]] },
  { key: 'rajnandgaon-city', farmer: 'Ramkumar Sahu', phone: '9100000226', village: 'Rajnandgaon', district: 'Rajnandgaon', pincode: '491441', lat: 21.097, lng: 81.03, radiusKm: 25, years: 13, practices: ['vermicompost'], items: [['spinach', 21, 60], ['okra', 43, 50], ['brinjal', 31, 70]] },
  { key: 'rajnandgaon-somni', farmer: 'Kusum Verma', phone: '9100000227', village: 'Somni', district: 'Rajnandgaon', pincode: '491441', lat: 21.065, lng: 81.08, radiusKm: 25, years: 20, practices: ['drip-irrigation'], items: [['cabbage', 26, 70], ['carrot', 40, 50], ['green-peas', 72, 30]] },
  { key: 'rajnandgaon-tedesara', farmer: 'Bhola Patel', phone: '9100000228', village: 'Tedesara', district: 'Rajnandgaon', pincode: '491441', lat: 21.14, lng: 81.1, radiusKm: 25, years: 27, practices: ['crop-rotation'], items: [['tomato', 29, 150], ['green-beans', 58, 40], ['garlic', 138, 30]] },
  { key: 'bemetara-city', farmer: 'Indra Thakur', phone: '9100000229', village: 'Bemetara', district: 'Bemetara', pincode: '491335', lat: 21.715, lng: 81.533, radiusKm: 25, years: 9, practices: ['no-chemical-pesticides'], items: [['onion', 33, 200], ['dried-red-chilli', 122, 30], ['kasuri-methi', 82, 25]] },
  { key: 'bemetara-saja', farmer: 'Phool Bai Sahu', phone: '9100000230', village: 'Saja', district: 'Bemetara', pincode: '491331', lat: 21.45, lng: 81.385, radiusKm: 25, years: 16, practices: ['natural-farming'], items: [['brinjal', 28, 90], ['tomato', 30, 100], ['sun-dried-tomato', 148, 15]] },
  { key: 'bemetara-berla', farmer: 'Shyam Banjare', phone: '9100000231', village: 'Berla', district: 'Bemetara', pincode: '491331', lat: 21.505, lng: 81.43, radiusKm: 25, years: 23, practices: ['vermicompost'], items: [['okra', 41, 60], ['coriander', 16, 50], ['dehydrated-vegetable-mix', 161, 20]] },
  { key: 'balod-city', farmer: 'Kamal Sinha', phone: '9100000232', village: 'Balod', district: 'Balod', pincode: '491226', lat: 20.73, lng: 81.205, radiusKm: 25, years: 30, practices: ['drip-irrigation'], items: [['tomato', 30, 120], ['onion', 33, 150], ['coriander', 18, 40]] },
  { key: 'balod-gurur', farmer: 'Sundari Netam', phone: '9100000233', village: 'Gurur', district: 'Balod', pincode: '491227', lat: 20.675, lng: 81.41, radiusKm: 25, years: 12, practices: ['crop-rotation'], items: [['potato', 28, 200], ['cauliflower', 37, 60], ['green-chilli', 59, 25]] },
  { key: 'dhamtari-kurud', farmer: 'Ashok Sahu', phone: '9100000234', village: 'Kurud', district: 'Dhamtari', pincode: '493663', lat: 20.83, lng: 81.72, radiusKm: 25, years: 19, practices: ['no-chemical-pesticides'], items: [['spinach', 24, 60], ['okra', 46, 50], ['brinjal', 34, 70]] },
];

// Demo shoppers at real localities, to try ordering.
/** Demo delivery partners, approved, with a starting point (they go online from the app with their real location). */
const PARTNERS = [
  { key: 'dp-supela', name: 'Ravi Kumar', phone: '9300000101', vehicle: 'bike', lat: 21.205, lng: 81.352 },
  { key: 'dp-sector6', name: 'Imran Khan', phone: '9300000102', vehicle: 'scooter', lat: 21.209, lng: 81.381 },
  { key: 'dp-durg', name: 'Manoj Sahu', phone: '9300000103', vehicle: 'bike', lat: 21.19, lng: 81.284 },
  { key: 'dp-risali', name: 'Pinky Verma', phone: '9300000104', vehicle: 'scooter', lat: 21.177, lng: 81.36 },
  { key: 'dp-kumhari', name: 'Suresh Yadav', phone: '9300000105', vehicle: 'bike', lat: 21.266, lng: 81.508 },
  { key: 'dp-nehru', name: 'Akash Tiwari', phone: '9300000106', vehicle: 'bicycle', lat: 21.215, lng: 81.345 },
];

const CUSTOMERS = [
  { key: 'c-bhilai-sec6', name: 'Neha Agrawal', phone: '9200000101', line1: 'Street 12, Sector 6', city: 'Bhilai', pincode: '490006', lat: 21.2085, lng: 81.3790 },
  { key: 'c-bhilai-nehru', name: 'Arjun Mishra', phone: '9200000102', line1: 'Nehru Nagar East', city: 'Bhilai', pincode: '490020', lat: 21.2150, lng: 81.3450 },
  { key: 'c-durg-civil', name: 'Pooja Sharma', phone: '9200000103', line1: 'Civil Lines', city: 'Durg', pincode: '491001', lat: 21.1904, lng: 81.2849 },
  { key: 'c-durg-padmanabhpur', name: 'Vikas Tiwari', phone: '9200000104', line1: 'Padmanabhpur', city: 'Durg', pincode: '491001', lat: 21.2060, lng: 81.2950 },
  { key: 'c-smriti', name: 'Ritu Saxena', phone: '9200000105', line1: 'Smriti Nagar', city: 'Bhilai', pincode: '490020', lat: 21.2210, lng: 81.3280 },
  { key: 'c-kumhari', name: 'Sanjay Gupta', phone: '9200000106', line1: 'Station Road', city: 'Kumhari', pincode: '490042', lat: 21.2660, lng: 81.5090 },
  { key: 'c-bhilai-sec10', name: 'Kavya Nair', phone: '9200000107', line1: 'Street 5, Sector 10', city: 'Bhilai', pincode: '490006', lat: 21.1960, lng: 81.3700 },
  { key: 'c-durg-sindhiya', name: 'Rahul Jain', phone: '9200000108', line1: 'Sindhiya Nagar', city: 'Durg', pincode: '491001', lat: 21.1850, lng: 81.2700 },
  { key: 'c-risali', name: 'Priya Deshmukh', phone: '9200000109', line1: 'Maitri Kunj, Risali', city: 'Bhilai', pincode: '490006', lat: 21.1800, lng: 81.3580 },
  { key: 'c-raipur-shankar', name: 'Amit Choudhary', phone: '9200000110', line1: 'Shankar Nagar', city: 'Raipur', pincode: '492007', lat: 21.2450, lng: 81.6600 },
];

const emailOf = (key: string) => `${key}@${DOMAIN}`;

async function main() {
  const { env } = await import('../config/env');
  // A real marketplace must never get fictional farmers by accident. A server that only hosts a
  // demo (NODE_ENV=production, but no real users) opts in explicitly with --demo-server.
  if (env.NODE_ENV === 'production' && !process.argv.includes('--demo-server')) {
    throw new Error('seed:region adds fictional demo farmers. On a demo or staging server, run it again with --demo-server. Never on the real marketplace.');
  }
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  await connectDatabase();
  try {
    if (process.argv.includes('--remove')) await remove();
    else if (process.argv.includes('--remove-orders')) await removeOrders();
    else {
      await seed(process.env.DEMO_PASSWORD);
      if (process.argv.includes('--orders')) {
        await seedOrders();
        await new Promise((r) => setTimeout(r, 3000)); // let order notifications finish writing
      }
    }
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
  const products = new Map((await Product.find({}, 'slug type defaultUnit image').lean()).map((p) => [p.slug, p]));
  const today = new Date();
  let madeFarms = 0;
  let madeListings = 0;

  for (const d of FARMS) {
    if (await User.exists({ email: emailOf(d.key) })) continue;
    await auth.register({ name: d.farmer, email: emailOf(d.key), phone: d.phone, password, role: 'farmer' } as never, {}, { skipEmailCode: true });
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
      // Real farmers must upload their own photo; demo farmers use the catalogue picture.
      await inventory.create(userId, { farm: String(farm._id), product: String(p._id), price, unit: p.defaultUnit, quantityAvailable: qty, images: [p.image], ...dates } as never);
      madeListings++;
    }
  }

  let madeCustomers = 0;
  for (const c of CUSTOMERS) {
    if (await User.exists({ email: emailOf(c.key) })) continue;
    await auth.register({ name: c.name, email: emailOf(c.key), phone: c.phone, password, role: 'customer' } as never, {}, { skipEmailCode: true });
    const user = (await User.findOne({ email: emailOf(c.key) }, '_id'))!;
    await Address.create({ user: user._id, name: c.name, phone: c.phone, line1: c.line1, city: c.city, pincode: c.pincode, location: toPoint(c.lng, c.lat), isDefault: true });
    madeCustomers++;
  }

  const { DeliveryPartner } = await import('../models/DeliveryPartner');
  let madePartners = 0;
  for (const d of PARTNERS) {
    if (await User.exists({ email: emailOf(d.key) })) continue;
    await auth.register({ name: d.name, email: emailOf(d.key), phone: d.phone, password, role: 'delivery' } as never, {}, { skipEmailCode: true });
    const user = (await User.findOne({ email: emailOf(d.key) }, '_id'))!;
    await DeliveryPartner.updateOne(
      { user: user._id },
      { $set: { vehicle: d.vehicle, approvedAt: new Date(), lastLocation: toPoint(d.lng, d.lat), baseLocation: toPoint(d.lng, d.lat), baseLabel: 'Demo start', isOnline: false } },
    );
    madePartners++;
  }

  console.log(`Demo region ready: ${madeFarms} new farms with ${madeListings} products, ${madeCustomers} new customers, ${madePartners} new delivery partners (Durg–Bhilai and around)`);
  if (!demoPassword && (madeFarms || madeCustomers)) console.log(`Password for the new demo accounts: ${password}`);
  console.log('Logins: npm run seed:logins (writes .demo-logins.md). Remove everything: npm run seed:region -- --remove');
}

// ─── Demo orders (admin Analytics) ──────────────────────────────────────────

/** Delivery spots for demo orders: [locality, city, pincode, lat, lng, weight]. Busier areas order more. */
const ORDER_SPOTS: [string, string, string, number, number, number][] = [
  ['Sector 6', 'Bhilai', '490006', 21.2085, 81.379, 9],
  ['Sector 10', 'Bhilai', '490006', 21.196, 81.37, 6],
  ['Nehru Nagar', 'Bhilai', '490020', 21.215, 81.345, 8],
  ['Supela', 'Bhilai', '490023', 21.202, 81.355, 7],
  ['Smriti Nagar', 'Bhilai', '490020', 21.221, 81.328, 5],
  ['Risali', 'Bhilai', '490006', 21.177, 81.362, 5],
  ['Civil Lines', 'Durg', '491001', 21.19, 81.285, 7],
  ['Padmanabhpur', 'Durg', '491001', 21.206, 81.295, 5],
  ['Sindhiya Nagar', 'Durg', '491001', 21.185, 81.27, 4],
  ['Station Road', 'Kumhari', '490042', 21.266, 81.509, 3],
  ['Charoda', 'Bhilai', '490025', 21.24, 81.466, 3],
  ['Bhilai-3', 'Bhilai', '490021', 21.226, 81.447, 3],
  ['Shankar Nagar', 'Raipur', '492007', 21.245, 81.66, 4],
  ['Tatibandh', 'Raipur', '492099', 21.2585, 81.585, 3],
];
const ORDER_TARGET = 160;
const ORDER_KEY = 'demo-region-order-';
/** Order hours (India time), weighted towards morning and evening. */
const ORDER_HOURS = [7, 8, 8, 9, 9, 10, 11, 12, 13, 16, 17, 18, 18, 19, 19, 20, 20, 21];
const HOUR = 3_600_000;

/** Small seeded random generator, so reruns make the same data. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function seedOrders() {
  const { User } = await import('../models/User');
  const { Farmer } = await import('../models/Farmer');
  const { Address } = await import('../models/Address');
  const { Inventory } = await import('../models/Inventory');
  const { Order } = await import('../models/Order');
  const { Payment } = await import('../models/Payment');
  const { toPoint } = await import('../models/common');
  const { distanceM } = await import('../core/geo');
  const { placeOrder, quote, transitionGroup } = await import('../services/order/order.service');

  const have = await Order.countDocuments({ idempotencyKey: new RegExp(`^${ORDER_KEY}`) });
  if (have >= ORDER_TARGET) return console.log(`Demo orders already there (${have}).`);
  const customers = await User.find({ email: new RegExp(`@${DOMAIN.replace(/\./g, '\\.')}$`), role: 'customer' }, '_id name phone').sort({ phone: 1 }).lean();
  const farmerIds = (await Farmer.find({ user: { $in: await User.find({ email: new RegExp(`@${DOMAIN.replace(/\./g, '\\.')}$`), role: 'farmer' }).distinct('_id') } }, '_id').lean()).map((f) => f._id);
  const listings = await Inventory.find({ farmer: { $in: farmerIds }, isActive: true, quantityAvailable: { $gte: 6 } }, '_id farmLocation minOrderQty').lean();
  if (!customers.length || !listings.length) return console.log('Run the region seed first (no demo customers or listings).');

  const rand = seeded(20261202 + have);
  const totalWeight = ORDER_SPOTS.reduce((a, x) => a + x[5], 0);
  const pickSpot = () => {
    let r = rand() * totalWeight;
    for (const spot of ORDER_SPOTS) if ((r -= spot[5]) < 0) return spot;
    return ORDER_SPOTS[0]!;
  };
  const addressCache = new Map<string, string>();
  const now = Date.now();
  const tally: Record<string, number> = {};
  let made = 0;

  // Keys continue after the highest one already used, so a rerun only tops up.
  const used = (await Order.find({ idempotencyKey: new RegExp(`^${ORDER_KEY}`) }, 'idempotencyKey').lean()).map((o) => Number(o.idempotencyKey.slice(ORDER_KEY.length)) || 0);
  let key = used.length ? Math.max(...used) + 1 : 0;
  for (let tries = 0; have + made < ORDER_TARGET && tries < ORDER_TARGET * 3; tries++) {
    const i = key++;
    const cust = customers[i % customers.length]!;
    const [locality, city, pincode, lat0, lng0] = pickSpot();
    // A few houses per locality (jittered ~300 m), each a saved address of this customer.
    const house = Math.floor(rand() * 3);
    const at = { lat: lat0 + (house - 1) * 0.003, lng: lng0 + ((house * 7) % 3 - 1) * 0.003 };
    const addrKey = `${cust._id}:${locality}:${house}`;
    let addressId = addressCache.get(addrKey);
    if (!addressId) {
      const existing = await Address.findOne({ user: cust._id, line1: `House ${house + 1}, ${locality}` }, '_id').lean();
      addressId = String(
        existing?._id ??
          (await Address.create({ user: cust._id, name: cust.name, phone: cust.phone, line1: `House ${house + 1}, ${locality}`, city, pincode, location: toPoint(at.lng, at.lat) }))._id,
      );
      addressCache.set(addrKey, addressId);
    }

    // 1–3 products from farms that deliver here.
    const near = listings.filter((l) => distanceM(at, { lng: l.farmLocation.coordinates[0], lat: l.farmLocation.coordinates[1] }) <= 12_000);
    if (!near.length) continue;
    const want = 1 + Math.floor(rand() * 3);
    const chosen = new Set<string>();
    while (chosen.size < Math.min(want, near.length)) chosen.add(String(near[Math.floor(rand() * near.length)]!._id));
    const candidates = [...chosen].map((id) => ({ listing: id, quantity: 1 + Math.floor(rand() * 2) }));
    const check = await quote(candidates, at);
    const bad = new Set(check.issues.map((x) => x.listing));
    const items = candidates.filter((c) => !bad.has(c.listing));
    if (!items.length) continue;
    const q = await quote(items, at);
    if (q.issues.length) continue;
    const { order, replayed } = await placeOrder(String(cust._id), `${ORDER_KEY}${i}`, { items, addressId, paymentMethod: 'cod', expectedTotal: q.grandTotal });
    if (replayed) continue;

    // When: mostly recent days, at shopping hours (India time).
    const daysAgo = Math.floor(Math.pow(rand(), 1.35) * 60);
    const hour = ORDER_HOURS[Math.floor(rand() * ORDER_HOURS.length)]!;
    const day = new Date(now + 330 * 60_000 - daysAgo * 86_400_000);
    let placedAt = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, Math.floor(rand() * 60)) - 330 * 60_000;
    if (placedAt > now - HOUR) placedAt = now - (1 + Math.floor(rand() * 5)) * HOUR; // today: a few hours ago

    // What happened: old orders mostly delivered; today's still open.
    const old = now - placedAt > 30 * HOUR;
    const r = rand();
    const outcome = old ? (r < 0.86 ? 'delivered' : r < 0.93 ? 'rejected' : 'cancelled') : r < 0.4 ? 'pending' : r < 0.75 ? 'accepted' : 'packed';
    const path: Record<string, ('accepted' | 'packed' | 'out_for_delivery' | 'delivered' | 'rejected')[]> = {
      delivered: ['accepted', 'packed', 'out_for_delivery', 'delivered'],
      rejected: ['rejected'],
      accepted: ['accepted'],
      packed: ['accepted', 'packed'],
      pending: [],
      cancelled: [],
    };
    for (const g of order.groups) {
      const gid = String(g._id);
      if (outcome === 'cancelled') {
        await transitionGroup(String(order._id), gid, 'cancelled', { actor: 'customer', customerId: String(cust._id), note: 'Ordered by mistake' });
        continue;
      }
      for (const step of path[outcome]!) {
        await transitionGroup(String(order._id), gid, step, {
          actor: 'farmer',
          note: step === 'rejected' ? 'Not enough stock today' : undefined,
          code: step === 'delivered' ? g.handoverCode : undefined,
          deliveryDate: step === 'accepted' ? new Date(placedAt + 20 * HOUR) : undefined,
        });
      }
    }

    // Move the order and its steps back to when it "happened": accepted 0.5–6 h after placing,
    // delivered 6–30 h after, never later than now.
    const fresh = (await Order.findById(order._id).lean())!;
    const acceptAfter = (0.5 + rand() * 5.5) * HOUR;
    const deliverAfter = (6 + rand() * 24) * HOUR;
    const stepAt = (status: string, k: number) =>
      Math.min(
        now - 60_000,
        placedAt + (status === 'pending' ? 0 : status === 'accepted' || status === 'rejected' || status === 'cancelled' ? acceptAfter : status === 'packed' ? acceptAfter + HOUR : status === 'out_for_delivery' ? deliverAfter - 2 * HOUR : deliverAfter) + k * 1000,
      );
    const groups = fresh.groups.map((g) => ({
      ...g,
      acceptBy: new Date(placedAt + 24 * HOUR),
      history: g.history.map((h: { status: string; at: Date }, k: number) => ({ ...h, at: new Date(stepAt(h.status, k)) })),
    }));
    const d = new Date(placedAt + 330 * 60_000);
    const ymd = `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    const last = Math.max(placedAt, ...groups.flatMap((g) => g.history.map((h: { at: Date }) => h.at.getTime())));
    await Order.collection.updateOne(
      { _id: order._id },
      { $set: { groups, orderNumber: fresh.orderNumber.replace(/^KS\d{6}/, `KS${ymd}`), createdAt: new Date(placedAt), updatedAt: new Date(last) } },
    );
    await Payment.collection.updateMany({ order: order._id }, { $set: { createdAt: new Date(placedAt), updatedAt: new Date(last) } });
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    made++;
  }
  console.log(`Demo orders: ${made} added (${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')}).`);
}

/** Deletes the demo orders made by --orders (open ones give their reserved stock back). */
async function removeOrders() {
  const { Order } = await import('../models/Order');
  const { Payment } = await import('../models/Payment');
  const { Delivery } = await import('../models/Delivery');
  const { fixReservationDrift } = await import('../services/order/reservation-audit.service');
  const ids = (await Order.find({ idempotencyKey: new RegExp(`^${ORDER_KEY}`) }, '_id').lean()).map((o) => o._id);
  await Payment.deleteMany({ order: { $in: ids } });
  await Delivery.deleteMany({ order: { $in: ids } });
  const { deletedCount } = await Order.deleteMany({ _id: { $in: ids } });
  const fixed = await fixReservationDrift();
  console.log(`Demo orders removed: ${deletedCount} (reserved stock corrected on ${fixed.fixed} listings).`);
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
    partners: (await (await import('../models/DeliveryPartner')).DeliveryPartner.deleteMany({ user: { $in: users } })).deletedCount,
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
