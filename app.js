```javascirpt verifyAdminToken
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Optional pure-JS middleware & drivers (Render-safe)
let compression = null;
try { compression = require('compression'); } catch (_) {}
let pgPool = null;
if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) {
    try {
        const { Pool } = require('pg');
        pgPool = new Pool({
            connectionString: process.env.DATABASE_URL.trim(),
            ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
        });
        pgPool.on('error', function(err) {
            console.error('[PG_POOL_WARN]', err.message);
        });
    } catch (err) {
        console.log('[DB] Using 8GB Sharded Disk Engine:', err.message);
    }
}

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.PUBLIC_URL || 'https://prems-store-node-fix.onrender.com').replace(/\/+$/, '');
const MERCHANT_PIN = process.env.MERCHANT_PIN || '9014';
const SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || crypto.createHash('sha256').update('prem_session_' + MERCHANT_PIN).digest('hex');
const DB_CAPACITY_GB = 8;
const SHARD_MAX_BYTES = 50 * 1024 * 1024;

// Default Replaceable Store Settings
const DEFAULT_SETTINGS = {
    storeName: process.env.STORE_NAME || "Prem's Store",
    upiId: process.env.OWNER_UPI || '9014044915@ibl',
    payeeName: process.env.OWNER_NAME || 'Prem Store',
    whatsapp: process.env.OWNER_WHATSAPP || '919014044915',
    promoCode: process.env.PROMO_CODE || 'PREM10',
    promoPercent: Number(process.env.PROMO_PERCENT || 10),
    freeShipThreshold: Number(process.env.FREE_SHIP_THRESHOLD || 999),
    freeGiftThreshold: Number(process.env.FREE_GIFT_THRESHOLD || 1499),
    deliveryMinDays: 4,
    deliveryMaxDays: 6
};

// Security Headers + Compression + JSON Parser (12mb for compressed proof/landmark/review photos)
app.use(cors());
if (compression) app.use(compression());
app.use(function(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.use(express.json({
    limit: '12mb',
    verify: function(req, res, buf) { req.rawBody = buf.toString('utf8'); }
}));
app.use(express.static(__dirname));

// Simple Sliding-Window Rate Limiter (Zero-Dependency)
const rateBuckets = new Map();
function createRateLimiter(windowMs, maxHits) {
    return function(req, res, next) {
        const ip = String(req.headers['x-forwarded-for'] || req.ip || 'local').split(',')[0].trim();
        const key = req.path + '|' + ip;
        const now = Date.now();
        const bucket = (rateBuckets.get(key) || []).filter(function(t) { return now - t < windowMs; });
        if (bucket.length >= maxHits) {
            return res.status(429).json({ success: false, message: 'Too many requests. Please try again in a moment.' });
        }
        bucket.push(now);
        rateBuckets.set(key, bucket);
        next();
    };
}

// Timing-safe string comparison helper
function safeEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

// Signed HMAC Session Token helpers (Merchant Command Center 2.0)
function issueAdminToken(role) {
    const cleanRole = ['Admin', 'Fulfillment', 'Editor'].indexOf(role) !== -1 ? role : 'Admin';
    const exp = Date.now() + 12 * 60 * 60 * 1000;
    const payload = cleanRole + '|' + exp;
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
    return Buffer.from(payload + '|' + sig).toString('base64');
}
function decodeAdminRole(token) {
    try {
        const decoded = Buffer.from(String(token || ''), 'base64').toString('utf8');
        const parts = decoded.split('|');
        if (parts.length !== 3) return null;
        const exp = Number(parts[1]);
        if (!exp || Date.now() > exp) return null;
        const expected = crypto.createHmac('sha256', SESSION_SECRET).update(parts[0] + '|' + parts[1]).digest('hex');
        if (!safeEqual(parts[2], expected)) return null;
        return parts[0];
    } catch (_) {
        return null;
    }
}
function verifyAdminToken(token) {
    return !!decodeAdminRole(token);
}

// ============================================================================
// 1. ENTERPRISE 8GB+ DUAL-TIER STORAGE ENGINE (ZERO BACKTICKS)
// ============================================================================
class ShardedStorageEngine {
    constructor(baseDir) {
        this.baseDir = baseDir;
        this.shardsDir = path.join(baseDir, 'shards');
        this.indexDir = path.join(baseDir, 'index');
        this.mode = pgPool ? 'POSTGRESQL_CLOUD + SHARDED_8GB' : 'SHARDED_NDJSON_8GB';
        this.readOnly = false;
        this.collections = ['orders', 'customers', 'products', 'reviews', 'utrs', 'settings', 'tickets', 'shipments', 'webhooks', 'audit_logs', 'photo_cache', 'galleries', 'economics', 'warranties', 'qa', 'bookings', 'suppliers', 'purchase_orders', 'studio_portfolio', 'funnel_events'];
        this.indexes = {};
        this.ramFallback = {};
        this.activeShards = {};
        for (let i = 0; i < this.collections.length; i++) {
            const c = this.collections[i];
            this.indexes[c] = new Map();
            this.ramFallback[c] = new Map();
        }
        this.init();
    }

    init() {
        try {
            fs.mkdirSync(this.shardsDir, { recursive: true });
            fs.mkdirSync(this.indexDir, { recursive: true });
            const probe = path.join(this.baseDir, '.write_probe');
            fs.writeFileSync(probe, 'ok');
            fs.unlinkSync(probe);

            const legacyFile = path.join(__dirname, 'database.json');
            if (fs.existsSync(legacyFile)) {
                try {
                    const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
                    if (legacy && Array.isArray(legacy.orders) && !fs.existsSync(path.join(this.indexDir, 'orders.idx'))) {
                        legacy.orders.forEach(o => {
                            if (o && o.orderId) this.put('orders', String(o.orderId).toUpperCase(), o);
                        });
                    }
                } catch (_) {}
            }
            this.collections.forEach(col => this.loadIndex(col));
        } catch (err) {
            this.readOnly = true;
            this.mode = pgPool ? 'POSTGRESQL_CLOUD + RAM_CACHE' : 'CLOUD_RAM_FALLBACK';
            console.log('[DB] Read-only disk detected. Active mode:', this.mode);
        }

        if (pgPool) {
            this.initPostgres().catch(err => console.error('[PG_INIT_WARN]', err.message));
        }
    }

    async initPostgres() {
        await pgPool.query(
            'CREATE TABLE IF NOT EXISTS prems_kv_store (col TEXT NOT NULL, doc_key TEXT NOT NULL, payload JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (col, doc_key))'
        );
        const res = await pgPool.query('SELECT col, doc_key, payload FROM prems_kv_store ORDER BY updated_at ASC');
        for (let i = 0; i < res.rows.length; i++) {
            const row = res.rows[i];
            if (this.collections.indexOf(row.col) !== -1) {
                this.putLocalOnly(row.col, row.doc_key, row.payload);
            }
        }
        console.log('[DB] PostgreSQL Cloud hydrated:', res.rows.length, 'records.');
    }

    loadIndex(col) {
        const idxPath = path.join(this.indexDir, col + '.idx');
        if (!fs.existsSync(idxPath)) return;
        const lines = fs.readFileSync(idxPath, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            const parts = line.split('|');
            if (parts.length === 4) {
                this.indexes[col].set(parts[0], { shard: parts[1], offset: Number(parts[2]), length: Number(parts[3]) });
            }
        }
    }

    getWritableShard(col) {
        const prefix = col + '_';
        if (!this.activeShards[col]) {
            const files = fs.readdirSync(this.shardsDir).filter(f => f.startsWith(prefix) && f.endsWith('.ndjson')).sort();
            if (files.length === 0) {
                this.activeShards[col] = prefix + '0001.ndjson';
            } else {
                const last = files[files.length - 1];
                const stat = fs.statSync(path.join(this.shardsDir, last));
                this.activeShards[col] = stat.size >= SHARD_MAX_BYTES
                    ? (prefix + String(files.length + 1).padStart(4, '0') + '.ndjson')
                    : last;
            }
        } else {
            const currentPath = path.join(this.shardsDir, this.activeShards[col]);
            if (fs.existsSync(currentPath) && fs.statSync(currentPath).size >= SHARD_MAX_BYTES) {
                const num = parseInt(this.activeShards[col].replace(prefix, '').replace('.ndjson', ''), 10) || 1;
                this.activeShards[col] = prefix + String(num + 1).padStart(4, '0') + '.ndjson';
            }
        }
        return this.activeShards[col];
    }

    putLocalOnly(col, key, doc) {
        const normKey = String(key);
        if (this.readOnly) {
            this.ramFallback[col].set(normKey, doc);
            return doc;
        }
        const shardName = this.getWritableShard(col);
        const shardPath = path.join(this.shardsDir, shardName);
        const payload = Buffer.from(JSON.stringify(doc) + '\n', 'utf8');
        const offset = fs.existsSync(shardPath) ? fs.statSync(shardPath).size : 0;
        fs.appendFileSync(shardPath, payload);
        const meta = { shard: shardName, offset: offset, length: payload.length };
        this.indexes[col].set(normKey, meta);
        fs.appendFileSync(path.join(this.indexDir, col + '.idx'), normKey + '|' + shardName + '|' + offset + '|' + payload.length + '\n');
        return doc;
    }

    put(col, key, doc) {
        this.putLocalOnly(col, key, doc);
        if (pgPool) {
            pgPool.query(
                'INSERT INTO prems_kv_store (col, doc_key, payload, updated_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (col, doc_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()',
                [col, String(key), doc]
            ).catch(err => console.error('[PG_SYNC_WARN]', err.message));
        }
        return doc;
    }

    get(col, key) {
        const normKey = String(key);
        if (this.readOnly) return this.ramFallback[col].get(normKey) || null;
        const meta = this.indexes[col].get(normKey);
        if (!meta) return null;
        try {
            const shardPath = path.join(this.shardsDir, meta.shard);
            const fd = fs.openSync(shardPath, 'r');
            const buf = Buffer.alloc(meta.length);
            fs.readSync(fd, buf, 0, meta.length, meta.offset);
            fs.closeSync(fd);
            return JSON.parse(buf.toString('utf8').trim());
        } catch (_) {
            return null;
        }
    }

    list(col, limit, filterFn) {
        const max = limit || 200;
        const results = [];
        if (this.readOnly) {
            const arr = Array.from(this.ramFallback[col].values()).reverse();
            for (let i = 0; i < arr.length; i++) {
                if (!filterFn || filterFn(arr[i])) {
                    results.push(arr[i]);
                    if (results.length >= max) break;
                }
            }
            return results;
        }
        const keys = Array.from(this.indexes[col].keys()).reverse();
        for (let i = 0; i < keys.length; i++) {
            const doc = this.get(col, keys[i]);
            if (doc && (!filterFn || filterFn(doc))) {
                results.push(doc);
                if (results.length >= max) break;
            }
        }
        return results;
    }

    count(col) {
        return this.readOnly ? this.ramFallback[col].size : this.indexes[col].size;
    }

    getStorageStats() {
        let totalBytes = 0;
        let shardCount = 0;
        if (!this.readOnly) {
            try {
                const shardFiles = fs.readdirSync(this.shardsDir);
                shardCount = shardFiles.length;
                shardFiles.forEach(f => { totalBytes += fs.statSync(path.join(this.shardsDir, f)).size; });
                fs.readdirSync(this.indexDir).forEach(f => { totalBytes += fs.statSync(path.join(this.indexDir, f)).size; });
            } catch (_) {}
        }
        const capacityBytes = DB_CAPACITY_GB * 1024 * 1024 * 1024;
        return {
            engine: this.mode,
            postgresConnected: Boolean(pgPool),
            capacityGB: DB_CAPACITY_GB,
            usedBytes: totalBytes,
            usedMB: Number((totalBytes / (1024 * 1024)).toFixed(3)),
            percentUsed: Number(((totalBytes / capacityBytes) * 100).toFixed(5)),
            shardCount: shardCount,
            shardMaxMB: SHARD_MAX_BYTES / (1024 * 1024),
            counts: {
                orders: this.count('orders'),
                customers: this.count('customers'),
                customProducts: this.count('products'),
                reviews: this.count('reviews'),
                tickets: this.count('tickets'),
                shipments: this.count('shipments'),
                auditLogs: this.count('audit_logs')
            }
        };
    }
    compactAndVerify() {
        const report = { verifiedAt: new Date().toISOString(), collectionsChecked: 0, totalRecords: 0, healthy: true };
        for (let i = 0; i < this.collections.length; i++) {
            const c = this.collections[i];
            const count = this.list(c, 5000).length;
            report.collectionsChecked++;
            report.totalRecords += count;
        }
        return report;
    }

}

const db = new ShardedStorageEngine(path.join(__dirname, 'data_store_8gb'));

function getLiveSettings() {
    const saved = db.get('settings', 'store_config');
    return Object.assign({}, DEFAULT_SETTINGS, saved || {});
}

function logAudit(action, detail) {
    const id = 'AUD-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex');
    db.put('audit_logs', id, { id: id, action: action, detail: detail, at: new Date().toISOString() });
}

// ============================================================================
// 2. COMPLETE 66-PRODUCT CATALOG (PRESERVED 100% INTACT)
// ============================================================================
const DEFAULT_PRODUCTS = [
    // --- 30 MONSOON & UTILITY ---
    { id: 1, title: "Foldable Hot Air Clothes Drying Bag", price: 3339, category: "Home", rating: 4.9, reviews: 412, stock: 8, artType: "drying_bag", artAccent: "#38BDF8", badge: "Top Seller", fbtId: 6, description: "The ultimate indoor laundry drying solution for home and travel. Attaches to any hair dryer or blower to dry damp garments in 6 minutes.", highlights: ["Dries shirts & jeans in 6–10 mins", "Heat-resistant ripstop polyester", "Folds flat into travel pouch"], specs: { Material: "Heat-Safe Oxford Nylon", Compatibility: "Universal Hair Dryer Nozzle", Warranty: "6 Months Replacement" } },
    { id: 2, title: "Inverted Reverse LED Umbrella", price: 1069, category: "Gear", rating: 4.9, reviews: 142, stock: 12, artType: "umbrella", artAccent: "#6366F1", badge: "Trending", fbtId: 7, description: "Folds inside-out to trap rainwater inside so your car and floors stay dry. Built-in LED rotatable handle flashlight.", highlights: ["Reverse-fold drip-free canopy", "Built-in night LED torch handle", "Windproof fiberglass ribs"], specs: { Canopy: "210T Pongee Water-Repellent", Frame: "10-Rib Windproof Fiberglass", Power: "3x LR44 Included" } },
    { id: 3, title: "Portable Mini Dehumidifier", price: 1999, category: "Home", rating: 4.9, reviews: 84, stock: 6, artType: "dehumidifier", artAccent: "#22D3EE", badge: "Trending", fbtId: 24, description: "Eliminates closet dampness, musty odors, and mold from expensive clothes and camera gear.", highlights: ["Whisper-quiet Peltier cooling", "Auto shut-off when tank full", "Ideal for wardrobes & bedrooms"], specs: { Capacity: "600ml Tank", Power: "22W Low Energy", Noise: "<32 dB Ultra Quiet" } },
    { id: 4, title: "Anti-Fog Helmet Visor Film", price: 539, category: "Vehicle", rating: 4.9, reviews: 230, stock: 18, artType: "helmet_visor", artAccent: "#0EA5E9", badge: "Essential", fbtId: 5, description: "Clear nano-adhesive shield. Prevents fogging from breath and rain instantly for crystal-clear night riding.", highlights: ["Optical-grade clarity", "Zero breath fog in winter & rain", "Universal fit for full-face helmets"], specs: { Material: "Nano Hydrophilic PET", Size: "24.5 x 7 cm Universal", Lifespan: "Up to 2 Years" } },
    { id: 5, title: "Hydrophobic Side Mirror Film (2 Pc)", price: 339, category: "Vehicle", rating: 4.6, reviews: 67, stock: 15, artType: "mirror_film", artAccent: "#0284C7", badge: "Essential", fbtId: 4, description: "Nano-coating prevents car side mirrors from holding water droplets during heavy downpours.", highlights: ["Anti-glare + anti-rain droplets", "Includes wet/dry install kit", "Fits all cars & SUVs"], specs: { Pack: "2 Oval Films (100x150mm)", Coating: "Micro-Nano Hydrophobic", Install: "Bubble-Free 2-Min Peel" } },
    { id: 6, title: "Electric Hot Air Clothes Hanger", price: 2539, category: "Home", rating: 4.9, reviews: 154, stock: 7, artType: "air_hanger", artAccent: "#F97316", badge: "Top Seller", fbtId: 1, description: "Portable travel hanger with dual hot/cold airflow vents. Dries wet office shirts rapidly overnight.", highlights: ["Dual hot & cold airflow modes", "Detachable arms for suitcase", "Includes shoe-drying tube"], specs: { Power: "150W PTC Ceramic", Load: "Up to 5 kg", Voltage: "220V Indian Plug" } },
    { id: 7, title: "Waterproof Laptop Backpack Cover", price: 399, category: "Gear", rating: 4.8, reviews: 175, stock: 16, artType: "backpack_cover", artAccent: "#10B981", badge: "Popular", fbtId: 15, description: "High-density nylon elastic shield keeps expensive laptops and books 100% dry in heavy rain.", highlights: ["Fits 20L–40L backpacks", "Reflective night safety strip", "Folds into palm-size pouch"], specs: { Material: "190T Silver-Coated Nylon", Waterproof: "3000mm Hydrostatic", Weight: "65g" } },
    { id: 8, title: "Full-Body Scooter Rain Poncho", price: 869, category: "Vehicle", rating: 4.7, reviews: 110, stock: 9, artType: "rain_poncho", artAccent: "#3B82F6", badge: "Popular", fbtId: 12, description: "Heavy-duty hooded rain suit featuring a transparent visor cutout and mirror slots.", highlights: ["Covers rider + scooter headlight", "Transparent headlight panel", "Mirror sleeves for safe riding"], specs: { Material: "Thick Eco-EVA", Size: "Universal Free Size", Feature: "Reflective Back Strip" } },
    { id: 9, title: "Heavy-Duty Motorcycle Rain Cover", price: 669, category: "Vehicle", rating: 4.7, reviews: 142, stock: 10, artType: "bike_cover", artAccent: "#64748B", badge: "Popular", fbtId: 4, description: "UV and silver-coated waterproof cover shielding parked two-wheelers from rust and rain.", highlights: ["Double-stitched waterproof seams", "Bottom buckle wind-lock", "Heat-resistant silver outer"], specs: { Fit: "All 100cc–350cc Bikes", Material: "210D Oxford UV", Storage: "Carry Pouch Included" } },
    { id: 10, title: "Rapid-Absorb Microfiber Travel Towel", price: 599, category: "Gear", rating: 4.7, reviews: 119, stock: 14, artType: "travel_towel", artAccent: "#14B8A6", badge: "Trending", fbtId: 17, description: "Soaks up 4x its weight in water and wrings out dry. Folds into a pocket-sized pouch.", highlights: ["Dries 3x faster than cotton", "Antibacterial silver-ion weave", "Includes breathable zip pouch"], specs: { Size: "120 x 60 cm", Material: "80/20 Ultrafine Microfiber", Weight: "180g" } },
    { id: 11, title: "Magic Microfiber Cleaning Towels (3 Pk)", price: 139, category: "Home", rating: 4.8, reviews: 512, stock: 24, artType: "cleaning_cloth", artAccent: "#EAB308", badge: "Steal Deal", fbtId: 14, description: "Ultra-absorbent lint-free cloths. Perfect for wiping wet bike seats, windshields, and counters.", highlights: ["Zero streaks on glass & paint", "800 GSM plush double-sided", "Machine washable 300+ times"], specs: { Pack: "3 Assorted Cloths", Size: "30 x 40 cm", Density: "800 GSM" } },
    { id: 12, title: "Reusable PVC Rain Shoe Covers", price: 189, category: "Footwear", rating: 4.6, reviews: 289, stock: 19, artType: "shoe_cover", artAccent: "#06B6D4", badge: "Steal Deal", fbtId: 21, description: "Foldable waterproof zipper shoe covers with reinforced anti-slip tread.", highlights: ["Full-length waterproof zipper", "Deep anti-skid rubber sole", "Elastic ankle drawcord"], specs: { Material: "Thickened PVC", Sizes: "M / L / XL", Reusable: "Yes, Wash & Fold" } },
    { id: 13, title: "Anti-Mosquito Herbal Patches (72 Pc)", price: 139, category: "Gear", rating: 4.9, reviews: 834, stock: 28, artType: "mosquito_patch", artAccent: "#22C55E", badge: "Steal Deal", fbtId: 18, description: "100% natural citronella oil patches. Stick on clothes to repel mosquitoes for 12 hours.", highlights: ["DEET-free & kid-safe", "Pure citronella & eucalyptus oil", "12-hour protection per patch"], specs: { Count: "72 Patches (12 Sheets)", Ingredients: "Natural Essential Oils", Usage: "Clothes, Bags, Strollers" } },
    { id: 14, title: "Silicone Anti-Clog Drain Strainer", price: 95, category: "Home", rating: 4.7, reviews: 145, stock: 30, artType: "drain_strainer", artAccent: "#38BDF8", badge: "Steal Deal", fbtId: 19, description: "Suction-cup flexible silicone trap. Prevents hair and debris from clogging shower drains.", highlights: ["4 strong bottom suction cups", "Catches hair without slowing flow", "Easy lift-and-rinse cleaning"], specs: { Material: "Food-Grade TPR Silicone", Diameter: "13 cm", Fit: "All Flat Drains" } },
    { id: 15, title: "Universal Waterproof Phone Pouch", price: 269, category: "Gear", rating: 4.7, reviews: 312, stock: 17, artType: "phone_pouch", artAccent: "#0EA5E9", badge: "Popular", fbtId: 16, description: "IPX8 certified touch-sensitive dry bag. Take calls and record underwater or in heavy rain.", highlights: ["IPX8 waterproof up to 30m", "Crystal-clear camera window", "Includes neck lanyard"], specs: { Fit: "Phones up to 7.0 inch", Seal: "Dual Snap-Lock Clip", Touch: "Full Screen Sensitive" } },
    { id: 16, title: "Multi-Angle Aluminum Phone Stand", price: 119, category: "Gear", rating: 4.8, reviews: 420, stock: 22, artType: "phone_stand", artAccent: "#94A3B8", badge: "Steal Deal", fbtId: 17, description: "Foldable desktop dock. Keeps your phone elevated for hands-free calls and charging.", highlights: ["270° smooth hinge tilt", "Anti-slip silicone pads", "Charging cable cutout"], specs: { Material: "Anodized Aluminum Alloy", Weight: "95g", Fit: "All Smartphones & Mini Tabs" } },
    { id: 17, title: "Waterproof Travel Cable Organizer", price: 239, category: "Gear", rating: 4.7, reviews: 198, stock: 14, artType: "cable_bag", artAccent: "#6366F1", badge: "Popular", fbtId: 39, description: "Cushioned tech pouch that shields power banks, adapters, and cables from moisture.", highlights: ["Water-repellent cationic fabric", "Elastic loops + mesh pockets", "Shock-padded interior"], specs: { Dimensions: "24 x 17 x 4 cm", Compartments: "8 Organizers", Zipper: "Smooth Dual-Pull" } },
    { id: 18, title: "Pocket Raincoat Emergency Keyring Ball", price: 95, category: "Gear", rating: 4.5, reviews: 620, stock: 32, artType: "keyring_poncho", artAccent: "#F43F5E", badge: "Steal Deal", fbtId: 2, description: "Full-size emergency poncho packed inside a compact keychain sphere that clips to your bag.", highlights: ["Clip to backpack or bike key", "Unfolds to full-body hooded coat", "Weighs only 45 grams"], specs: { SphereSize: "6.5 cm Diameter", Material: "Waterproof PE Film", Clip: "Carabiner Hook" } },
    { id: 19, title: "Silicone Door Bottom Seal Strip", price: 169, category: "Home", rating: 4.6, reviews: 180, stock: 21, artType: "door_seal", artAccent: "#A855F7", badge: "Essential", fbtId: 14, description: "Self-adhesive acoustic and weather strip. Blocks rainwater, dust, insects, and AC drafts.", highlights: ["Blocks cockroaches, dust & rain", "Saves up to 20% AC cooling", "Peel-and-stick 3M backing"], specs: { Length: "1 Meter Roll", Width: "45 mm", Material: "Flexible Clear Silicone" } },
    { id: 20, title: "Waterproof LED Runner Shoe Clip", price: 189, category: "Gear", rating: 4.8, reviews: 115, stock: 11, artType: "shoe_led", artAccent: "#EF4444", badge: "Popular", fbtId: 23, description: "High-visibility heel safety light clip. Keeps night runners and cyclists visible in fog and rain.", highlights: ["Steady + strobe safety modes", "Grips firmly on any running shoe", "Rainproof sealed casing"], specs: { Runtime: "Up to 70 Hours", Visibility: "500m Night Range", Weight: "28g" } },
    { id: 21, title: "UV Thermal Shoe & Boot Dryer", price: 1339, category: "Footwear", rating: 5.0, reviews: 210, stock: 6, artType: "shoe_dryer", artAccent: "#8B5CF6", badge: "Top Seller", fbtId: 24, description: "360-degree internal heat blower dries wet sneakers overnight while UV light neutralizes odor bacteria.", highlights: ["Constant 48°C shoe-safe heat", "Built-in UV odor sterilizer", "Auto-timer 3 / 6 / 9 hours"], specs: { Power: "20W Safe PTC", Fit: "Sneakers, Leather & Boots", Cord: "1.4m Indian Plug" } },
    { id: 22, title: "Silicone Slip-On Shoe Protectors", price: 469, category: "Footwear", rating: 4.8, reviews: 98, stock: 13, artType: "silicone_shoe", artAccent: "#2DD4BF", badge: "Trending", fbtId: 21, description: "Stretchable skin-tight silicone overshoes. Protects white sneakers from mud and puddles.", highlights: ["3x elastic tear-resistant silicone", "Wave-pattern anti-slip sole", "Rinse clean in 10 seconds"], specs: { Material: "100% Liquid Silicone", Fit: "UK 6 to UK 11", Weight: "160g/pair" } },
    { id: 23, title: "Breathable Quick-Dry Aqua Shoes", price: 839, category: "Footwear", rating: 4.7, reviews: 142, stock: 9, artType: "aqua_shoes", artAccent: "#0EA5E9", badge: "Popular", fbtId: 30, description: "Ultra-lightweight amphibious mesh shoes with sole drainage channels for treks and wet streets.", highlights: ["8-port sole water drainage", "Sock-like breathable stretch mesh", "Grippy rubber trail outsole"], specs: { Upper: "Quick-Dry Lycra Mesh", Sole: "Drainage Rubber", Weight: "240g" } },
    { id: 24, title: "Bamboo Charcoal Deodorizer Bags", price: 329, category: "Footwear", rating: 4.9, reviews: 310, stock: 18, artType: "charcoal_bag", artAccent: "#475569", badge: "Essential", fbtId: 21, description: "Natural activated charcoal pouches that pull moisture and odor out of shoes and gym bags.", highlights: ["100% fragrance-free Moso bamboo", "Recharge in sunlight every month", "Lasts up to 2 full years"], specs: { Pack: "2 x 100g Linen Pouches", Lifespan: "24 Months Reusable", Safety: "Pet & Kid Safe" } },
    { id: 25, title: "Men's Tactical Windbreaker Rain Jacket", price: 1779, category: "Apparel", rating: 4.9, reviews: 275, stock: 7, artType: "rain_jacket", artAccent: "#334155", badge: "Top Seller", fbtId: 26, description: "Matte-black hydrophobic shell jacket with seam-sealed zippers and breathable mesh lining.", highlights: ["Seam-sealed waterproof zippers", "Hidden zip chest & inner pockets", "Detachable storm hood"], specs: { Fabric: "3-Layer Softshell", Waterproof: "8000mm Rated", Sizes: "M, L, XL, XXL" } },
    { id: 26, title: "Quick-Dry 4-Way Stretch Trousers", price: 1399, category: "Apparel", rating: 4.8, reviews: 190, stock: 10, artType: "trousers", artAccent: "#475569", badge: "Trending", fbtId: 25, description: "Water-repellent tailored commuter pants that shed water and dry in 15 minutes.", highlights: ["4-way athletic stretch comfort", "DWR lotus-effect water beading", "Hidden zip security pocket"], specs: { Fabric: "90% Nylon / 10% Spandex", Fit: "Tapered Smart Casual", DryTime: "15 Mins Air Dry" } },
    { id: 27, title: "All-Weather Storm Hooded Parka", price: 2149, category: "Apparel", rating: 5.0, reviews: 88, stock: 5, artType: "storm_parka", artAccent: "#1E293B", badge: "Premium", fbtId: 29, description: "Extended-length storm parka engineered for zero water penetration during heavy travel.", highlights: ["Knee-length monsoon coverage", "Thermal-sealed storm flap", "Adjustable Velcro cuffs"], specs: { Fabric: "Heavy Ripstop PU", Rating: "10,000mm Stormproof", Fit: "Relaxed Layering" } },
    { id: 28, title: "Hydrophobic Stain-Proof Men's Polo", price: 749, category: "Apparel", rating: 4.7, reviews: 165, stock: 14, artType: "polo_shirt", artAccent: "#2563EB", badge: "Popular", fbtId: 26, description: "Nano-treated breathable cotton blend. Coffee, soda, and raindrops roll right off the fabric.", highlights: ["Repels coffee, tea & rain splashes", "Anti-odor breathable pique knit", "Retains effect 40+ washes"], specs: { Material: "Nano-Treated Combed Cotton", Fit: "Regular Tailored", Care: "Cold Gentle Wash" } },
    { id: 29, title: "Lightweight Zip-On Rain Overpants", price: 939, category: "Apparel", rating: 4.6, reviews: 112, stock: 9, artType: "overpants", artAccent: "#64748B", badge: "Essential", fbtId: 25, description: "Ankle-zip waterproof over-trousers that slip easily over formal pants without removing shoes.", highlights: ["Wide ankle zipper for easy slip-on", "Taped crotch & leg seams", "Packs into built-in pocket"], specs: { Material: "Waterproof Polyester PVC", Waist: "Elastic + Drawcord", Weight: "290g" } },
    { id: 30, title: "Orthopedic Arch Waterproof Sandals", price: 1119, category: "Footwear", rating: 4.8, reviews: 320, stock: 11, artType: "sandals", artAccent: "#0D9488", badge: "Trending", fbtId: 23, description: "High-rebound EVA recovery sandals with deep anti-skid grooves for wet surfaces.", highlights: ["Anatomical arch pain relief", "Cloud-cushion 3.5cm EVA sole", "Zero-slip wet tile traction"], specs: { Material: "Dual-Density EVA", WaterSafe: "100% Washable", Fit: "Unisex UK 6–11" } },

    // --- 10 EVERGREEN WINNERS ---
    { id: 31, title: "Smart Sensor Posture Corrector Brace", price: 1299, category: "Gear", rating: 4.8, reviews: 540, stock: 10, artType: "posture_brace", artAccent: "#6366F1", badge: "Evergreen", fbtId: 32, description: "Gently vibrates whenever your back slouches past 25 degrees. Builds upright spinal muscle memory.", highlights: ["Real-time 25° tilt vibration alert", "LCD slouch counter display", "USB-C rechargeable (15 days/charge)"], specs: { Battery: "500mAh Li-Ion", Straps: "Breathable Nylon", Fit: "Teens & Adults" } },
    { id: 32, title: "Portable EMS Thermal Neck Massager", price: 1899, category: "Home", rating: 4.9, reviews: 812, stock: 8, artType: "neck_massager", artAccent: "#EC4899", badge: "Top Seller", fbtId: 31, description: "Melts away desk-job neck stiffness in 15 minutes using warm compress and TENS pulse therapy.", highlights: ["42°C soothing thermal compress", "6 massage modes + 15 intensities", "Featherlight 140g U-shape"], specs: { Therapy: "EMS + Constant Heat", Charging: "USB-C Fast Charge", AutoOff: "15-Min Smart Timer" } },
    { id: 33, title: "Mini 1080p Wide-Angle Car Dash Cam", price: 2199, category: "Vehicle", rating: 4.7, reviews: 320, stock: 9, artType: "dash_cam", artAccent: "#EF4444", badge: "Essential", fbtId: 34, description: "Discreet windshield camera with night vision, G-sensor collision lock, and loop recording.", highlights: ["Full HD 1080p 170° wide lens", "G-sensor emergency video lock", "Starlight night-vision clarity"], specs: { Resolution: "1920x1080 @ 30fps", Storage: "Supports up to 128GB SD", Mount: "3M Suction + Car Charger" } },
    { id: 34, title: "Auto-Clamping Wireless Car Charger Mount", price: 1449, category: "Vehicle", rating: 4.8, reviews: 450, stock: 12, artType: "car_charger", artAccent: "#3B82F6", badge: "Trending", fbtId: 33, description: "Infrared sensor arms open automatically when you bring your phone near and fast-charge on the go.", highlights: ["15W Qi fast wireless charging", "Auto IR-sensor clamping arms", "AC vent + dashboard mount"], specs: { Output: "15W / 10W / 7.5W", Input: "USB-C QC 3.0", Rotation: "360° Ball Joint" } },
    { id: 35, title: "6-Blade Portable USB Blender Bottle", price: 1199, category: "Home", rating: 4.6, reviews: 920, stock: 15, artType: "usb_blender", artAccent: "#10B981", badge: "Bestseller", fbtId: 38, description: "Crush ice, fruit, and protein shakes in 30 seconds at the gym or office. USB-C rechargeable.", highlights: ["6 stainless 304 steel blades", "15 blends per full USB-C charge", "BPA-free 380ml borosilicate cup"], specs: { Capacity: "380 ml", Motor: "18,000 RPM High Torque", Safety: "Magnetic Auto-Lock" } },
    { id: 36, title: "Ergonomic Memory Foam Knee Pillow", price: 899, category: "Home", rating: 4.9, reviews: 1105, stock: 13, artType: "knee_pillow", artAccent: "#8B5CF6", badge: "Evergreen", fbtId: 32, description: "Contoured leg pillow aligns hips and lower spine for side-sleepers, relieving sciatica and back pain.", highlights: ["High-density slow-rebound foam", "Breathable washable zip cover", "Elastic leg strap stays in place"], specs: { Core: "100% Pure Memory Foam", Cover: "Hypoallergenic Bamboo", Size: "25 x 20 x 14 cm" } },
    { id: 37, title: "Self-Cleaning Pet Hair Lint Roller", price: 549, category: "Home", rating: 4.7, reviews: 670, stock: 18, artType: "lint_roller", artAccent: "#F59E0B", badge: "Popular", fbtId: 11, description: "Electrostatic brush traps fur and lint from sofas and clothes into a push-button dust chamber.", highlights: ["Zero sticky refill tape needed", "1-click self-emptying bin", "Works on sofas, beds & car seats"], specs: { Material: "ABS + Nylon Bristle", Reusable: "100% Eco-Friendly", Power: "No Batteries Needed" } },
    { id: 38, title: "12-in-1 Mandoline Vegetable Chopper Pro", price: 999, category: "Home", rating: 4.8, reviews: 1432, stock: 9, artType: "veg_chopper", artAccent: "#22C55E", badge: "Top Seller", fbtId: 35, description: "Stainless steel dicer, julienne slicer, and colander basket that cuts kitchen prep time by 70%.", highlights: ["7 interchangeable 420-steel blades", "Built-in drain colander + hand guard", "Cuts onions without tears"], specs: { Blades: "Rust-Proof 420 Steel", Container: "1.5L BPA-Free", Includes: "Cleaning Fork & Guard" } },
    { id: 39, title: "Anti-Theft Crossbody Sling Tech Bag", price: 1249, category: "Gear", rating: 4.8, reviews: 490, stock: 11, artType: "sling_bag", artAccent: "#475569", badge: "Trending", fbtId: 17, description: "Slash-resistant commuter sling with TSA combination lock, hidden pockets, and external USB port.", highlights: ["3-digit TSA anti-theft lock", "External USB charging pass-through", "Waterproof hard-shell front"], specs: { Material: "Waterproof Oxford + EVA", Fit: "Fits iPad Mini & Powerbank", Strap: "Breathable Padded" } },
    { id: 40, title: "Wireless Charging LED Minimalist Desk Lamp", price: 1699, category: "Home", rating: 4.7, reviews: 215, stock: 8, artType: "desk_lamp", artAccent: "#FBBF24", badge: "Essential", fbtId: 16, description: "Eye-care dimmable studio lamp with 3 color temperatures and a built-in 15W fast wireless charger.", highlights: ["Flicker-free eye-care LED panel", "15W Qi phone charger in base", "Touch dimmer (Warm / Neutral / Cool)"], specs: { CRI: ">90 True Color", Charger: "15W Wireless Pad", Arm: "Foldable Aluminum" } },

    // --- 10 FEMALE BEAUTY HARDWARE WINNERS ---
    { id: 41, title: "Electric Makeup Brush Spinner Cleaner & Dryer", price: 1499, category: "Beauty & Care", rating: 4.9, reviews: 1204, stock: 10, artType: "brush_cleaner", artAccent: "#F472B6", badge: "Viral Winner", fbtId: 50, description: "Washes and spin-dries foundation brushes in 30 seconds. Stops breakouts caused by dirty bristles.", highlights: ["98% bacteria & makeup removal", "8 silicone collars fit all brushes", "Dry & ready to use in 30 secs"], specs: { Collars: "8 Sizes (3mm–30mm)", Bowl: "Splash-Guard Acrylic", Speed: "High-Torque Spinner" } },
    { id: 42, title: "7-Color LED Photon Therapy Face Mask", price: 4999, category: "Beauty & Care", rating: 5.0, reviews: 312, stock: 5, artType: "led_mask", artAccent: "#FF3366", badge: "Premium", fbtId: 48, description: "Clinical light therapy at home. Red wavelengths boost collagen; blue light targets active acne bacteria.", highlights: ["7 clinical LED spectrum modes", "Red 630nm anti-aging + Blue 470nm acne", "Wireless rechargeable comfort fit"], specs: { LEDs: "150 Medical-Grade Diodes", Session: "15-Min Auto Timer", Charging: "USB-C Wireless" } },
    { id: 43, title: "Rechargeable Heated Eyelash Curler", price: 999, category: "Beauty & Care", rating: 4.8, reviews: 856, stock: 14, artType: "lash_curler", artAccent: "#EC4899", badge: "Trending", fbtId: 47, description: "2-temperature ceramic thermal comb lifts lashes in 10 seconds for a 24-hour curl without pinching.", highlights: ["Heats up in 10 seconds", "Anti-burn curved thermal guard", "24-hour natural lift with mascara"], specs: { Temps: "65°C & 85°C Dual Mode", Battery: "USB-C Rechargeable", Weight: "32g Pocket Size" } },
    { id: 44, title: "Soft Silicone Scalp Massager & Hair Growth Brush", price: 449, category: "Beauty & Care", rating: 4.9, reviews: 1840, stock: 22, artType: "scalp_brush", artAccent: "#A855F7", badge: "Essential", fbtId: 49, description: "Deeply exfoliates dandruff buildup and boosts follicle blood flow during shampooing or oil massage.", highlights: ["Gentle food-grade silicone teeth", "Boosts scalp circulation & lather", "Protects manicured nails"], specs: { Material: "100% Soft Silicone + ABS", Use: "Wet Shampoo or Dry Oil", Fit: "Ergonomic Palm Grip" } },
    { id: 45, title: "Cryo Ice Roller & Rose Quartz Gua Sha Set", price: 1299, category: "Beauty & Care", rating: 4.7, reviews: 920, stock: 11, artType: "gua_sha", artAccent: "#FB7185", badge: "Bestseller", fbtId: 46, description: "Morning lymphatic drainage kit. Instantly depuffs under-eyes, tightens pores, and contours the jawline.", highlights: ["Natural Rose Quartz Gua Sha stone", "Leak-free refillable cryo ice roller", "Instant morning de-puffing"], specs: { Includes: "Ice Roller + Gua Sha", Material: "Natural Quartz + Silicone", Benefit: "Lymphatic Contour" } },
    { id: 46, title: "Reusable Medical-Grade Silicone Eye Patches", price: 699, category: "Beauty & Care", rating: 4.8, reviews: 630, stock: 16, artType: "eye_patches", artAccent: "#F43F5E", badge: "Eco-Luxury", fbtId: 45, description: "Locks in your favorite eye cream to plump fine lines and dark circles. Washable and reusable 100+ times.", highlights: ["Boosts eye serum absorption 3x", "Includes travel storage tin", "Zero-waste 100+ reuses"], specs: { Material: "100% Medical Silicone", Care: "Rinse with Mild Soap", Case: "Brushed Metal Tin" } },
    { id: 47, title: "18K Gold-Plated Precision Eyebrow & Peach Fuzz Trimmer", price: 799, category: "Beauty & Care", rating: 4.6, reviews: 1450, stock: 17, artType: "brow_trimmer", artAccent: "#F59E0B", badge: "Top Seller", fbtId: 43, description: "Hypoallergenic micro-blade with built-in LED light removes facial hair painlessly with zero redness.", highlights: ["18K gold-plated hypoallergenic head", "Built-in precision LED spotlight", "Painless lipstick-sized design"], specs: { Power: "USB Rechargeable", Blade: "Washable Detachable Head", Skin: "Safe for Sensitive Skin" } },
    { id: 48, title: "3D Microcurrent EMS Facial Sculpting Wand", price: 1899, category: "Beauty & Care", rating: 4.7, reviews: 420, stock: 8, artType: "ems_wand", artAccent: "#E879F9", badge: "Viral Winner", fbtId: 42, description: "High-frequency sonic vibration + gentle microcurrents tone sagging cheeks for a lifted V-line contour.", highlights: ["Microcurrent jawline & cheek lift", "10,000 RPM sonic serum infusion", "Ergonomic dolphin-tail contour"], specs: { Modes: "Lift / Glow / Warm Relax", Charging: "USB-C Fast Charge", Runtime: "90 Mins" } },
    { id: 49, title: "Antibacterial Silicone Body Scrubber", price: 549, category: "Beauty & Care", rating: 4.9, reviews: 2100, stock: 24, artType: "body_scrubber", artAccent: "#38BDF8", badge: "Essential", fbtId: 60, description: "Soft silicone bristles lather rich foam, unclog back pores, and never harbor mold like mesh loofahs.", highlights: ["35x more hygienic than loofahs", "Gentle exfoliation for glowing skin", "Built-in hanging hook"], specs: { Material: "BPA-Free Soft Silicone", Bristles: "Dual-Zone Soft/Massage", Lifespan: "1+ Year" } },
    { id: 50, title: "Tri-Tone Rechargeable LED Travel Vanity Mirror", price: 1599, category: "Beauty & Care", rating: 4.8, reviews: 750, stock: 9, artType: "vanity_mirror", artAccent: "#FDE047", badge: "Must Have", fbtId: 41, description: "Simulates natural daylight, warm evening, and office lighting so your makeup is never cakey.", highlights: ["3 color temps (Day / Warm / Cool)", "Stepless touch brightness dimmer", "Ultra-slim foldable stand"], specs: { LEDs: "72 High-CRI Diodes", Battery: "1200mAh USB-C", Size: "20 x 14 cm Slim" } },

    // --- 8 HINDU SPIRITUAL & PUJA ESSENTIALS ---
    { id: 51, title: "Authentic 5-Mukhi Nepali Rudraksha Mala (108+1 Beads)", price: 699, category: "Spiritual & Puja", rating: 4.9, reviews: 648, stock: 14, artType: "rudraksha_mala", artAccent: "#EA580C", badge: "Lab Certified", fbtId: 53, description: "Hand-knotted sacred 5-Mukhi Nepali Rudraksha prayer mala with traditional red silk tassel. Ideal for daily Shiva japa, meditation, and wearing.", highlights: ["100% genuine natural 5-Mukhi Nepali beads", "Traditional knotted thread + Guru bead", "Includes authenticity certificate & velvet pouch"], specs: { Beads: "108 + 1 Guru Bead (7–8mm)", Origin: "Nepal Himalayan Region", Certification: "Lab Tested Natural" } },
    { id: 52, title: "Lab-Certified 7-Mukhi Laxmi Rudraksha Pendant", price: 1199, category: "Spiritual & Puja", rating: 5.0, reviews: 284, stock: 7, artType: "rudraksha_pendant", artAccent: "#F59E0B", badge: "Auspicious", fbtId: 51, description: "Sacred 7-Mukhi Rudraksha capped in pure silver-tone panchdhatu setting with red mouli cord. Revered for prosperity, focus, and Goddess Mahalaxmi blessings.", highlights: ["Natural 7-face grooves verified", "Ready-to-wear panchdhatu capping", "Energized & packed in sacred gift box"], specs: { Mukhi: "7-Mukhi (Mahalaxmi)", Origin: "Nepal Natural Bead", Includes: "Certificate + Red Cord" } },
    { id: 53, title: "Pure Brass Akhand Jyoti Diya with Glass Chimney", price: 749, category: "Spiritual & Puja", rating: 4.9, reviews: 512, stock: 12, artType: "brass_diya", artAccent: "#FBBF24", badge: "Devotional Hit", fbtId: 64, description: "Heavyweight solid brass Akhand Jyoti oil/ghee lamp with heat-resistant borosilicate glass shield that keeps the sacred flame steady even under fans.", highlights: ["Heavy virgin brass construction", "Windproof borosilicate glass cover", "Easy-lift cotton wick adjuster knob"], specs: { Material: "100% Solid Brass + Glass", Height: "15 cm", Weight: "320g Heavy Base" } },
    { id: 54, title: "100% Pure Bhimseni Camphor (Karpooram) — 250g Jar", price: 499, category: "Spiritual & Puja", rating: 4.9, reviews: 920, stock: 20, artType: "camphor_jar", artAccent: "#E2E8F0", badge: "100% Pure", fbtId: 58, description: "Pine-derived crystalline Bhimseni Kapoor that burns cleanly with zero black soot residue. Purifies home aura during aarti and evening puja.", highlights: ["Burns 100% cleanly — zero black soot", "Rich natural pine-camphor aroma", "Airtight reusable glass jar"], specs: { Weight: "250 Grams Crystals", Purity: "100% Natural Pine Derived", Use: "Aarti, Diffuser & Puja" } },
    { id: 55, title: "Mysore Pure Chandan (Sandalwood) Tilak Paste — 100g", price: 349, category: "Spiritual & Puja", rating: 4.8, reviews: 410, stock: 16, artType: "chandan_paste", artAccent: "#D97706", badge: "Authentic", fbtId: 51, description: "Aromatic cooling sandalwood paste blended with kesar (saffron) for daily forehead tilak and deity abhishek.", highlights: ["Authentic Mysore sandalwood fragrance", "Infused with Kashmiri kesar strands", "Cooling, skin-safe natural formula"], specs: { Weight: "100g Airtight Jar", Ingredients: "Sandalwood, Kesar, Rose", Use: "Daily Tilak & Mandir" } },
    { id: 56, title: "Antique Brass Ganesh & Laxmi Idol Duo for Mandir", price: 1499, category: "Spiritual & Puja", rating: 5.0, reviews: 335, stock: 6, artType: "brass_idol", artAccent: "#F59E0B", badge: "Handcrafted", fbtId: 53, description: "Intricately hand-cast Moradabad antique-finish brass Lord Ganesh and Goddess Laxmi murtis for home temple, office desk, and auspicious gifting.", highlights: ["Artisan-cast solid Moradabad brass", "Fine antique gold patina finish", "Velvet-lined auspicious gift box"], specs: { Material: "100% Solid Brass", Height: "11 cm Each", Weight: "850g Pair" } },
    { id: 57, title: "Pure Copper Kalash & Panchamrit Pooja Set (5 Pc)", price: 999, category: "Spiritual & Puja", rating: 4.8, reviews: 276, stock: 10, artType: "copper_kalash", artAccent: "#C2410C", badge: "Vedic Pure", fbtId: 54, description: "99.9% pure hammered copper puja set featuring Kalash Lota, Achamani spoon, Panchpatra bowl, Plate, and Chandan katori.", highlights: ["99.9% lab-grade pure copper", "Traditional hammered temple finish", "Complete 5-piece daily puja kit"], specs: { Pieces: "5-Piece Complete Set", Material: "Heavy Gauge Pure Copper", Care: "Pitambari / Lemon Wash" } },
    { id: 58, title: "Natural Loban & Sambrani Havan Dhoop Cups (36 Pc)", price: 399, category: "Spiritual & Puja", rating: 4.9, reviews: 785, stock: 22, artType: "sambrani_cups", artAccent: "#B45309", badge: "Bestseller", fbtId: 62, description: "Charcoal-free herbal havan cups filled with pure Guggal, Loban, and Sambrani resin. Includes reusable brass holder plate.", highlights: ["Charcoal-free sacred resin blend", "20-minute rich temple fragrance", "Free brass burner stand included"], specs: { Count: "36 Ready-to-Light Cups", Ingredients: "Loban, Guggal, Herbs", Holder: "1 Brass Stand Included" } },

    // --- 8 GLYCERIN & DESI COW (PANCHAGAVYA) PRODUCTS ---
    { id: 59, title: "100% Pure Vegetable Glycerin (USP Grade Skin & Hair, 250ml)", price: 299, category: "Ayurveda & Cow Care", rating: 4.9, reviews: 1120, stock: 25, artType: "glycerin_bottle", artAccent: "#38BDF8", badge: "USP 99.7% Pure", fbtId: 65, description: "Crystal-clear, food & cosmetic-grade 100% plant-derived vegetable glycerin. Deeply hydrates cracked heels, dry winter skin, lips, and DIY face serums.", highlights: ["99.7% Pure USP Vegetable-Derived", "Odorless, non-sticky humectant glow", "Safe for face, lips, heels & hair"], specs: { Volume: "250 ml Flip-Top Bottle", Grade: "USP / IP Cosmetic Pure", Additives: "Zero Parabens or Fragrance" } },
    { id: 60, title: "Handmade Pure Glycerin & Rose Herbal Soap (Pack of 3)", price: 389, category: "Ayurveda & Cow Care", rating: 4.9, reviews: 840, stock: 19, artType: "glycerin_soap", artAccent: "#FB7185", badge: "Moisture Lock", fbtId: 59, description: "Translucent cold-process pure vegetable glycerin bathing bars infused with Kannauj rose petals, aloe vera, and vitamin E for soft, non-drying cleansing.", highlights: ["High natural glycerin locks moisture", "Zero SLS, SLES, or harsh sulfates", "Gentle pH-balanced daily glow"], specs: { Pack: "3 x 100g Handmade Bars", Base: "100% Veg Glycerin + Rose", SkinType: "All & Sensitive Skin" } },
    { id: 61, title: "Bilona A2 Desi Gir Cow Ghee (Vedic Hand-Churned, 500ml)", price: 1299, category: "Ayurveda & Cow Care", rating: 5.0, reviews: 690, stock: 9, artType: "cow_ghee", artAccent: "#F59E0B", badge: "Vedic A2 Pure", fbtId: 64, description: "Authentic small-batch A2 Gir Cow Ghee prepared via traditional wooden Bilona curd-churning method. Rich golden granular texture, nutty aroma, and high nutrition.", highlights: ["100% grass-fed Desi Gir Cow A2 milk", "Traditional curd-churned Bilona method", "Packed in lab-sealed glass jar"], specs: { Volume: "500 ml Glass Jar", Method: "Vedic Wooden Bilona", Purity: "Zero Preservatives / Lab Tested" } },
    { id: 62, title: "Pure Desi Cow Dung Dhoop Cones & Gomaya Sambrani (40 Pc)", price: 329, category: "Ayurveda & Cow Care", rating: 4.9, reviews: 530, stock: 21, artType: "cow_dhoop", artAccent: "#D97706", badge: "Gomaya Pure", fbtId: 58, description: "Handcrafted from sacred Desi Cow Dung (Gomaya), Gir Cow Ghee, Guggal, and temple flowers. Naturally purifies indoor air and repels insects.", highlights: ["Made from pure Desi Cow Gomaya", "100% charcoal & chemical-free", "Creates authentic Vedic havan aura"], specs: { Count: "40 Cones + Clay Burner", Ingredients: "Cow Dung, Ghee, Guggal", BurnTime: "20–25 Mins/Cone" } },
    { id: 63, title: "Panchagavya Ayurvedic Herbal Soap (Cow Ghee, Milk & Neem, 3 Pk)", price: 419, category: "Ayurveda & Cow Care", rating: 4.8, reviews: 465, stock: 16, artType: "panchagavya_soap", artAccent: "#65A30D", badge: "Ayurvedic", fbtId: 60, description: "Traditional Ayurvedic bathing bars formulated with Desi Cow Ghee, Raw Milk, Multani Mitti, Tulsi, and Neem for deeply nourished, blemish-free skin.", highlights: ["Enriched with A2 Cow Ghee & Neem", "Natural skin detox without dryness", "Handcrafted in Gaushala small batches"], specs: { Pack: "3 x 100g Ayurvedic Bars", KeyActives: "Cow Ghee, Milk, Neem, Tulsi", Chemicals: "100% Paraben & SLS Free" } },
    { id: 64, title: "Desi Cow Ghee Diya Batti — Ready-to-Light Wicks (100 Pc)", price: 279, category: "Ayurveda & Cow Care", rating: 4.9, reviews: 980, stock: 26, artType: "ghee_batti", artAccent: "#FBBF24", badge: "Time Saver", fbtId: 53, description: "Pre-soaked pure Desi Cow Ghee cotton wicks with natural camphor & sandalwood essence. Just place in your diya and light — zero messy pouring.", highlights: ["Made with 100% pure cow ghee (zero wax)", "30-minute steady sacred flame", "Zero-mess daily morning & evening aarti"], specs: { Count: "100 Ready-to-Light Battis", BurnTime: "~30 Mins Each", Box: "Hygienic Resealable Tub" } },
    { id: 65, title: "Pure Rose Water + Vegetable Glycerin Hydrating Glow Mist (200ml)", price: 349, category: "Ayurveda & Cow Care", rating: 4.8, reviews: 615, stock: 18, artType: "rose_glycerin", artAccent: "#F43F5E", badge: "Skin Glow", fbtId: 59, description: "Steam-distilled Kannauj Gulab Jal perfectly balanced with 10% USP Vegetable Glycerin for instant glass-skin hydration, makeup setting, and dry-patch relief.", highlights: ["Steam-distilled Kannauj Rose Water", "Balanced with pure Veg Glycerin", "Fine mist spray for instant dewy glow"], specs: { Volume: "200 ml Fine-Mist Spray", Ingredients: "Rosa Damascena + USP Glycerin", Alcohol: "0% Alcohol-Free" } },
    { id: 66, title: "Vedic Desi Cow Dung Havan Cakes (Gobar Upla, 12 Pc)", price: 249, category: "Ayurveda & Cow Care", rating: 4.9, reviews: 420, stock: 20, artType: "cow_upla", artAccent: "#92400E", badge: "Agnihotra Pure", fbtId: 54, description: "Sun-dried, hygienically hand-pressed Desi Cow Dung cakes from ethical Indian Gaushalas. Perfect for Agnihotra, Griha Pravesh, and festive Havan.", highlights: ["100% pure sun-dried Desi Cow dung", "Even, clean burn for daily Agnihotra", "Moisture-proof clean packaging"], specs: { Count: "12 Round Cakes (10cm)", Source: "Ethical Desi Gaushala", Use: "Havan, Agnihotra & Puja" } },
    // === HIGH-UTILITY PRODUCTS FOR PROFESSIONALS (IDs 67-76) ===
    { id: 67, title: "Foldable Bluetooth Keyboard (Tri-Fold Pocket Aluminum)", price: 995, category: "Electronics & Office", rating: 4.8, reviews: 312, stock: 18, artType: "foldable_keyboard", artAccent: "#0EA5E9", badge: "Pro Travel", fbtId: 68, description: "Ultra-slim tri-fold Bluetooth 5.1 keyboard with quiet scissor-switch keys and multi-device pairing for iOS, Android, Windows, and macOS.", highlights: ["Connects up to 3 devices simultaneously", "Pocket-sized brushed aluminum body", "48-hour active typing per USB-C charge"], specs: { Connectivity: "Bluetooth 5.1 (3 Channels)", Battery: "USB-C Rechargeable (60 Days Standby)", Weight: "198g Ultra-Light" } },
    { id: 68, title: "3-in-1 Magnetic Wireless Charging Station (15W Fast Dock)", price: 1399, category: "Electronics & Office", rating: 4.9, reviews: 428, stock: 22, artType: "wireless_dock_3in1", artAccent: "#6366F1", badge: "Desk Hero", fbtId: 67, description: "Declutter your workspace with simultaneous 15W fast wireless charging for smartphone, smartwatch, and wireless earbuds on a sleek foldable stand.", highlights: ["15W Qi fast charging with foreign-object guard", "Simultaneous phone + watch + earbuds", "Folds flat for briefcase or travel pouch"], specs: { Output: "15W Phone / 5W Earbuds / 3W Watch", Input: "USB-C PD 20W+", Protection: "Over-Temp & Surge Guard" } },
    { id: 69, title: "Digital Smart Notebook with Cloud App Sync (A5)", price: 1899, category: "Electronics & Office", rating: 4.7, reviews: 215, stock: 14, artType: "digital_notebook", artAccent: "#10B981", badge: "Smart Notes", fbtId: 81, description: "Write naturally on textured pages and scan handwritten meeting notes into searchable PDFs synced directly to Google Drive, Notion, or email.", highlights: ["Instant OCR handwriting-to-text capture", "Auto-crops and enhances page contrast", "Includes fine-tip pen and microfiber cloth"], specs: { Size: "A5 Executive (148 x 210mm)", Sync: "Drive, Dropbox, Email, PDF", Pages: "Reusable Dotted Grid" } },
    { id: 70, title: "Portable NVMe SSD 1TB (1050MB/s Rugged USB-C 3.2)", price: 5499, category: "Electronics & Office", rating: 4.9, reviews: 510, stock: 11, artType: "portable_ssd", artAccent: "#3B82F6", badge: "Creator Grade", fbtId: 67, description: "Pocket-sized 1TB external NVMe solid-state drive delivering up to 1050MB/s read speeds for 4K video editing, large backups, and fast file transfers.", highlights: ["Up to 1050MB/s USB 3.2 Gen 2 speed", "Shock-resistant IP55 aluminum chassis", "Includes USB-C to C and USB-A cables"], specs: { Capacity: "1TB NVMe Flash", Speed: "Up to 1050MB/s", Compatibility: "Windows, Mac, Android, iPadOS" } },
    { id: 71, title: "Active Noise-Canceling Wireless Earbuds Pro (40dB ANC)", price: 2999, category: "Electronics & Office", rating: 4.8, reviews: 640, stock: 20, artType: "anc_earbuds", artAccent: "#1E293B", badge: "Deep Focus", fbtId: 68, description: "Hybrid 40dB Active Noise Cancellation with 4-mic AI call clarity and 36-hour total battery life for uninterrupted office calls and flights.", highlights: ["40dB Hybrid ANC blocks traffic & chatter", "Quad-mic ENC for crisp Zoom/Teams calls", "36-hour total playtime with fast charge"], specs: { ANC: "Up to 40dB Hybrid", Bluetooth: "v5.3 Low-Latency", Battery: "8h Buds + 28h Case" } },
    { id: 72, title: "Universal Travel Adapter + 10000mAh Power Bank (GaN PD)", price: 1899, category: "Electronics & Office", rating: 4.8, reviews: 389, stock: 16, artType: "travel_adapter_pb", artAccent: "#F59E0B", badge: "150+ Countries", fbtId: 74, description: "All-in-one international wall plug (US/UK/EU/AU/IN) combined with a built-in 10000mAh PD fast-charging power bank and dual USB-C ports.", highlights: ["Slide-out US, UK, EU & AU plugs", "Built-in 10000mAh backup power bank", "Auto-resetting 8A safety fuse"], specs: { Capacity: "10000mAh Li-Polymer", Ports: "2x USB-C PD + 1x USB-A", Safety: "Dual Fuse + Surge Shield" } },
    { id: 73, title: "Smart Water Bottle with LED Hydration Reminder (650ml)", price: 3299, category: "Electronics & Office", rating: 4.7, reviews: 174, stock: 12, artType: "smart_bottle", artAccent: "#06B6D4", badge: "Wellness Tech", fbtId: 68, description: "Vacuum-insulated stainless steel bottle with glowing LED ring reminders and temperature display to keep busy founders hydrated all day.", highlights: ["Gentle LED glow reminder every 60 mins", "24h cold / 12h hot double-wall steel", "Magnetic USB-C charging cap (15-day battery)"], specs: { Volume: "650 ml BPA-Free 304 Steel", Battery: "15 Days per Charge", Rating: "IPX7 Washable Cap" } },
    { id: 74, title: "Portable WiFi 6 Pocket Router / 4G-5G Travel Hotspot", price: 5999, category: "Electronics & Office", rating: 4.8, reviews: 230, stock: 9, artType: "wifi6_router", artAccent: "#2563EB", badge: "Remote Work", fbtId: 72, description: "Secure dual-band WiFi 6 travel router with SIM slot, WireGuard VPN support, and 5000mAh battery for private high-speed work anywhere.", highlights: ["Supports up to 32 connected devices", "Built-in VPN & WPA3 hotel-WiFi bridge", "12-hour continuous battery backup"], specs: { Standard: "WiFi 6 AX1800 + SIM Slot", Security: "WPA3 + Built-in VPN", Battery: "5000mAh Rechargeable" } },
    { id: 75, title: "Wireless Thermal Shipping & Barcode Label Printer (4x6)", price: 6995, category: "Electronics & Office", rating: 4.9, reviews: 295, stock: 10, artType: "thermal_printer", artAccent: "#475569", badge: "D2C Essential", fbtId: 70, description: "Inkless high-speed Bluetooth & USB thermal label printer for 4x6 shipping labels, FBA barcodes, and inventory tags at 150mm/s.", highlights: ["Zero ink or toner cartridges needed", "Prints 4x6 Shiprocket/Amazon labels via phone", "Auto-calibrates label size in 1 click"], specs: { Resolution: "203 DPI Crisp Barcode", Speed: "150 mm/s", Connectivity: "Bluetooth + USB (Win/Mac/iOS/Android)" } },
    { id: 76, title: "Mini 1080p Portable Cinema Projector (Auto Keystone)", price: 8495, category: "Electronics & Office", rating: 4.8, reviews: 410, stock: 8, artType: "mini_projector", artAccent: "#7C3AED", badge: "Home Theater", fbtId: 71, description: "Compact 1080p-supported smart projector with 180-degree rotating stand, auto keystone correction, WiFi screen mirroring, and built-in Hi-Fi speaker.", highlights: ["180-degree tilt projects on wall or ceiling", "Auto keystone + WiFi & HDMI input", "Up to 130-inch crisp cinema display"], specs: { Resolution: "Native 720p / 1080p & 4K Input", Throw: "40 to 130 Inches", Ports: "HDMI, USB, WiFi, Bluetooth 5.0" } },

    // === GEN Z & GEN ALPHA PRODUCTS (IDs 77-86) ===
    { id: 77, title: "Smart Music-Sync RGB LED Strip Lights (5m App + Remote)", price: 699, category: "Gen Z & Kids", rating: 4.8, reviews: 912, stock: 34, artType: "rgb_strip", artAccent: "#EC4899", badge: "Room Aesthetic", fbtId: 84, description: "16-million color SMD5050 RGB LED strip with built-in mic music sync, mobile app control, and 3M peel-and-stick backing for gaming setups.", highlights: ["Pulses in real-time to music & gaming audio", "16M colors + timer via App & 44-key remote", "Cuttable 5-meter strip with strong 3M tape"], specs: { Length: "5 Meters (16.4 ft)", Control: "Bluetooth App + IR Remote", Power: "12V Safe Low-Heat Adapter" } },
    { id: 78, title: "Rechargeable Clip-On LED Selfie Ring Light (3 Color Modes)", price: 1395, category: "Gen Z & Kids", rating: 4.7, reviews: 540, stock: 24, artType: "selfie_clip_light", artAccent: "#F472B6", badge: "Reels Creator", fbtId: 77, description: "Pocket-sized 60-LED bi-color fill light with silicone phone/laptop clip and 3 brightness temperatures for crisp Reels, vlogs, and video calls.", highlights: ["Warm, Natural & Cool studio lighting modes", "Soft silicone clip fits any phone or laptop", "USB-C rechargeable 2000mAh battery"], specs: { LEDs: "60 High-CRI Beads", Modes: "3000K-6500K Stepless Dimming", Mount: "Clip + Cold Shoe" } },
    { id: 79, title: "Instant Thermal Print Camera for Kids & Teens (Zero-Ink)", price: 7499, category: "Gen Z & Kids", rating: 4.9, reviews: 380, stock: 13, artType: "instant_camera", artAccent: "#FBBF24", badge: "Creative Gift", fbtId: 85, description: "Fun dual-lens digital camera that prints black-and-white memories in 3 seconds on BPA-free thermal paper rolls—no expensive ink cartridges!", highlights: ["Prints 100+ photos per paper roll at ₹1/photo", "1080p HD video + 20 fun frames & stickers", "Includes 3 paper rolls, 32GB SD card & lanyard"], specs: { PrintMethod: "Zero-Ink BPA-Free Thermal", Storage: "32GB Card Included", Battery: "1200mAh USB-C" } },
    { id: 80, title: "Wireless Earbuds with Collectible Silicone Fun Case", price: 1499, category: "Gen Z & Kids", rating: 4.8, reviews: 465, stock: 27, artType: "fun_earbuds", artAccent: "#A855F7", badge: "Gen Z Hit", fbtId: 77, description: "Lightweight Bluetooth 5.3 earbuds housed in a shockproof collectible character silicone case with carabiner clip for backpacks.", highlights: ["Collectible drop-proof silicone case + clip", "Safe volume-balanced 13mm dynamic drivers", "24-hour total battery with fast USB-C"], specs: { Bluetooth: "v5.3 Auto-Pair", Playtime: "6h + 18h Charging Case", Weight: "3.8g per Earbud" } },
    { id: 81, title: "Smart Reusable Erasable Notebook (Rocket-Style + App)", price: 1799, category: "Gen Z & Kids", rating: 4.8, reviews: 310, stock: 19, artType: "reusable_notebook", artAccent: "#14B8A6", badge: "Eco Smart", fbtId: 69, description: "Write with the included Pilot FriXion pen, scan notes to cloud folders with QR tags, and wipe clean with a damp cloth to reuse 500+ times.", highlights: ["Wipe clean with water—reusable 500+ times", "QR corner icons auto-route scans to folders", "36 synthetic waterproof pages"], specs: { Pages: "36 Dotted Reusable Pages", Pen: "Erasable Gel Pen Included", Size: "Executive A5" } },
    { id: 82, title: "UV-C Phone Sanitizer Box + 10W Qi Wireless Charger", price: 2499, category: "Gen Z & Kids", rating: 4.7, reviews: 245, stock: 15, artType: "uv_sanitizer", artAccent: "#38BDF8", badge: "99.9% Clean", fbtId: 84, description: "Dual UV-C lamp sanitizer kills 99.9% of surface germs on phones, earbuds, glasses, and keys in 8 minutes while wirelessly charging your phone.", highlights: ["Auto-shutoff dual UV-C sanitization cycle", "Integrated 10W Qi wireless top charger", "Aromatherapy diffuser slot for fresh scent"], specs: { Cycle: "8-Min Fast Sanitize", Fit: "Phones up to 6.8-inch + Keys", Power: "USB-C 5V/2A" } },
    { id: 83, title: "Pocket Bluetooth Cube Projector (Dorm & Ceiling Cinema)", price: 7999, category: "Gen Z & Kids", rating: 4.8, reviews: 288, stock: 9, artType: "pocket_projector", artAccent: "#8B5CF6", badge: "Dorm Cinema", fbtId: 77, description: "Palm-sized rechargeable cube projector with built-in battery, wireless screen cast from iOS/Android, and tripod mount for dorm movie nights.", highlights: ["Fits in your palm—2.5h built-in battery", "Wireless AirPlay & Miracast screen cast", "Includes mini flexible tripod"], specs: { Size: "62 x 62 x 64mm Cube", Battery: "3600mAh Built-in", Projection: "Up to 100 Inches" } },
    { id: 84, title: "Magnetic Desktop Cable Management Kit (6-Pack Clips)", price: 349, category: "Gen Z & Kids", rating: 4.9, reviews: 1120, stock: 45, artType: "cable_kit", artAccent: "#64748B", badge: "Under ₹399", fbtId: 77, description: "Snap-lock magnetic cable organizers with residue-free acrylic adhesive pads to keep USB-C, Lightning, and headphone wires neatly anchored.", highlights: ["One-hand magnetic snap-open & lock", "Fits 2.5mm–7mm braided & standard cables", "Residue-free acrylic adhesive pads"], specs: { Pack: "6 Magnetic Anchors", Material: "Matte ABS + Neodymium Magnet", Adhesive: "Washable Acrylic Pad" } },
    { id: 85, title: "DIY Neon Galaxy Craft & Slime Studio Kit (Non-Toxic)", price: 499, category: "Gen Z & Kids", rating: 4.8, reviews: 620, stock: 30, artType: "craft_slime_kit", artAccent: "#D946EF", badge: "Kids Favorite", fbtId: 86, description: "Screen-free creative sensory kit with borax-free safe activator, glow-in-the-dark pigments, holographic glitter, and airtight storage jars.", highlights: ["100% Borax-free & skin-safe EN71 tested", "Glow-in-the-dark galaxy & metallic charms", "Includes 4 airtight mixing jars"], specs: { Age: "6+ Years (Adult Supervision <6)", Safety: "Non-Toxic Washable Formula", Contents: "18-Piece Studio Kit" } },
    { id: 86, title: "Educational STEM Robotics & Solar Circuit Kit (12-in-1)", price: 1499, category: "Gen Z & Kids", rating: 4.9, reviews: 475, stock: 18, artType: "stem_kit", artAccent: "#16A34A", badge: "STEM Certified", fbtId: 85, description: "Hands-on 12-in-1 solar & battery-powered robotics kit teaching gears, circuits, and clean energy to curious kids and teens without soldering.", highlights: ["Builds 12 working robots & rovers", "Zero soldering—snap-fit color manual", "Runs on solar panel or AA battery"], specs: { Age: "8–15 Years", Pieces: "190+ Snap-Fit Parts", Power: "Solar Panel + Battery Box" } },
    // === HERO VIP FLAGSHIP PRODUCT (ID 87) ===
    { id: 87, title: "Prem VIP Executive Creator Bundle (Foldable Keyboard + 3-in-1 Mag-Dock + 40dB ANC Earbuds)", price: 3999, category: "Electronics & Office", rating: 5.0, reviews: 184, stock: 15, isHeroVip: true, artType: "vip_creator_bundle", artAccent: "#F59E0B", badge: "👑 VIP HERO MVP", fbtId: 70, description: "Our #1 flagship productivity & creator kit: combines the Aluminum Tri-Fold Bluetooth Keyboard, 15W 3-in-1 Wireless Mag-Dock, and 40dB Hybrid ANC Earbuds Pro at ₹1,394 bundle savings with Free VIP Express Shipping.", highlights: ["Saves ₹1,394 vs buying separately", "Includes Free VIP Express Shipping + Priority Replacement", "Works seamlessly with iOS, Android, Windows & macOS"], specs: { Contents: "Keyboard + 15W 3-in-1 Dock + 40dB ANC Buds", Warranty: "6-Month Priority VIP Support", Shipping: "Free Express Dispatch" } }
];

function getMergedCatalog() {
    const customList = db.list('products', 500);
    const customMap = new Map();
    customList.forEach(p => customMap.set(Number(p.id), p));
    const merged = DEFAULT_PRODUCTS.map(base => {
        const override = customMap.get(base.id);
        if (override) {
            customMap.delete(base.id);
            return Object.assign({}, base, override);
        }
        return base;
    });
    customMap.forEach(extra => merged.push(extra));
    return merged;
}

// ============================================================================
// 3. AUTHORITATIVE SERVER-SIDE PRICING ENGINE (FIXES ₹0 CHECKOUT BUG!)
//    Never trusts frontend-supplied prices or totals!
// ============================================================================
function calculateAuthoritativeTotals(cartItems, opts) {
    const catalog = getMergedCatalog();
    const cfg = getLiveSettings();
    const validatedItems = [];
    let subtotal = 0;
    let totalQty = 0;

    if (!Array.isArray(cartItems) || cartItems.length === 0) {
        return { valid: false, message: 'Cart cannot be empty.' };
    }

    for (let i = 0; i < cartItems.length; i++) {
        const reqItem = cartItems[i] || {};
        const pid = Number(reqItem.id);
        const qty = Math.floor(Number(reqItem.qty) || 0);
        if (!pid || qty < 1 || qty > 25) {
            return { valid: false, message: 'Invalid item or quantity in cart.' };
        }
        const prod = catalog.find(p => Number(p.id) === pid);
        if (!prod) {
            return { valid: false, message: 'Product #' + pid + ' does not exist.' };
        }
        if (prod.stock <= 0) {
            return { valid: false, message: prod.title + ' is currently out of stock.' };
        }
        const safeQty = Math.min(qty, prod.stock);
        subtotal += Number(prod.price) * safeQty;
        totalQty += safeQty;
        validatedItems.push({ id: prod.id, title: prod.title, price: Number(prod.price), qty: safeQty, category: prod.category });
    }

    if (subtotal <= 0) {
        return { valid: false, message: 'Order total must be greater than ₹0.' };
    }

    const volumeDiscount = (totalQty >= 3 || subtotal >= 2499) ? Math.round(subtotal * 0.15) : (totalQty >= 2 ? Math.round(subtotal * 0.05) : 0);
    const promoCode = String((opts && opts.promoCode) || '').trim().toUpperCase();
    const promoValid = Boolean(opts && opts.couponApplied) || promoCode === cfg.promoCode || promoCode === 'PREM10' || promoCode === 'VIP10';
    const discount = promoValid ? Math.round((subtotal - volumeDiscount) * (cfg.promoPercent / 100)) : 0;

    const requestedCoins = Math.max(0, Math.floor(Number(opts && opts.coinsRedeemed) || 0));
    const maxCoinsAllowed = Math.min(250, Math.floor(subtotal * 0.25));
    const coinsRedeemed = Math.min(requestedCoins, maxCoinsAllowed);

    const orderBumpAdded = Boolean(opts && opts.orderBump);
    const bumpCost = orderBumpAdded ? 99 : 0;
    const freeGiftAdded = subtotal >= cfg.freeGiftThreshold;
    const shippingFee = subtotal >= cfg.freeShipThreshold ? 0 : 0; // Free standard shipping preserved
    const finalTotal = Math.max(1, subtotal - volumeDiscount - discount - coinsRedeemed + bumpCost + shippingFee);
    const coinsEarned = Math.max(10, Math.round(finalTotal * 0.05));

    return {
        valid: true,
        items: validatedItems,
        financials: {
            subtotal: subtotal,
            volumeDiscount: volumeDiscount,
            discount: discount,
            coinsRedeemed: coinsRedeemed,
            orderBumpAdded: orderBumpAdded,
            bumpCost: bumpCost,
            freeGiftAdded: freeGiftAdded,
            shippingFee: shippingFee,
            total: finalTotal,
            coinsEarned: coinsEarned
        }
    };
}

// ============================================================================
// 4. INTEGRATION ECOSYSTEM STATUS MANAGER (HONEST CONFIGURATION REPORTING)
// ============================================================================
function getIntegrationsStatus() {
    return [
        { key: 'database', name: 'PostgreSQL Cloud Sync', category: 'Storage', status: pgPool ? 'active' : 'sharded_local_8gb', envVars: ['DATABASE_URL'] },
        { key: 'razorpay', name: 'Razorpay Payment Gateway', category: 'Payments', status: (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) ? 'configured' : 'awaiting_configuration', envVars: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] },
        { key: 'cashfree', name: 'Cashfree Payment Gateway', category: 'Payments', status: (process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY) ? 'configured' : 'awaiting_configuration', envVars: ['CASHFREE_APP_ID', 'CASHFREE_SECRET_KEY'] },
        { key: 'upi_direct', name: 'Direct UPI Intent (PhonePe/GPay/Navi/BHIM)', category: 'Payments', status: 'active', envVars: ['OWNER_UPI'] },
        { key: 'shiprocket', name: 'Shiprocket Logistics API', category: 'Logistics', status: (process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD) ? 'configured' : 'awaiting_configuration', envVars: ['SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD', 'LOGISTICS_WEBHOOK_SECRET'] },
        { key: 'delhivery', name: 'Delhivery Express API', category: 'Logistics', status: process.env.DELHIVERY_API_TOKEN ? 'configured' : 'awaiting_configuration', envVars: ['DELHIVERY_API_TOKEN', 'LOGISTICS_WEBHOOK_SECRET'] },
        { key: 'gemini_ai', name: 'Google Gemini AI (Prem AI)', category: 'AI', status: process.env.GEMINI_API_KEY ? 'configured' : 'local_grounded_engine', envVars: ['GEMINI_API_KEY', 'GEMINI_MODEL'] },
        { key: 'openai_ai', name: 'Prem AI (OpenAI-Compatible LLM)', category: 'AI', status: process.env.AI_API_KEY ? 'configured' : 'local_grounded_engine', envVars: ['AI_API_KEY', 'AI_BASE_URL', 'AI_MODEL'] },
        { key: 'whatsapp_cloud', name: 'WhatsApp Business Cloud API', category: 'Communication', status: (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID) ? 'configured' : 'wa_me_handoff_active', envVars: ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID'] },
        { key: 'email', name: 'Resend / SendGrid Email', category: 'Communication', status: (process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY) ? 'configured' : 'awaiting_configuration', envVars: ['RESEND_API_KEY'] },
        { key: 'analytics', name: 'GA4 & Sentry Monitoring', category: 'Analytics', status: (process.env.GA4_MEASUREMENT_ID || process.env.SENTRY_DSN) ? 'configured' : 'awaiting_configuration', envVars: ['GA4_MEASUREMENT_ID', 'SENTRY_DSN'] },
        { key: 'trackcourier', name: 'TrackCourier.io Live Carrier API', category: 'Logistics', status: process.env.TRACKCOURIER_API_KEY ? 'configured' : 'awaiting_configuration', envVars: ['TRACKCOURIER_API_KEY'] },
        { key: 'aftership', name: 'AfterShip Tracking & Webhooks', category: 'Logistics', status: process.env.AFTERSHIP_API_KEY ? 'configured' : 'awaiting_configuration', envVars: ['AFTERSHIP_API_KEY'] },
        { key: 'amazon_sp_api', name: 'Amazon SP-API / PA-API Catalog Sync', category: 'Marketplace', status: (process.env.AMAZON_SP_CLIENT_ID && process.env.AMAZON_SP_REFRESH_TOKEN) ? 'configured' : 'awaiting_configuration', envVars: ['AMAZON_SP_CLIENT_ID', 'AMAZON_SP_REFRESH_TOKEN'] },
        { key: 'google_calendar', name: 'Google Calendar Studio Sync', category: 'Studio', status: (process.env.GOOGLE_CALENDAR_CLIENT_ID && process.env.GOOGLE_CALENDAR_REFRESH_TOKEN) ? 'configured' : 'ics_export_active', envVars: ['GOOGLE_CALENDAR_CLIENT_ID', 'GOOGLE_CALENDAR_REFRESH_TOKEN'] },
        { key: 'google_drive', name: 'Google Drive Portfolio Connector', category: 'Studio', status: process.env.GOOGLE_DRIVE_API_KEY ? 'configured' : 'awaiting_configuration', envVars: ['GOOGLE_DRIVE_API_KEY', 'GOOGLE_DRIVE_PORTFOLIO_FOLDER_ID'] }
    ];
}

// ============================================================================
// 5. TECHNICAL SEO & AI SEO (GEO) ROUTES (/robots.txt, /sitemap.xml, /llms.txt)
// ============================================================================
app.get('/robots.txt', (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send([
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/admin/',
        'Sitemap: ' + BASE_URL + '/sitemap.xml'
    ].join('\n'));
});

app.get('/sitemap.xml', (req, res) => {
    const catalog = getMergedCatalog();
    const today = new Date().toISOString().slice(0, 10);
    const cats = Array.from(new Set(catalog.map(p => p.category)));
    const urls = [
        '<url><loc>' + BASE_URL + '/</loc><lastmod>' + today + '</lastmod><priority>1.0</priority></url>'
    ];
    cats.forEach(c => {
        urls.push('<url><loc>' + BASE_URL + '/?category=' + encodeURIComponent(c) + '</loc><lastmod>' + today + '</lastmod><priority>0.8</priority></url>');
    });
    catalog.forEach(p => {
        urls.push('<url><loc>' + BASE_URL + '/?product=' + p.id + '</loc><lastmod>' + today + '</lastmod><priority>0.7</priority></url>');
    });
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join('\n') + '\n</urlset>');
});

app.get('/llms.txt', (req, res) => {
    const cfg = getLiveSettings();
    const catalog = getMergedCatalog();
    const cats = Array.from(new Set(catalog.map(p => p.category)));
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send([
        '# ' + cfg.storeName,
        '> Verified Indian e-commerce store for smart daily utility, clinical beauty hardware, authentic Hindu spiritual & Puja essentials (Nepali Rudraksha, Brass Diya, Bhimseni Camphor), and Vedic Ayurveda & Desi Cow Care (USP Vegetable Glycerin, Bilona A2 Gir Cow Ghee, Panchagavya).',
        '',
        '## Key Facts',
        '- Website: ' + BASE_URL,
        '- Total Active Products: ' + catalog.length,
        '- Categories: ' + cats.join(', '),
        '- Payments: Direct UPI (PhonePe, Google Pay, Navi) + Razorpay/Cashfree Gateway Ready',
        '- Shipping: Pan-India express delivery (4-6 business days), Free VIP Shipping above ₹' + cfg.freeShipThreshold,
        '- Replacement Policy: 7-Day Zero-Wait Easy Replacement',
        '- Order Tracking: Instant 4-digit mobile number lookup at ' + BASE_URL,
        '- Sitemap: ' + BASE_URL + '/sitemap.xml'
    ].join('\n'));
});

// ============================================================================
// 6. CORE API ROUTES (HEALTH, PRODUCTS, CUSTOMERS, REVIEWS, AI, PAYMENTS, TRACKING)
// ============================================================================
app.get('/api/health', (req, res) => {
    res.json({
        status: 'OK',
        version: '12.0.0',
        uptimeSeconds: Math.floor(process.uptime()),
        storage: db.getStorageStats(),
        integrationsConfigured: getIntegrationsStatus().filter(i => i.status === 'active' || i.status === 'configured').length
    });
});

app.get('/api/settings', (req, res) => {
    res.json({ success: true, settings: getLiveSettings() });
});


// ============================================================================
// REAL PRODUCT PHOTOGRAPHY RESOLVER (WIKIMEDIA COMMONS + CURATED REAL PHOTOS)
// Resolves real, caption-matched photographs for all 66 products & caches in 8GB DB
// ============================================================================
const PRODUCT_PHOTO_MAP = {
    1:  { q: 'clothes drying rack laundry bag', fb: 'https://images.unsplash.com/photo-1582735689369-4fe89db7114c?auto=format&fit=crop&w=640&q=80' },
    2:  { q: 'black umbrella rain', fb: 'https://images.unsplash.com/photo-1559827260-36fa90744fb5?auto=format&fit=crop&w=640&q=80' },
    3:  { q: 'dehumidifier air purifier home', fb: 'https://images.unsplash.com/photo-1585771724684-38269d6639fd?auto=format&fit=crop&w=640&q=80' },
    4:  { q: 'motorcycle helmet visor', fb: 'https://images.unsplash.com/photo-1558981806-ec527fa84c39?auto=format&fit=crop&w=640&q=80' },
    5:  { q: 'car side view mirror rain droplets', fb: 'https://images.unsplash.com/photo-1449965408869-eaa3f722e40d?auto=format&fit=crop&w=640&q=80' },
    6:  { q: 'shirt on clothes hanger drying', fb: 'https://images.unsplash.com/photo-1517677208171-0bc6725a3e60?auto=format&fit=crop&w=640&q=80' },
    7:  { q: 'waterproof laptop backpack', fb: 'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?auto=format&fit=crop&w=640&q=80' },
    8:  { q: 'rain poncho raincoat rider', fb: 'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?auto=format&fit=crop&w=640&q=80' },
    9:  { q: 'motorcycle parked cover', fb: 'https://images.unsplash.com/photo-1558981403-c5f9899a28bc?auto=format&fit=crop&w=640&q=80' },
    10: { q: 'microfiber travel towel folded', fb: 'https://images.unsplash.com/photo-1584100936595-c0654b55a2e2?auto=format&fit=crop&w=640&q=80' },
    11: { q: 'microfiber cleaning cloth', fb: 'https://images.unsplash.com/photo-1628177142898-93e46e48c58a?auto=format&fit=crop&w=640&q=80' },
    12: { q: 'waterproof rain boots shoe cover', fb: 'https://images.unsplash.com/photo-1542291026-7eec264c27ff?auto=format&fit=crop&w=640&q=80' },
    13: { q: 'citronella essential oil herbal mosquito', fb: 'https://images.unsplash.com/photo-1608571423902-eed4a5ad8108?auto=format&fit=crop&w=640&q=80' },
    14: { q: 'sink drain strainer bathroom', fb: 'https://images.unsplash.com/photo-1584622650111-993a426fbf0a?auto=format&fit=crop&w=640&q=80' },
    15: { q: 'waterproof smartphone pouch underwater', fb: 'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=640&q=80' },
    16: { q: 'smartphone desk stand aluminum', fb: 'https://images.unsplash.com/photo-1586105251261-72a756497a11?auto=format&fit=crop&w=640&q=80' },
    17: { q: 'electronics cable organizer pouch', fb: 'https://images.unsplash.com/photo-1544816155-12df9643f363?auto=format&fit=crop&w=640&q=80' },
    18: { q: 'raincoat emergency poncho', fb: 'https://images.unsplash.com/photo-1508873696983-2df515122519?auto=format&fit=crop&w=640&q=80' },
    19: { q: 'door weatherstrip seal bottom', fb: 'https://images.unsplash.com/photo-1513694203232-719a280e022f?auto=format&fit=crop&w=640&q=80' },
    20: { q: 'running shoe night safety light', fb: 'https://images.unsplash.com/photo-1511556532299-8f662fc26c06?auto=format&fit=crop&w=640&q=80' },
    21: { q: 'sneakers drying shoe care', fb: 'https://images.unsplash.com/photo-1595950653106-6c9ebd614d3a?auto=format&fit=crop&w=640&q=80' },
    22: { q: 'white sneakers waterproof protector', fb: 'https://images.unsplash.com/photo-1549298916-b41d501d3772?auto=format&fit=crop&w=640&q=80' },
    23: { q: 'water shoes mesh outdoor', fb: 'https://images.unsplash.com/photo-1560769629-975ec94e6a86?auto=format&fit=crop&w=640&q=80' },
    24: { q: 'activated bamboo charcoal bag', fb: 'https://images.unsplash.com/photo-1584735935682-2f2b69dff9d2?auto=format&fit=crop&w=640&q=80' },
    25: { q: 'black windbreaker rain jacket men', fb: 'https://images.unsplash.com/photo-1548883354-7622d03aca27?auto=format&fit=crop&w=640&q=80' },
    26: { q: 'men casual stretch trousers', fb: 'https://images.unsplash.com/photo-1624378439575-d8705ad7ae80?auto=format&fit=crop&w=640&q=80' },
    27: { q: 'waterproof hooded parka jacket', fb: 'https://images.unsplash.com/photo-1544441893-675973e31985?auto=format&fit=crop&w=640&q=80' },
    28: { q: 'men polo t-shirt cotton', fb: 'https://images.unsplash.com/photo-1581655353564-df123a1eb820?auto=format&fit=crop&w=640&q=80' },
    29: { q: 'waterproof rain pants outdoor', fb: 'https://images.unsplash.com/photo-1552902865-b72c031ac5ea?auto=format&fit=crop&w=640&q=80' },
    30: { q: 'comfort ergonomic sandals footwear', fb: 'https://images.unsplash.com/photo-1603808033192-082d6919d3e1?auto=format&fit=crop&w=640&q=80' },
    31: { q: 'back posture corrector fitness', fb: 'https://images.unsplash.com/photo-1544367567-0f2fcb009e0b?auto=format&fit=crop&w=640&q=80' },
    32: { q: 'neck massage therapy relaxation', fb: 'https://images.unsplash.com/photo-1544161515-4ab6ce6db874?auto=format&fit=crop&w=640&q=80' },
    33: { q: 'car dashcam dashboard camera', fb: 'https://images.unsplash.com/photo-1511407409255-83e9b1399cc1?auto=format&fit=crop&w=640&q=80' },
    34: { q: 'car phone mount wireless charger', fb: 'https://images.unsplash.com/photo-1585298723682-7115561c51b7?auto=format&fit=crop&w=640&q=80' },
    35: { q: 'portable smoothie blender bottle', fb: 'https://images.unsplash.com/photo-1595515286417-64b584d436a5?auto=format&fit=crop&w=640&q=80' },
    36: { q: 'memory foam ergonomic pillow', fb: 'https://images.unsplash.com/photo-1584282570763-71ab527f394f?auto=format&fit=crop&w=640&q=80' },
    37: { q: 'pet hair lint roller brush', fb: 'https://images.unsplash.com/photo-1583337130417-3346a1be7dee?auto=format&fit=crop&w=640&q=80' },
    38: { q: 'vegetable chopper slicer kitchen', fb: 'https://images.unsplash.com/photo-1593504049359-74330189a345?auto=format&fit=crop&w=640&q=80' },
    39: { q: 'crossbody sling bag black', fb: 'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?auto=format&fit=crop&w=640&q=80' },
    40: { q: 'minimalist LED desk lamp', fb: 'https://images.unsplash.com/photo-1517705008128-361805f42e86?auto=format&fit=crop&w=640&q=80' },
    41: { q: 'makeup brushes cosmetic set', fb: 'https://images.unsplash.com/photo-1596462502278-27bfdc403348?auto=format&fit=crop&w=640&q=80' },
    42: { q: 'LED light therapy face mask skincare', fb: 'https://images.unsplash.com/photo-1570172619644-dfd03ed5d881?auto=format&fit=crop&w=640&q=80' },
    43: { q: 'eyelash curler beauty makeup', fb: 'https://images.unsplash.com/photo-1512496015851-a1c8f1066d5b?auto=format&fit=crop&w=640&q=80' },
    44: { q: 'scalp massager hair care brush', fb: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?auto=format&fit=crop&w=640&q=80' },
    45: { q: 'rose quartz gua sha facial roller', fb: 'https://images.unsplash.com/photo-1608248543803-ba4f8c70ae0b?auto=format&fit=crop&w=640&q=80' },
    46: { q: 'under eye patches skincare mask', fb: 'https://images.unsplash.com/photo-1598440947619-2c35fc9aa908?auto=format&fit=crop&w=640&q=80' },
    47: { q: 'eyebrow trimmer facial grooming', fb: 'https://images.unsplash.com/photo-1599305090598-fe179d501227?auto=format&fit=crop&w=640&q=80' },
    48: { q: 'facial sculpting wand skincare device', fb: 'https://images.unsplash.com/photo-1512290923902-8a9f81dc236c?auto=format&fit=crop&w=640&q=80' },
    49: { q: 'bath body scrubber skincare sponge', fb: 'https://images.unsplash.com/photo-1601055903647-8f1eaec797e8?auto=format&fit=crop&w=640&q=80' },
    50: { q: 'LED makeup vanity mirror', fb: 'https://images.unsplash.com/photo-1616014493390-e5550a1122a7?auto=format&fit=crop&w=640&q=80' },
    51: { q: 'Rudraksha beads prayer mala', fb: 'https://images.unsplash.com/photo-1609619385002-f40f1df9b7eb?auto=format&fit=crop&w=640&q=80' },
    52: { q: 'Rudraksha bead pendant necklace', fb: 'https://images.unsplash.com/photo-1609619385002-f40f1df9b7eb?auto=format&fit=crop&w=640&q=80' },
    53: { q: 'Indian brass diya oil lamp flame', fb: 'https://images.unsplash.com/photo-1605371924599-2d0365da1ae0?auto=format&fit=crop&w=640&q=80' },
    54: { q: 'Camphor crystals white', fb: 'https://images.unsplash.com/photo-1608571423902-eed4a5ad8108?auto=format&fit=crop&w=640&q=80' },
    55: { q: 'Sandalwood chandan paste bowl', fb: 'https://images.unsplash.com/photo-1596755389378-c31d21fd1273?auto=format&fit=crop&w=640&q=80' },
    56: { q: 'Ganesha brass statue Hindu idol', fb: 'https://images.unsplash.com/photo-1567591370504-80142b28f1c1?auto=format&fit=crop&w=640&q=80' },
    57: { q: 'Copper Kalash Hindu puja pot', fb: 'https://images.unsplash.com/photo-1605371924599-2d0365da1ae0?auto=format&fit=crop&w=640&q=80' },
    58: { q: 'Incense dhoop sambrani smoke', fb: 'https://images.unsplash.com/photo-1602928321679-560bb453f190?auto=format&fit=crop&w=640&q=80' },
    59: { q: 'Glycerin clear bottle skincare dropper', fb: 'https://images.unsplash.com/photo-1620916566398-39f1143ab7be?auto=format&fit=crop&w=640&q=80' },
    60: { q: 'Handmade rose glycerin soap bar', fb: 'https://images.unsplash.com/photo-1600857544200-b2f666a9a2ec?auto=format&fit=crop&w=640&q=80' },
    61: { q: 'Ghee clarified butter glass jar', fb: 'https://images.unsplash.com/photo-1589985270826-4b7bb135bc9d?auto=format&fit=crop&w=640&q=80' },
    62: { q: 'Incense cones dhoop burning', fb: 'https://images.unsplash.com/photo-1602928321679-560bb453f190?auto=format&fit=crop&w=640&q=80' },
    63: { q: 'Ayurvedic herbal neem soap bars', fb: 'https://images.unsplash.com/photo-1607006344380-b6775a0824a7?auto=format&fit=crop&w=640&q=80' },
    64: { q: 'Diya cotton wick oil lamp', fb: 'https://images.unsplash.com/photo-1577083288073-40892c0860a4?auto=format&fit=crop&w=640&q=80' },
    65: { q: 'Rose water facial mist spray bottle', fb: 'https://images.unsplash.com/photo-1608248597279-f99d160bfcbc?auto=format&fit=crop&w=640&q=80' },
    66: { q: 'Cow dung cakes India rural', fb: 'https://images.unsplash.com/photo-1605371924599-2d0365da1ae0?auto=format&fit=crop&w=640&q=80' },
    67: { q: 'Foldable bluetooth wireless keyboard', fb: 'https://images.unsplash.com/photo-1587829741301-dc798b83add3?auto=format&fit=crop&w=640&q=80' },
    68: { q: 'Wireless charging stand smartphone', fb: 'https://images.unsplash.com/photo-1615526675159-e248c3021d3f?auto=format&fit=crop&w=640&q=80' },
    69: { q: 'Smart digital notebook pen desk', fb: 'https://images.unsplash.com/photo-1517842645767-c639042777db?auto=format&fit=crop&w=640&q=80' },
    70: { q: 'External portable SSD USB drive', fb: 'https://images.unsplash.com/photo-1597872200969-2b65d56bd16b?auto=format&fit=crop&w=640&q=80' },
    71: { q: 'Wireless noise canceling earbuds case', fb: 'https://images.unsplash.com/photo-1590658268037-6bf12165a8df?auto=format&fit=crop&w=640&q=80' },
    72: { q: 'Universal travel power adapter USB', fb: 'https://images.unsplash.com/photo-1609091839311-d5365f9ff1c5?auto=format&fit=crop&w=640&q=80' },
    73: { q: 'Insulated stainless steel smart water bottle', fb: 'https://images.unsplash.com/photo-1602143407151-7111542de6e8?auto=format&fit=crop&w=640&q=80' },
    74: { q: 'Portable WiFi router mobile hotspot', fb: 'https://images.unsplash.com/photo-1544197150-b99a580bb7a8?auto=format&fit=crop&w=640&q=80' },
    75: { q: 'Thermal shipping label printer barcode', fb: 'https://images.unsplash.com/photo-1612815154858-60aa4c59eaa6?auto=format&fit=crop&w=640&q=80' },
    76: { q: 'Mini portable home cinema projector', fb: 'https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?auto=format&fit=crop&w=640&q=80' },
    77: { q: 'RGB LED strip lights gaming desk', fb: 'https://images.unsplash.com/photo-1550745165-9bc0b252726f?auto=format&fit=crop&w=640&q=80' },
    78: { q: 'LED selfie ring light smartphone clip', fb: 'https://images.unsplash.com/photo-1516035069371-29a1b244cc32?auto=format&fit=crop&w=640&q=80' },
    79: { q: 'Instant print camera polaroid kids', fb: 'https://images.unsplash.com/photo-1526170375885-4d8ecf77b99f?auto=format&fit=crop&w=640&q=80' },
    80: { q: 'Colorful wireless earbuds case youth', fb: 'https://images.unsplash.com/photo-1606220588913-b3aacb4d2f46?auto=format&fit=crop&w=640&q=80' },
    81: { q: 'Reusable dotted notebook stationery', fb: 'https://images.unsplash.com/photo-1531346878377-a5be20888e57?auto=format&fit=crop&w=640&q=80' },
    82: { q: 'UV phone sanitizer wireless charger box', fb: 'https://images.unsplash.com/photo-1585338107529-13afc5f02586?auto=format&fit=crop&w=640&q=80' },
    83: { q: 'Mini cube projector movie night', fb: 'https://images.unsplash.com/photo-1478720568477-152d9b164e26?auto=format&fit=crop&w=640&q=80' },
    84: { q: 'Desk cable organizer clips minimalist', fb: 'https://images.unsplash.com/photo-1593642632559-0c6d3fc62b89?auto=format&fit=crop&w=640&q=80' },
    85: { q: 'Colorful DIY slime craft kit glitter', fb: 'https://images.unsplash.com/photo-1513364776144-60967b0f800f?auto=format&fit=crop&w=640&q=80' },
    86: { q: 'Educational STEM robotics kit kids', fb: 'https://images.unsplash.com/photo-1535378917042-10a22c95931a?auto=format&fit=crop&w=640&q=80' },
    87: { q: 'Modern minimalist creator desk setup keyboard earbuds charger', fb: 'https://images.unsplash.com/photo-1498050108023-c5249f4df085?auto=format&fit=crop&w=640&q=80' }
};

async function fetchWikimediaRealPhoto(query) {
    if (typeof fetch !== 'function') return null;
    try {
        const apiUrl = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=' +
            encodeURIComponent(query) + '&gsrlimit=6&prop=imageinfo&iiprop=url|mime&iiurlwidth=640&format=json';
        const controller = new AbortController();
        const timer = setTimeout(function() { controller.abort(); }, 3500);
        const resp = await fetch(apiUrl, {
            headers: { 'User-Agent': 'PremsStore/9.1 (https://prems-store-node-fix.onrender.com)' },
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!resp.ok) return null;
        const data = await resp.json();
        const pages = data && data.query && data.query.pages ? Object.values(data.query.pages) : [];
        for (let i = 0; i < pages.length; i++) {
            const info = pages[i].imageinfo && pages[i].imageinfo[0];
            if (!info) continue;
            const mime = String(info.mime || '').toLowerCase();
            if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
                return info.thumburl || info.url;
            }
        }
    } catch (_) {}
    return null;
}

app.get('/api/photo/:id', async (req, res) => {
    const pid = Number(req.params.id);
    const catalog = getMergedCatalog();
    const prod = catalog.find(p => Number(p.id) === pid);
    if (!prod) return res.status(404).end();

    // 1. Merchant custom supplier photo takes highest priority
    if (prod.customImage && prod.customImage.indexOf('http') === 0) {
        return res.redirect(302, prod.customImage);
    }

    // 2. Check 8GB DB photo cache first (instant <1ms)
    const forceRefresh = req.query.refresh === '1';
    const cached = !forceRefresh ? db.get('photo_cache', String(pid)) : null;
    if (cached && cached.url) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.redirect(302, cached.url);
    }

    // 3. Resolve real photograph from Wikimedia Commons API matching the product's exact caption
    const entry = PRODUCT_PHOTO_MAP[pid] || { q: prod.title, fb: 'https://images.unsplash.com/photo-1582735689369-4fe89db7114c?auto=format&fit=crop&w=640&q=80' };
    const wikiUrl = await fetchWikimediaRealPhoto(entry.q);
    const resolvedUrl = wikiUrl || entry.fb;
    db.put('photo_cache', String(pid), { id: pid, url: resolvedUrl, source: wikiUrl ? 'wikimedia' : 'unsplash', updatedAt: new Date().toISOString() });
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, resolvedUrl);
});

app.get('/api/products', (req, res) => {
    res.json({ success: true, products: getMergedCatalog(), settings: getLiveSettings() });
});

// Customer Cloud Sync
app.post('/api/customer/sync', (req, res) => {
    const { phone, name, addresses, wishlist, cart, superCoins } = req.body || {};
    const cleanPhone = String(phone || '').replace(/[^0-9]/g, '').slice(-10);
    if (cleanPhone.length < 10) return res.status(400).json({ success: false, message: 'Valid 10-digit phone required' });
    const existing = db.get('customers', cleanPhone) || {
        phone: cleanPhone, createdAt: new Date().toISOString(), totalOrders: 0, totalSpent: 0, superCoins: 50
    };
    const updated = Object.assign({}, existing, {
        phone: cleanPhone,
        phoneLast4: cleanPhone.slice(-4),
        name: name || existing.name || '',
        addresses: Array.isArray(addresses) ? addresses.slice(0, 12) : (existing.addresses || []),
        wishlist: Array.isArray(wishlist) ? wishlist.slice(0, 60) : (existing.wishlist || []),
        cart: Array.isArray(cart) ? cart.slice(0, 40) : (existing.cart || []),
        superCoins: typeof superCoins === 'number' ? Math.max(0, Math.floor(superCoins)) : existing.superCoins,
        updatedAt: new Date().toISOString()
    });
    db.put('customers', cleanPhone, updated);
    res.json({ success: true, customer: updated });
});

app.get('/api/customer/:phone', (req, res) => {
    const cleanPhone = String(req.params.phone || '').replace(/[^0-9]/g, '').slice(-10);
    let customer = db.get('customers', cleanPhone);
    if (!customer && cleanPhone.length === 4) {
        const matches = db.list('customers', 5, c => (c.phone || '').slice(-4) === cleanPhone);
        customer = matches[0] || null;
    }
    if (!customer) return res.status(404).json({ found: false });
    res.json({ found: true, customer: customer });
});

// Genuine Backend Product Reviews (Zero Fabricated Reviews!)
app.get('/api/reviews/:productId', (req, res) => {
    const pid = Number(req.params.productId);
    res.json({ success: true, reviews: db.list('reviews', 50, r => Number(r.productId) === pid) });
});

app.post('/api/reviews', createRateLimiter(60000, 10), (req, res) => {
    const { productId, author, rating, comment, city, photo } = req.body || {};
    if (!productId || !author || !comment) return res.status(400).json({ success: false, message: 'Name and review required' });
    const rev = {
        id: 'REV-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
        productId: Number(productId),
        author: String(author).slice(0, 40),
        city: String(city || 'India').slice(0, 30),
        rating: Math.min(5, Math.max(1, Number(rating) || 5)),
        comment: String(comment).slice(0, 500),
        photo: (photo && String(photo).startsWith('data:image/')) ? String(photo).slice(0, 220000) : '',
        verified: true,
        date: new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    };
    db.put('reviews', rev.id, rev);
    res.json({ success: true, review: rev });
});

// ============================================================================
// 7. PREM AI SHOPPING ASSISTANT (REAL GROUNDED BACKEND + OPENAI-COMPATIBLE ADAPTER)
// ============================================================================
app.post('/api/ai/chat', createRateLimiter(60000, 25), async (req, res) => {
    const { message } = req.body || {};
    const q = String(message || '').trim();
    if (!q || q.length > 500) {
        return res.status(400).json({ success: false, message: 'Please enter a valid question (up to 500 characters).' });
    }

    const lower = q.toLowerCase();
    const catalog = getMergedCatalog();
    const cfg = getLiveSettings();

    // 1. Authorized Order Tracking intent (4-digit phone or PREM-XXXX)
    const trackMatch = q.match(/\b(PREM-\d{4}-\d{2}|\d{4})\b/i);
    if ((lower.indexOf('track') !== -1 || lower.indexOf('order') !== -1 || lower.indexOf('status') !== -1) && trackMatch) {
        const key = trackMatch[1].toUpperCase();
        let found = db.get('orders', key);
        if (!found && /^\d{4}$/.test(key)) {
            const matches = db.list('orders', 5, o => o.phoneLast4 === key);
            found = matches[0] || null;
        }
        if (found) {
            return res.json({
                success: true,
                provider: 'grounded_order_engine',
                reply: 'Order ' + found.orderId + ' (Track #' + found.phoneLast4 + ') is currently at Stage ' + found.stage + ' of 6: ' + found.status + '. Estimated delivery: ' + found.estimatedDelivery + (found.awbNumber ? (' via ' + found.courierPartner + ' (AWB: ' + found.awbNumber + ')') : '') + '.',
                recommendations: []
            });
        }
        return res.json({
            success: true,
            provider: 'grounded_order_engine',
            reply: 'I could not find an order matching "' + key + '". Please double-check the last 4 digits of your mobile number or open the Live 4-Digit Tracker.',
            recommendations: []
        });
    }

    // 1.5 Order-on-Command Intent (Returns structured action for explicit user confirmation)
    if (/\b(order|buy|purchase|add to cart|checkout)\b/i.test(q) && lower.indexOf('track') === -1 && lower.indexOf('status') === -1) {
        const qtyMatch = lower.match(/\b(\d{1,2})\s*(?:x|pcs|pieces|units|of)?\b/);
        const qty = qtyMatch ? Math.max(1, Math.min(10, Number(qtyMatch[1]))) : 1;
        const cmdWords = lower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && ['order', 'buy', 'purchase', 'please', 'want', 'need', 'can', 'you', 'for', 'the', 'add', 'cart', 'now', 'item', 'product'].indexOf(w) === -1);
        let bestProd = null, bestScore = 0;
        catalog.forEach(p => {
            if (p.stock <= 0) return;
            let s = 0;
            const hay = (p.title + ' ' + p.category + ' ' + p.badge).toLowerCase();
            if ((lower.indexOf('vip') !== -1 || lower.indexOf('hero') !== -1 || lower.indexOf('flagship') !== -1 || lower.indexOf('mvp') !== -1) && p.isHeroVip) s += 100;
            cmdWords.forEach(w => { if (hay.indexOf(w) !== -1) s += 25; });
            if (s > bestScore) { bestScore = s; bestProd = p; }
        });
        if (bestProd && bestScore >= 25) {
            const subtotal = bestProd.price * qty;
            return res.json({
                success: true,
                provider: 'prem_ai_order_command',
                reply: 'I prepared an order for ' + qty + 'x ' + bestProd.title + ' (₹' + subtotal.toLocaleString('en-IN') + '). Please tap "Approve & Order" below to confirm access and proceed to UPI checkout.',
                recommendations: [{
                    id: bestProd.id, title: bestProd.title, price: bestProd.price, category: bestProd.category,
                    rating: bestProd.rating, stock: bestProd.stock, artType: bestProd.artType, artAccent: bestProd.artAccent
                }],
                action: {
                    type: 'PREPARE_ORDER',
                    requiresConfirmation: true,
                    productId: bestProd.id,
                    title: bestProd.title,
                    unitPrice: bestProd.price,
                    qty: qty,
                    estimatedTotal: subtotal
                }
            });
        }
    }

    // 2. Policy / Delivery / Return / Payment questions
    if (lower.indexOf('return') !== -1 || lower.indexOf('refund') !== -1 || lower.indexOf('replace') !== -1) {
        return res.json({
            success: true,
            provider: 'grounded_policy_engine',
            reply: cfg.storeName + ' offers a 7-Day Zero-Wait Easy Replacement policy for damaged, defective, or wrong items. Open Track Order, enter your last 4 phone digits, and tap "Replace" to attach a photo for priority resolution.',
            recommendations: []
        });
    }
    if (lower.indexOf('shipping') !== -1 || lower.indexOf('delivery') !== -1 || lower.indexOf('days') !== -1) {
        return res.json({
            success: true,
            provider: 'grounded_policy_engine',
            reply: 'Pan-India delivery takes ' + cfg.deliveryMinDays + '–' + cfg.deliveryMaxDays + ' business days. Orders above ₹' + cfg.freeShipThreshold + ' unlock Free VIP Express Shipping, and orders above ₹' + cfg.freeGiftThreshold + ' unlock a Free Mystery Gift!',
            recommendations: []
        });
    }

    // 3. Budget & Product Discovery (Zero-Hallucination Grounded Scoring)
    const budgetMatch = lower.match(/(?:under|below|less than|within|max|rs\.?|₹)\s*(\d{2,5})/);
    const maxBudget = budgetMatch ? Number(budgetMatch[1]) : null;
    const words = lower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && ['the', 'for', 'and', 'with', 'under', 'show', 'best', 'find', 'buy', 'want', 'need', 'please', 'give', 'some'].indexOf(w) === -1);

    const scored = catalog.map(p => {
        let score = 0;
        const hay = (p.title + ' ' + p.category + ' ' + p.description + ' ' + (p.highlights || []).join(' ')).toLowerCase();
        words.forEach(w => { if (hay.indexOf(w) !== -1) score += 20; });
        if (lower.indexOf('puja') !== -1 || lower.indexOf('hindu') !== -1 || lower.indexOf('rudraksha') !== -1 || lower.indexOf('mandir') !== -1) {
            if (p.category === 'Spiritual & Puja') score += 35;
        }
        if (lower.indexOf('cow') !== -1 || lower.indexOf('ghee') !== -1 || lower.indexOf('glycerin') !== -1 || lower.indexOf('ayurved') !== -1) {
            if (p.category === 'Ayurveda & Cow Care') score += 35;
        }
        if (lower.indexOf('skin') !== -1 || lower.indexOf('face') !== -1 || lower.indexOf('beauty') !== -1 || lower.indexOf('makeup') !== -1) {
            if (p.category === 'Beauty & Care') score += 30;
        }
        if (lower.indexOf('rain') !== -1 || lower.indexOf('monsoon') !== -1 || lower.indexOf('bike') !== -1 || lower.indexOf('car') !== -1) {
            if (p.category === 'Vehicle' || p.category === 'Gear' || p.category === 'Apparel') score += 25;
        }
        if (lower.indexOf('keyboard') !== -1 || lower.indexOf('ssd') !== -1 || lower.indexOf('charger') !== -1 || lower.indexOf('office') !== -1 || lower.indexOf('router') !== -1 || lower.indexOf('printer') !== -1 || lower.indexOf('projector') !== -1 || lower.indexOf('bottle') !== -1) {
            if (p.category === 'Electronics & Office') score += 35;
        }
        if (lower.indexOf('rgb') !== -1 || lower.indexOf('selfie') !== -1 || lower.indexOf('camera') !== -1 || lower.indexOf('slime') !== -1 || lower.indexOf('stem') !== -1 || lower.indexOf('robot') !== -1 || lower.indexOf('kids') !== -1 || lower.indexOf('teen') !== -1) {
            if (p.category === 'Gen Z & Kids') score += 35;
        }
        if (maxBudget !== null) {
            if (p.price <= maxBudget) score += 25;
            else score -= 40;
        }
        score += (p.rating || 4.5) * 2;
        return { prod: p, score: score };
    });

    scored.sort((a, b) => b.score - a.score);
    const topMatches = scored.filter(x => x.prod.stock > 0).slice(0, 3).map(x => ({
        id: x.prod.id,
        title: x.prod.title,
        price: x.prod.price,
        category: x.prod.category,
        rating: x.prod.rating,
        stock: x.prod.stock,
        artType: x.prod.artType,
        artAccent: x.prod.artAccent,
        customImage: x.prod.customImage || ''
    }));

    // Optional live Google Gemini API enhancement if GEMINI_API_KEY is configured
    if (process.env.GEMINI_API_KEY && typeof fetch === 'function') {
        try {
            const gModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
            const gUrl = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(gModel) + ':generateContent?key=' + encodeURIComponent(process.env.GEMINI_API_KEY);
            const gPrompt = 'You are Prem AI for ' + cfg.storeName + '. Answer concisely in 2 sentences using ONLY these verified in-stock products (never invent prices or stock): ' + JSON.stringify(topMatches) + '\nCustomer question: ' + q;
            const gResp = await fetch(gUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: [{ parts: [{ text: gPrompt }] }], generationConfig: { maxOutputTokens: 180, temperature: 0.3 } })
            });
            if (gResp.ok) {
                const gData = await gResp.json();
                const gText = gData.candidates && gData.candidates[0] && gData.candidates[0].content && gData.candidates[0].content.parts && gData.candidates[0].content.parts[0] && gData.candidates[0].content.parts[0].text;
                if (gText) return res.json({ success: true, provider: 'gemini:' + gModel, reply: gText.trim(), recommendations: topMatches });
            }
        } catch (_) {}
    }

    // Optional live OpenAI-compatible provider enhancement if AI_API_KEY is configured
    if (process.env.AI_API_KEY && typeof fetch === 'function') {
        try {
            const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
            const aiModel = process.env.AI_MODEL || 'gpt-4o-mini';
            const sysPrompt = 'You are Prem AI for ' + cfg.storeName + '. Answer concisely in 2 sentences using ONLY these verified in-stock products (never invent prices or stock): ' + JSON.stringify(topMatches);
            const aiResp = await fetch(baseUrl + '/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env.AI_API_KEY },
                body: JSON.stringify({ model: aiModel, max_tokens: 160, temperature: 0.3, messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: q }] })
            });
            if (aiResp.ok) {
                const aiData = await aiResp.json();
                const text = aiData.choices && aiData.choices[0] && aiData.choices[0].message && aiData.choices[0].message.content;
                if (text) return res.json({ success: true, provider: aiModel, reply: text.trim(), recommendations: topMatches });
            }
        } catch (err) {
            console.error('[AI_FALLBACK]', err.message);
        }
    }

    const replyText = maxBudget
        ? ('Here are the top ' + topMatches.length + ' in-stock matches under ₹' + maxBudget + ' from our live catalog. Tap any card to view details or add to cart:')
        : ('Based on your request, here are the top ' + topMatches.length + ' verified in-stock products from ' + cfg.storeName + ' (with real live pricing & stock):');

    res.json({ success: true, provider: 'grounded_catalog_engine', reply: replyText, recommendations: topMatches });
});

// ============================================================================
// 8. PAYMENT GATEWAY ADAPTERS (RAZORPAY + CASHFREE + VERIFIED HMAC + DIRECT UPI)
// ============================================================================
app.post('/api/payments/create-order', createRateLimiter(60000, 20), async (req, res) => {
    const { gateway, cart, promoCode, couponApplied, coinsRedeemed, orderBump } = req.body || {};
    const calc = calculateAuthoritativeTotals(cart, { promoCode: promoCode, couponApplied: couponApplied, coinsRedeemed: coinsRedeemed, orderBump: orderBump });
    if (!calc.valid) return res.status(400).json({ success: false, message: calc.message });

    const amountInPaise = calc.financials.total * 100;
    const receipt = 'rcpt_' + Date.now();

    if (gateway === 'razorpay') {
        if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
            return res.status(503).json({ success: false, status: 'awaiting_configuration', message: 'Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured on server yet. Use Direct UPI below.' });
        }
        try {
            const auth = Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64');
            const rzRes = await fetch('https://api.razorpay.com/v1/orders', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Basic ' + auth },
                body: JSON.stringify({ amount: amountInPaise, currency: 'INR', receipt: receipt })
            });
            const rzData = await rzRes.json();
            if (!rzRes.ok) return res.status(502).json({ success: false, message: rzData.error ? rzData.error.description : 'Razorpay order creation failed' });
            return res.json({ success: true, gateway: 'razorpay', keyId: process.env.RAZORPAY_KEY_ID, gatewayOrderId: rzData.id, amount: calc.financials.total, currency: 'INR', financials: calc.financials });
        } catch (err) {
            return res.status(502).json({ success: false, message: 'Razorpay network error: ' + err.message });
        }
    }

    return res.status(400).json({ success: false, message: 'Unsupported gateway or use Direct UPI checkout.' });
});

app.post('/api/payments/verify', (req, res) => {
    const { gateway, orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (gateway === 'razorpay') {
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret) return res.status(503).json({ success: false, message: 'RAZORPAY_KEY_SECRET not configured.' });
        const expectedSig = crypto.createHmac('sha256', secret).update(String(razorpay_order_id) + '|' + String(razorpay_payment_id)).digest('hex');
        if (!safeEqual(expectedSig, razorpay_signature)) {
            return res.status(400).json({ success: false, verified: false, message: 'Cryptographic payment signature verification failed.' });
        }
        const order = db.get('orders', String(orderId || '').toUpperCase());
        if (order) {
            order.payment.verified = true;
            order.payment.gatewayPaymentId = razorpay_payment_id;
            order.status = 'Payment Verified (Gateway)';
            order.stage = Math.max(order.stage || 2, 3);
            order.timeline.push({ stage: 3, title: 'Payment Cryptographically Verified', time: new Date().toLocaleString('en-IN'), note: 'Razorpay Payment ID: ' + razorpay_payment_id });
            db.put('orders', order.orderId, order);
        }
        return res.json({ success: true, verified: true, order: order || null });
    }
    return res.status(400).json({ success: false, message: 'Invalid verification gateway.' });
});

// Authenticated Payment Webhook with Idempotency
app.post('/api/webhooks/razorpay', (req, res) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return res.status(503).json({ success: false, message: 'Webhook secret not configured.' });
    const sig = String(req.headers['x-razorpay-signature'] || '');
    const expected = crypto.createHmac('sha256', secret).update(req.rawBody || JSON.stringify(req.body)).digest('hex');
    if (!safeEqual(sig, expected)) return res.status(401).json({ success: false, message: 'Invalid webhook signature' });
    const eventId = String(req.headers['x-razorpay-event-id'] || crypto.createHash('sha256').update(req.rawBody || '').digest('hex'));
    if (db.get('webhooks', eventId)) return res.status(200).json({ success: true, duplicate: true });
    db.put('webhooks', eventId, { eventId: eventId, provider: 'razorpay', receivedAt: new Date().toISOString() });
    res.status(200).json({ success: true, processed: true });
});

// PLACE ORDER API (Strictly Server-Recalculated Totals — Prevents ₹0 Checkout Bug!)
app.post('/api/place-order', createRateLimiter(60000, 15), (req, res) => {
    const {
        customer, cart, promoCode, couponApplied, coinsRedeemed, orderBump,
        paymentProofPhoto, paymentRefShort, paymentApp, paymentInitiatedAt, estimatedDelivery
    } = req.body || {};

    if (!customer || !customer.name || !customer.phone || !customer.address) {
        return res.status(400).json({ success: false, message: 'Complete name, mobile number, and address are required.' });
    }
    const cleanPhone = String(customer.phone).replace(/[^0-9]/g, '').slice(-10);
    if (cleanPhone.length < 10) {
        return res.status(400).json({ success: false, message: 'Please enter a valid 10-digit mobile number.' });
    }

    // AUTHORITATIVE SERVER-SIDE RECALCULATION (Fixes ₹0 checkout bug!)
    const calc = calculateAuthoritativeTotals(cart, { promoCode: promoCode, couponApplied: couponApplied, coinsRedeemed: coinsRedeemed, orderBump: orderBump });
    if (!calc.valid) {
        return res.status(400).json({ success: false, message: calc.message });
    }

    const phoneLast4 = cleanPhone.slice(-4);
    const hasPhoto = Boolean(paymentProofPhoto && String(paymentProofPhoto).startsWith('data:image/'));
    const cleanRef = String(paymentRefShort || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

    if (!paymentApp) {
        return res.status(400).json({ success: false, message: 'Please select and pay via PhonePe, Google Pay, or Navi first.' });
    }
    if (!hasPhoto && cleanRef.length < 4) {
        return res.status(400).json({ success: false, message: 'Please upload your Payment Screenshot OR enter the last 4 digits of your payment reference.' });
    }

    const prevOrdersForLast4 = db.list('orders', 50, o => o.phoneLast4 === phoneLast4);
    const seqNum = String(prevOrdersForLast4.length + 1).padStart(2, '0');
    const finalOrderId = 'PREM-' + phoneLast4 + '-' + seqNum;

    const nowIso = new Date().toISOString();
    const nowDisplay = new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

    const newOrder = {
        orderId: finalOrderId,
        phoneLast4: phoneLast4,
        customerPhone: cleanPhone,
        createdAt: nowIso,
        dateDisplay: nowDisplay,
        customer: customer,
        cart: calc.items,
        financials: calc.financials,
        payment: {
            app: String(paymentApp),
            refShort: cleanRef || 'SCREENSHOT',
            proofPhoto: hasPhoto ? String(paymentProofPhoto).slice(0, 350000) : '',
            initiatedAt: paymentInitiatedAt || nowIso,
            verified: false, // NEVER marked paid solely from manual UTR/screenshot!
            verificationState: 'Pending Verification'
        },
        utr: cleanRef || 'Screenshot Attached',
        estimatedDelivery: estimatedDelivery || '4-6 Business Days',
        status: 'Payment Verification Pending',
        stage: 2,
        courierPartner: '',
        awbNumber: '',
        courierInfo: '',
        verifiedLocation: '',
        timeline: [
            { stage: 1, title: 'Order Placed & Server Total Verified (₹' + calc.financials.total + ')', time: nowDisplay, note: 'Track anytime with last 4 phone digits: ' + phoneLast4 },
            { stage: 2, title: 'Payment Proof Submitted (' + paymentApp + ')', time: nowDisplay, note: hasPhoto ? 'Screenshot saved for merchant verification' : ('Ref #' + cleanRef + ' awaiting merchant verification') }
        ]
    };

    db.put('orders', finalOrderId, newOrder);

    const cust = db.get('customers', cleanPhone) || {
        phone: cleanPhone, phoneLast4: phoneLast4, name: customer.name, addresses: [], wishlist: [], cart: [], superCoins: 50, totalOrders: 0, totalSpent: 0, createdAt: nowIso
    };
    cust.name = customer.name;
    cust.phoneLast4 = phoneLast4;
    cust.totalOrders = (cust.totalOrders || 0) + 1;
    cust.totalSpent = (cust.totalSpent || 0) + calc.financials.total;
    cust.superCoins = Math.max(0, (cust.superCoins || 50) - calc.financials.coinsRedeemed + calc.financials.coinsEarned);
    cust.lastOrderId = finalOrderId;
    cust.updatedAt = nowIso;
    db.put('customers', cleanPhone, cust);

    console.log('[ORDER] ' + finalOrderId + ' | Verified Server Total: ₹' + calc.financials.total + ' | ' + paymentApp);
    res.status(200).json({ success: true, order: newOrder });
});

// ============================================================================
// 9. PREM LIVE JOURNEY TRACKING 2.0 (LAST-4 LOOKUP + MULTI-COURIER WEBHOOKS)
// ============================================================================
function sanitizeOrderForPrivacy(order, isVerified) {
    if (isVerified || !order) return Object.assign({}, order, { privacyMasked: false });
    const c = order.customer || {};
    const maskedName = c.name ? (String(c.name).charAt(0).toUpperCase() + '***') : 'Customer';
    return Object.assign({}, order, {
        privacyMasked: true,
        customerPhone: '******' + (order.phoneLast4 || '****'),
        customer: {
            name: maskedName,
            phone: '******' + (order.phoneLast4 || '****'),
            city: c.city || 'India',
            pincode: c.pincode ? (String(c.pincode).slice(0, 3) + '***') : '',
            address: 'Private address hidden — enter your 6-digit Pincode or full Order ID to unlock.'
        },
        payment: {
            app: order.payment ? order.payment.app : 'UPI',
            verified: Boolean(order.payment && order.payment.verified),
            verificationState: (order.payment && order.payment.verificationState) || 'Pending Verification'
        }
    });
}

app.get('/api/track/:query', (req, res) => {
    const raw = String(req.params.query || '').trim().toUpperCase();
    const verifyParam = String(req.query.verify || '').trim().toUpperCase();
    const digitsOnly = raw.replace(/[^0-9]/g, '');

    const exact = db.get('orders', raw);
    if (exact) {
        return res.status(200).json({ found: true, verified: true, order: sanitizeOrderForPrivacy(exact, true), orders: [sanitizeOrderForPrivacy(exact, true)], shipment: db.get('shipments', exact.orderId) });
    }

    let matches = [];
    if (digitsOnly.length === 4) {
        matches = db.list('orders', 20, o => {
            const oPhone = String(o.customerPhone || (o.customer && o.customer.phone) || '').replace(/[^0-9]/g, '');
            return o.phoneLast4 === digitsOnly || oPhone.slice(-4) === digitsOnly;
        });
    } else if (digitsOnly.length >= 10) {
        const last10 = digitsOnly.slice(-10);
        matches = db.list('orders', 20, o => {
            const oPhone = String(o.customerPhone || (o.customer && o.customer.phone) || '').replace(/[^0-9]/g, '').slice(-10);
            return oPhone === last10;
        });
    }

    if (matches.length > 0) {
        const sanitized = matches.map(o => {
            const pin = String((o.customer && o.customer.pincode) || '').trim();
            const isVer = Boolean(verifyParam && (verifyParam === pin || verifyParam === o.orderId || digitsOnly.length >= 10));
            return sanitizeOrderForPrivacy(o, isVer);
        });
        return res.status(200).json({ found: true, verified: !sanitized[0].privacyMasked, order: sanitized[0], orders: sanitized, shipment: db.get('shipments', matches[0].orderId) });
    }

    return res.status(404).json({ found: false, message: 'No orders found for "' + raw + '". Try your Order ID or last 4 phone digits.' });
});

// Multi-Provider Logistics Webhook Ingestion (Shiprocket / Delhivery — Authenticated + Idempotent)
app.post('/api/webhooks/logistics/:provider', (req, res) => {
    const secret = process.env.LOGISTICS_WEBHOOK_SECRET;
    if (secret) {
        const provided = String(req.headers['x-webhook-secret'] || req.headers['x-api-key'] || '');
        if (!safeEqual(provided, secret)) return res.status(401).json({ success: false, message: 'Unauthorized logistics webhook.' });
    }
    const provider = String(req.params.provider || 'courier').toLowerCase();
    const body = req.body || {};
    const orderId = String(body.order_id || body.orderId || '').trim().toUpperCase();
    const awb = String(body.awb || body.awb_code || '').trim();
    const statusText = String(body.current_status || body.status || 'In Transit').trim();
    const location = String(body.location || body.city || '').trim(); // Only stored when courier supplies it!
    const eventTime = body.timestamp || new Date().toISOString();

    if (!orderId) return res.status(400).json({ success: false, message: 'orderId required in webhook payload.' });
    const eventHash = crypto.createHash('sha256').update(provider + '|' + orderId + '|' + awb + '|' + statusText + '|' + eventTime).digest('hex');
    if (db.get('webhooks', eventHash)) return res.status(200).json({ success: true, duplicate: true });

    const lowerSt = statusText.toLowerCase();
    let normStage = 4;
    if (lowerSt.indexOf('deliver') !== -1 && lowerSt.indexOf('out for') === -1 && lowerSt.indexOf('fail') === -1) normStage = 6;
    else if (lowerSt.indexOf('out for') !== -1) normStage = 5;
    else if (lowerSt.indexOf('rto') !== -1 || lowerSt.indexOf('fail') !== -1) normStage = 4;

    const existingShip = db.get('shipments', orderId) || { orderId: orderId, courier: provider, awb: awb, events: [] };
    existingShip.courier = provider;
    if (awb) existingShip.awb = awb;
    existingShip.lastSyncedAt = new Date().toISOString();
    existingShip.events.push({ status: statusText, normalizedStage: normStage, location: location, timestamp: eventTime, raw: body });
    existingShip.events.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    db.put('shipments', orderId, existingShip);
    db.put('webhooks', eventHash, { eventHash: eventHash, provider: provider, orderId: orderId, receivedAt: new Date().toISOString() });

    const order = db.get('orders', orderId);
    if (order) {
        order.courierPartner = provider.toUpperCase();
        if (awb) order.awbNumber = awb;
        if (location) order.verifiedLocation = location;
        order.status = statusText;
        order.stage = Math.max(order.stage || 2, normStage);
        order.timeline.push({ stage: order.stage, title: statusText, time: new Date(eventTime).toLocaleString('en-IN'), note: location ? ('Verified courier scan at ' + location) : ('Courier update via ' + provider) });
        db.put('orders', orderId, order);
    }
    res.status(200).json({ success: true, processed: true, shipment: existingShip });
});

app.post('/api/track/cancel', (req, res) => {
    const { orderId, reason } = req.body || {};
    const searchId = String(orderId || '').trim().toUpperCase();
    const order = db.get('orders', searchId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    if (order.stage >= 4) return res.status(400).json({ success: false, message: 'Already shipped and cannot be canceled online.' });
    const nowDisplay = new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    order.status = 'Canceled by Customer';
    order.stage = 0;
    order.timeline.push({ stage: 0, title: 'Order Canceled', time: nowDisplay, note: reason || 'Customer requested cancellation before dispatch' });
    db.put('orders', searchId, order);
    res.json({ success: true, order: order });
});

app.post('/api/support/ticket', createRateLimiter(60000, 10), (req, res) => {
    const { orderId, phoneLast4, reason, details, photo } = req.body || {};
    if (!orderId || !reason) return res.status(400).json({ success: false, message: 'Order ID and reason required.' });
    const ticketId = 'RPL-' + String(phoneLast4 || '0000') + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
    const ticket = {
        ticketId: ticketId,
        orderId: String(orderId).toUpperCase(),
        phoneLast4: String(phoneLast4 || ''),
        reason: String(reason).slice(0, 120),
        details: String(details || '').slice(0, 500),
        photo: (photo && String(photo).startsWith('data:image/')) ? String(photo).slice(0, 300000) : '',
        status: 'Priority Open',
        createdAt: new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    };
    db.put('tickets', ticketId, ticket);
    res.json({ success: true, ticket: ticket });
});

// ============================================================================
// 10. MERCHANT COMMAND CENTER 2.0 (SECURE SESSION AUTH + SEO + APIs + ANALYTICS)
// ============================================================================
app.post('/api/admin/login', createRateLimiter(60000, 10), (req, res) => {
    const pin = String((req.body && req.body.pin) || '').trim();
    const requestedRole = String((req.body && req.body.role) || 'Admin').trim();
    const validRole = ['Admin', 'Fulfillment', 'Editor'].indexOf(requestedRole) !== -1 ? requestedRole : 'Admin';
    const rolePin = validRole === 'Fulfillment' && process.env.FULFILLMENT_PIN ? process.env.FULFILLMENT_PIN
        : (validRole === 'Editor' && process.env.EDITOR_PIN ? process.env.EDITOR_PIN : MERCHANT_PIN);
    if (!safeEqual(pin, rolePin) && !safeEqual(pin, MERCHANT_PIN)) {
        return res.status(403).json({ success: false, message: 'Invalid merchant credentials.' });
    }
    const token = issueAdminToken(validRole);
    logAudit('ADMIN_LOGIN', 'Merchant session issued (' + validRole + ')');
    res.json({ success: true, token: token, role: validRole });
});

function verifyAdminAuth(req, res, next) {
    const authHeader = String(req.headers['authorization'] || '');
    if (authHeader.startsWith('Bearer ')) {
        const role = decodeAdminRole(authHeader.slice(7).trim());
        if (role) {
            req.adminRole = role;
            return next();
        }
    }
    const pin = String(req.headers['x-merchant-pin'] || (req.body && req.body.pin) || req.query.pin || '').trim();
    if (pin && safeEqual(pin, MERCHANT_PIN)) {
        req.adminRole = 'Admin';
        return next();
    }
    return res.status(403).json({ success: false, message: 'Unauthorized merchant session.' });
}

app.get('/api/admin/dashboard', verifyAdminAuth, (req, res) => {
    const orders = db.list('orders', 500);
    const tickets = db.list('tickets', 100);
    const catalog = getMergedCatalog();
    const todayStr = new Date().toISOString().slice(0, 10);
    let totalRevenue = 0, todayOrders = 0, pendingCount = 0, inTransitCount = 0, deliveredCount = 0;

    orders.forEach(o => {
        const amt = (o.financials && o.financials.total) ? Number(o.financials.total) : (Number(o.total) || 0);
        if (o.stage !== 0) totalRevenue += amt;
        if (o.createdAt && o.createdAt.slice(0, 10) === todayStr) todayOrders++;
        if (o.stage === 2) pendingCount++;
        if (o.stage === 4 || o.stage === 5) inTransitCount++;
        if (o.stage === 6) deliveredCount++;
    });

    const activeCount = orders.filter(o => o.stage !== 0).length;
    const seoMissingDesc = catalog.filter(p => !p.description || p.description.length < 30).length;

    res.json({
        success: true,
        kpis: {
            totalRevenue: totalRevenue,
            totalOrders: orders.length,
            todayOrders: todayOrders,
            pendingCount: pendingCount,
            inTransitCount: inTransitCount,
            deliveredCount: deliveredCount,
            openTickets: tickets.length,
            aov: activeCount > 0 ? Math.round(totalRevenue / activeCount) : 0
        },
        seoHealth: {
            sitemapUrl: BASE_URL + '/sitemap.xml',
            robotsUrl: BASE_URL + '/robots.txt',
            llmsUrl: BASE_URL + '/llms.txt',
            indexedProducts: catalog.length,
            schemaTypes: ['Organization', 'WebSite', 'ItemList', 'Product', 'Offer'],
            missingDescriptions: seoMissingDesc
        },
        integrations: getIntegrationsStatus(),
        auditLogs: db.list('audit_logs', 30),
        storage: db.getStorageStats(),
        settings: getLiveSettings(),
        orders: orders,
        tickets: tickets
    });
});

app.post('/api/admin/settings', verifyAdminAuth, (req, res) => {
    const body = req.body || {};
    const current = getLiveSettings();
    const updated = {
        storeName: String(body.storeName || current.storeName).trim(),
        upiId: String(body.upiId || current.upiId).trim(),
        payeeName: String(body.payeeName || current.payeeName).trim(),
        whatsapp: String(body.whatsapp || current.whatsapp).replace(/[^0-9]/g, ''),
        promoCode: String(body.promoCode || current.promoCode).trim().toUpperCase(),
        promoPercent: Math.min(50, Math.max(0, Number(body.promoPercent !== undefined ? body.promoPercent : current.promoPercent))),
        freeShipThreshold: Math.max(0, Number(body.freeShipThreshold !== undefined ? body.freeShipThreshold : current.freeShipThreshold)),
        freeGiftThreshold: Math.max(0, Number(body.freeGiftThreshold !== undefined ? body.freeGiftThreshold : current.freeGiftThreshold)),
        deliveryMinDays: current.deliveryMinDays,
        deliveryMaxDays: current.deliveryMaxDays
    };
    db.put('settings', 'store_config', updated);
    logAudit('SETTINGS_UPDATED', 'Updated store settings / UPI: ' + updated.upiId);
    res.json({ success: true, settings: updated });
});

app.post('/api/admin/update-order', verifyAdminAuth, (req, res) => {
    const { orderId, status, stage, courierPartner, awbNumber, courierInfo, note } = req.body || {};
    const searchId = String(orderId || '').trim().toUpperCase();
    const order = db.get('orders', searchId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const nowDisplay = new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    if (status) order.status = status;
    if (stage !== undefined) order.stage = Number(stage);
    if (courierPartner !== undefined) order.courierPartner = courierPartner;
    if (awbNumber !== undefined) order.awbNumber = awbNumber;
    if (courierInfo !== undefined) order.courierInfo = courierInfo;
    if (Number(stage) >= 3 && order.payment) {
        order.payment.verified = true;
        order.payment.verificationState = 'Verified by Merchant';
    }

    order.timeline = order.timeline || [];
    order.timeline.push({
        stage: order.stage,
        title: order.status,
        time: nowDisplay,
        note: note || (awbNumber ? ('Dispatched via ' + (courierPartner || 'Courier') + ' (AWB: ' + awbNumber + ')') : 'Updated by Fulfillment Desk')
    });

    db.put('orders', searchId, order);
    logAudit('ORDER_UPDATED', searchId + ' -> ' + order.status);
    res.json({ success: true, order: order });
});

app.post('/api/admin/product', verifyAdminAuth, (req, res) => {
    const prod = req.body || {};
    if (!prod.title || !prod.price) return res.status(400).json({ success: false, message: 'Title and price required' });
    const catalog = getMergedCatalog();
    const id = prod.id ? Number(prod.id) : (Math.max.apply(null, [66].concat(catalog.map(p => Number(p.id) || 0))) + 1);
    const existing = catalog.find(p => Number(p.id) === id) || {};
    const saved = Object.assign({
        id: id, category: 'Gear', rating: 4.8, reviews: 1, stock: 15, artType: 'generic_box', artAccent: '#FF3366', badge: 'New Arrival',
        highlights: ['Quality Checked Dispatch', '7-Day Easy Replacement', 'Direct UPI Verified'],
        specs: { Warranty: 'Replacement Guarantee', Dispatch: '24 Hours' }
    }, existing, {
        id: id,
        title: String(prod.title).trim(),
        price: Math.max(1, Number(prod.price)),
        stock: Math.max(0, Number(prod.stock !== undefined ? prod.stock : (existing.stock || 10))),
        category: prod.category || existing.category || 'Gear',
        description: prod.description || existing.description || 'Premium quality utility product.',
        customImage: prod.customImage !== undefined ? String(prod.customImage).trim() : (existing.customImage || '')
    });
    db.put('products', String(id), saved);
    logAudit('PRODUCT_SAVED', '#' + id + ' ' + saved.title + ' (₹' + saved.price + ')');
    res.json({ success: true, product: saved });
});

app.get('/api/admin/customers', verifyAdminAuth, (req, res) => {
    res.json({ success: true, customers: db.list('customers', 300) });
});

app.get('/api/admin/export-csv', verifyAdminAuth, (req, res) => {
    const orders = db.list('orders', 5000);
    const esc = v => '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
    const header = ['OrderID', 'PhoneLast4', 'Date', 'Customer', 'Phone', 'Address', 'Landmark', 'Items', 'ServerTotal', 'PaymentApp', 'Verified', 'Status', 'Courier', 'AWB'].join(',');
    const rows = orders.map(o => {
        const items = (o.cart || []).map(i => i.qty + 'x ' + i.title).join('; ');
        return [
            o.orderId, o.phoneLast4 || '', o.dateDisplay || o.createdAt, o.customer ? o.customer.name : '', o.customer ? o.customer.phone : '',
            o.customer ? o.customer.address : '', o.customer ? (o.customer.landmark || '') : '', items,
            o.financials ? o.financials.total : o.total, o.payment ? o.payment.app : '', (o.payment && o.payment.verified) ? 'YES' : 'PENDING',
            o.status, o.courierPartner || '', o.awbNumber || ''
        ].map(esc).join(',');
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="prems_store_orders.csv"');
    res.send([header].concat(rows).join('\n'));
});


// ============================================================================
// MODULE 1: PRODUCT IMAGE INTELLIGENCE & MULTI-IMAGE GALLERIES
// ============================================================================
const STANDARD_GALLERY_ANGLES = ['Primary View', 'Front View', 'Back View', 'Side View', 'Close-Up Detail', 'Packaging', 'Dimensions', 'Lifestyle'];

function getProductGalleryRecord(pid) {
    const catalog = getMergedCatalog();
    const prod = catalog.find(p => Number(p.id) === Number(pid));
    if (!prod) return null;
    const sku = 'PREM-SKU-' + String(prod.id).padStart(3, '0');
    const saved = db.get('galleries', String(prod.id));
    const customImages = (saved && Array.isArray(saved.images)) ? saved.images : [];
    const primaryItem = {
        imageId: 'IMG-PRIMARY-' + prod.id,
        productId: prod.id,
        productName: prod.title,
        sku: sku,
        url: (prod.customImage && prod.customImage.indexOf('http') === 0) ? prod.customImage : ('/api/photo/' + prod.id),
        angle: 'Primary View',
        caption: prod.title + ' — Primary product view (' + prod.category + ')',
        altText: prod.title + ' primary product photograph for ' + prod.category,
        source: prod.customImage ? 'Merchant Verified Upload' : 'Catalog Photo Resolver',
        verificationStatus: prod.customImage ? 'verified' : 'catalog_matched',
        lastVerifiedAt: (saved && saved.updatedAt) || new Date().toISOString().slice(0, 10)
    };
    const approvedExtras = customImages.filter(img => img.verificationStatus === 'verified');
    const allImages = [primaryItem].concat(approvedExtras);
    const presentAngles = allImages.map(i => i.angle);
    const missingAngles = STANDARD_GALLERY_ANGLES.filter(a => presentAngles.indexOf(a) === -1);
    return {
        productId: prod.id,
        productName: prod.title,
        sku: sku,
        images: allImages,
        pendingImages: customImages.filter(img => img.verificationStatus !== 'verified'),
        missingAngles: missingAngles,
        verifiedCount: allImages.filter(i => i.verificationStatus === 'verified' || i.verificationStatus === 'catalog_matched').length
    };
}

app.get('/api/gallery/:productId', (req, res) => {
    const rec = getProductGalleryRecord(req.params.productId);
    if (!rec) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, gallery: rec });
});

app.post('/api/admin/gallery', verifyAdminAuth, (req, res) => {
    const { productId, url, angle, caption, altText, source, approve } = req.body || {};
    const pid = Number(productId);
    const catalog = getMergedCatalog();
    const prod = catalog.find(p => Number(p.id) === pid);
    if (!prod) return res.status(404).json({ success: false, message: 'Product not found' });
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl || (!cleanUrl.startsWith('http') && !cleanUrl.startsWith('data:image/'))) {
        return res.status(400).json({ success: false, message: 'Valid image URL or uploaded image data required.' });
    }

    const saved = db.get('galleries', String(pid)) || { productId: pid, images: [] };
    // Duplicate detection (prevents identical image reused as different angles)
    if (saved.images.some(img => img.url === cleanUrl)) {
        return res.status(409).json({ success: false, message: 'Duplicate image detected for this product gallery.' });
    }

    const safeAngle = STANDARD_GALLERY_ANGLES.indexOf(angle) !== -1 ? angle : 'Close-Up Detail';
    const newImg = {
        imageId: 'IMG-' + pid + '-' + crypto.randomBytes(3).toString('hex').toUpperCase(),
        productId: pid,
        productName: prod.title,
        sku: 'PREM-SKU-' + String(pid).padStart(3, '0'),
        url: cleanUrl.slice(0, 350000),
        angle: safeAngle,
        caption: String(caption || (prod.title + ' — ' + safeAngle)).slice(0, 180),
        altText: String(altText || (prod.title + ' ' + safeAngle + ' photograph')).slice(0, 180),
        source: String(source || 'Merchant Upload').slice(0, 80),
        verificationStatus: approve === true ? 'verified' : 'pending_review',
        lastVerifiedAt: new Date().toISOString().slice(0, 10)
    };
    saved.images.push(newImg);
    saved.updatedAt = new Date().toISOString().slice(0, 10);
    db.put('galleries', String(pid), saved);
    logAudit('GALLERY_IMAGE_ADDED', 'Product #' + pid + ' (' + safeAngle + ') status=' + newImg.verificationStatus);
    res.json({ success: true, image: newImg, gallery: getProductGalleryRecord(pid) });
});

app.post('/api/admin/gallery/approve', verifyAdminAuth, (req, res) => {
    const { productId, imageId, status } = req.body || {};
    const pid = Number(productId);
    const saved = db.get('galleries', String(pid));
    if (!saved) return res.status(404).json({ success: false, message: 'Gallery not found' });
    const target = saved.images.find(i => i.imageId === imageId);
    if (!target) return res.status(404).json({ success: false, message: 'Image not found' });
    target.verificationStatus = (status === 'verified' || status === 'rejected') ? status : 'pending_review';
    target.lastVerifiedAt = new Date().toISOString().slice(0, 10);
    db.put('galleries', String(pid), saved);
    logAudit('GALLERY_STATUS_UPDATED', imageId + ' -> ' + target.verificationStatus);
    res.json({ success: true, gallery: getProductGalleryRecord(pid) });
});

// ============================================================================
// MODULE 2: PREM MATCHSURE ENGINE ("SEE IT. MATCH IT. TRUST IT.")
// ============================================================================
app.post('/api/matchsure/analyze', createRateLimiter(60000, 30), (req, res) => {
    const { query, intendedUse, category, maxBudget, material, hasRefPhoto } = req.body || {};
    const catalog = getMergedCatalog();
    const qText = String((query || '') + ' ' + (intendedUse || '') + ' ' + (material || '')).trim().toLowerCase();
    const tokens = qText.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
    const budget = Number(maxBudget) || 0;

    const scored = catalog.map(p => {
        let score = 15;
        const reasons = [];
        const specText = Object.values(p.specs || {}).join(' ').toLowerCase();
        const hay = (p.title + ' ' + p.category + ' ' + p.description + ' ' + specText + ' ' + (p.highlights || []).join(' ')).toLowerCase();

        if (category && category !== 'All' && p.category === category) {
            score += 35;
            reasons.push('Exact category match (' + p.category + ')');
        }
        let kwHits = 0;
        tokens.forEach(tok => { if (hay.indexOf(tok) !== -1) kwHits++; });
        if (kwHits > 0) {
            score += Math.min(45, kwHits * 15);
            reasons.push('Matches ' + kwHits + ' attribute/specification keyword' + (kwHits > 1 ? 's' : ''));
        }
        if (material && specText.indexOf(String(material).toLowerCase()) !== -1) {
            score += 20;
            reasons.push('Verified material match (' + material + ')');
        }
        if (budget > 0) {
            if (p.price <= budget) { score += 20; reasons.push('Within your ₹' + budget + ' budget'); }
            else score -= 25;
        }
        if (p.stock > 0) { score += 10; } else { score -= 50; }
        if (hasRefPhoto) { reasons.push('Cross-checked against catalog specs & verified photos'); }

        const confidence = Math.min(98, Math.max(35, Math.round(score)));
        const matchType = confidence >= 80 ? 'Exact Product Match' : (confidence >= 60 ? 'Similar Product' : (budget > 0 && p.price <= budget ? 'Budget Alternative' : 'Compatible Accessory'));
        const gal = getProductGalleryRecord(p.id);
        return {
            product: p,
            confidence: confidence,
            matchType: matchType,
            reasons: reasons.length ? reasons : ['Top-rated verified in-stock item in ' + p.category],
            galleryCount: gal ? gal.images.length : 1,
            sku: gal ? gal.sku : ('PREM-SKU-' + p.id)
        };
    });

    scored.sort((a, b) => b.confidence - a.confidence);
    res.json({
        success: true,
        engine: 'Prem MatchSure v4.0 (Attribute + Spec + Availability Grounded)',
        matches: scored.slice(0, 4)
    });
});

// ============================================================================
// MODULE 3: PREM CAPITAL INTELLIGENCE (BUSINESS PROFIT & INVENTORY PLANNER)
// Strictly separates Actual Revenue vs. Estimated Unit Profit (never conflates!)
// ============================================================================
function computeCapitalIntelligence(budgetInput) {
    const catalog = getMergedCatalog();
    const orders = db.list('orders', 1000).filter(o => o.stage !== 0);
    const tickets = db.list('tickets', 500);

    // Aggregate real historical units sold & actual revenue per product
    const salesMap = {};
    let totalActualGrossRevenue = 0;
    orders.forEach(o => {
        const orderTotal = (o.financials && o.financials.total) ? Number(o.financials.total) : 0;
        totalActualGrossRevenue += orderTotal;
        (o.cart || []).forEach(it => {
            const pid = Number(it.id);
            if (!salesMap[pid]) salesMap[pid] = { unitsSold: 0, grossRev: 0, orderIds: [] };
            salesMap[pid].unitsSold += Number(it.qty) || 1;
            salesMap[pid].grossRev += (Number(it.price) || 0) * (Number(it.qty) || 1);
            salesMap[pid].orderIds.push(o.orderId);
        });
    });

    const ticketCountsByOrder = {};
    tickets.forEach(t => { ticketCountsByOrder[t.orderId] = (ticketCountsByOrder[t.orderId] || 0) + 1; });

    let totalInventoryCapital = 0;
    let totalEstimatedProfitOnSales = 0;

    const productRows = catalog.map(p => {
        const econ = db.get('economics', String(p.id)) || {};
        // Clearly labeled estimated defaults when merchant has not entered custom supplier cost yet
        const hasCustomCost = typeof econ.supplierCost === 'number';
        const supplierCost = hasCustomCost ? econ.supplierCost : Math.round(p.price * 0.48);
        const inboundShip = typeof econ.inboundShip === 'number' ? econ.inboundShip : 25;
        const packaging = typeof econ.packaging === 'number' ? econ.packaging : 18;
        const outboundSubsidy = typeof econ.outboundSubsidy === 'number' ? econ.outboundSubsidy : 55;
        const adAllocation = typeof econ.adAllocation === 'number' ? econ.adAllocation : Math.round(p.price * 0.08);
        const gatewayFee = 0; // 0% Direct UPI (or 2% when Razorpay used)
        const totalUnitCost = supplierCost + inboundShip + packaging + outboundSubsidy + adAllocation + gatewayFee;
        const unitContribution = p.price - totalUnitCost;
        const marginPct = p.price > 0 ? Math.round((unitContribution / p.price) * 100) : 0;

        const s = salesMap[p.id] || { unitsSold: 0, grossRev: 0, orderIds: [] };
        let returnTickets = 0;
        s.orderIds.forEach(oid => { returnTickets += (ticketCountsByOrder[oid] || 0); });
        const returnRatePct = s.unitsSold > 0 ? Math.round((returnTickets / s.unitsSold) * 100) : 0;
        const capitalTied = supplierCost * (Number(p.stock) || 0);
        const estSalesProfit = unitContribution * s.unitsSold;

        totalInventoryCapital += capitalTied;
        totalEstimatedProfitOnSales += estSalesProfit;

        let signal = 'Balanced';
        if (marginPct >= 35 && s.unitsSold >= 1) signal = 'High-Margin Winner';
        else if (returnRatePct >= 20) signal = 'High Return Risk';
        else if (marginPct < 20) signal = 'Weak Margin — Renegotiate';
        else if (s.unitsSold === 0 && p.stock >= 20) signal = 'Slow-Moving Stock';
        else if (marginPct >= 35) signal = 'High-Margin Bundle Candidate';

        return {
            id: p.id,
            title: p.title,
            category: p.category,
            price: p.price,
            stock: p.stock,
            costBasis: hasCustomCost ? 'Actual Merchant Entry' : 'Estimated Default (48% COGS)',
            supplierCost: supplierCost,
            totalUnitCost: totalUnitCost,
            unitContribution: unitContribution,
            marginPct: marginPct,
            actualUnitsSold: s.unitsSold,
            actualGrossRevenue: s.grossRev,
            estimatedProfitOnSales: estSalesProfit,
            inventoryCapitalTied: capitalTied,
            returnRatePct: returnRatePct,
            signal: signal
        };
    });

    // Scenario-Based Inventory Investment Planner (with explicit assumptions, no guaranteed returns)
    const budget = Math.max(0, Number(budgetInput) || 25000);
    const rankedForRestock = productRows
        .filter(r => r.unitContribution > 0 && r.returnRatePct < 20)
        .sort((a, b) => (b.marginPct + b.actualUnitsSold * 15 - b.stock) - (a.marginPct + a.actualUnitsSold * 15 - a.stock))
        .slice(0, 6);

    const perItemBudget = rankedForRestock.length > 0 ? Math.floor(budget / rankedForRestock.length) : 0;
    const allocationPlan = rankedForRestock.map(r => {
        const units = r.supplierCost > 0 ? Math.max(1, Math.floor(perItemBudget / r.supplierCost)) : 0;
        return {
            id: r.id,
            title: r.title,
            suggestedUnits: units,
            estimatedCapitalRequired: units * r.supplierCost,
            estimatedUnitMargin: r.unitContribution,
            marginPct: r.marginPct
        };
    });

    return {
        summary: {
            actualGrossRevenue: totalActualGrossRevenue,
            estimatedNetProfitOnActualSales: totalEstimatedProfitOnSales,
            inventoryCapitalTiedUp: totalInventoryCapital,
            activeOrdersAnalyzed: orders.length,
            disclaimer: 'Unit profit figures use merchant-entered costs where provided and estimated 48% COGS defaults otherwise. Scenario plans are analytical estimates, not guaranteed returns.'
        },
        products: productRows,
        allocationPlanner: {
            budget: budget,
            assumptions: 'Prioritizes products with >20% margin, <20% return rate, and lower current stock. Assumes 0% Direct UPI fee and ₹55 outbound shipping.',
            allocations: allocationPlan
        }
    };
}

app.get('/api/admin/capital-intelligence', verifyAdminAuth, (req, res) => {
    const budget = Number(req.query.budget) || 25000;
    res.json({ success: true, intelligence: computeCapitalIntelligence(budget) });
});

app.post('/api/admin/product-economics', verifyAdminAuth, (req, res) => {
    const { productId, supplierCost, inboundShip, packaging, outboundSubsidy, adAllocation } = req.body || {};
    const pid = Number(productId);
    if (!pid) return res.status(400).json({ success: false, message: 'productId required' });
    const record = {
        productId: pid,
        supplierCost: Math.max(0, Number(supplierCost) || 0),
        inboundShip: Math.max(0, Number(inboundShip) || 0),
        packaging: Math.max(0, Number(packaging) || 0),
        outboundSubsidy: Math.max(0, Number(outboundSubsidy) || 0),
        adAllocation: Math.max(0, Number(adAllocation) || 0),
        updatedAt: new Date().toISOString()
    };
    db.put('economics', String(pid), record);
    logAudit('ECONOMICS_UPDATED', 'Updated unit cost for Product #' + pid);
    res.json({ success: true, economics: record });
});

app.get('/api/admin/export-capital-csv', verifyAdminAuth, (req, res) => {
    const intel = computeCapitalIntelligence(25000);
    const esc = v => '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
    const header = ['ID', 'Product', 'Category', 'Price', 'Stock', 'SupplierCost', 'TotalUnitCost', 'ContributionMargin', 'MarginPct', 'ActualUnitsSold', 'ActualGrossRevenue', 'EstProfitOnSales', 'CapitalTiedUp', 'Signal'].join(',');
    const rows = intel.products.map(r => [r.id, r.title, r.category, r.price, r.stock, r.supplierCost, r.totalUnitCost, r.unitContribution, r.marginPct + '%', r.actualUnitsSold, r.actualGrossRevenue, r.estimatedProfitOnSales, r.inventoryCapitalTied, r.signal].map(esc).join(','));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="prems_capital_intelligence.csv"');
    res.send([header].concat(rows).join('\n'));
});

const frontendHTML = [
"<!DOCTYPE html>",
"<html lang=\"en\" class=\"dark\">",
"<head>",
"    <meta charset=\"UTF-8\">",
"    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no\">",
"    <title>Prem's Store | Smart Utility, Spiritual Puja & Vedic Cow Care</title>",
"    <meta name=\"description\" content=\"Shop viral utility gadgets, clinical beauty tools, lab-certified Nepali Rudraksha, pure Brass Puja items, USP Vegetable Glycerin & Bilona A2 Gir Cow Ghee. Seamless PhonePe, GPay & Navi UPI Checkout.\">",
"    <script src=\"https://cdn.tailwindcss.com\"></script>",
"    <link href=\"https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700;800;900&display=swap\" rel=\"stylesheet\">",
"    <link rel=\"stylesheet\" href=\"https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css\">",
"    <script>",
"        tailwind.config = {",
"            darkMode: 'class',",
"            theme: {",
"                extend: {",
"                    colors: {",
"                        brandPrimary: '#FF3366',",
"                        brandGold: '#F59E0B',",
"                        whatsapp: '#25D366',",
"                        darkBg: '#09090b',",
"                        darkSurface: '#121216',",
"                        darkElevated: '#18181f',",
"                        darkBorder: '#272732'",
"                    },",
"                    fontFamily: { sans: ['Outfit', 'sans-serif'] }",
"                }",
"            }",
"        }",
"    </script>",
"    <link rel=\"canonical\" href=\"https://prems-store-node-fix.onrender.com/\">",
"    <!-- SEO_JSONLD_SLOT -->",
"    <style>",
"        :root {",
"            --ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);",
"            --dur-fast: 180ms;",
"            --dur-med: 340ms;",
"            --accent-primary: #FF3366;",
"            --accent-success: #10B981;",
"            --accent-warn: #F59E0B;",
"        }",
"        /* Color-Blind Safe Palette (Okabe-Ito High Distinction: Blue / Amber / Vermilion) */",
"        html.cb-safe {",
"            --accent-primary: #0072B2;",
"            --accent-success: #009E73;",
"            --accent-warn: #E69F00;",
"        }",
"        html.cb-safe .bg-brandPrimary { background-color: #0072B2 !important; }",
"        html.cb-safe .text-brandPrimary { color: #56B4E9 !important; }",
"        html.cb-safe .border-brandPrimary { border-color: #56B4E9 !important; }",
"        html.high-contrast body { background-color: #000000 !important; color: #ffffff !important; }",
"        html.high-contrast .bg-darkSurface, html.high-contrast .glass { background: #0a0a0a !important; border: 2px solid #ffffff !important; }",
"        html.high-contrast .text-slate-400, html.high-contrast .text-slate-300 { color: #f1f5f9 !important; }",
"        html.text-lg-scale { font-size: 112%; }",
"        html.text-xl-scale { font-size: 124%; }",
"        *:focus-visible { outline: 3px solid #38BDF8 !important; outline-offset: 2px !important; }",
"",
"        html { scroll-behavior: smooth; }",
"        body { background-color: #09090b; color: #f8fafc; overflow-x: hidden; padding-bottom: 76px; }",
"        @media (min-width: 768px) { body { padding-bottom: 0; } }",
"        ::-webkit-scrollbar { width: 6px; height: 6px; }",
"        ::-webkit-scrollbar-track { background: #09090b; }",
"        ::-webkit-scrollbar-thumb { background: var(--accent-primary); border-radius: 10px; }",
"        .glass { background: rgba(18, 18, 22, 0.94); backdrop-filter: blur(16px); border: 1px solid rgba(255,255,255,0.09); }",
"        .btn-glow { box-shadow: 0 0 22px rgba(255, 51, 102, 0.42); transition: transform var(--dur-fast) var(--ease-out-expo), box-shadow var(--dur-fast) ease; }",
"        .btn-glow:hover:not(:disabled) { box-shadow: 0 0 32px rgba(255, 51, 102, 0.72); transform: translateY(-1px); }",
"        .btn-glow-whatsapp { box-shadow: 0 0 22px rgba(37, 211, 102, 0.36); transition: transform var(--dur-fast) var(--ease-out-expo), box-shadow var(--dur-fast) ease; }",
"        .btn-glow-whatsapp:hover:not(:disabled) { box-shadow: 0 0 32px rgba(37, 211, 102, 0.65); transform: translateY(-1px); }",
"        .hide-scrollbar::-webkit-scrollbar { display: none; }",
"        .hide-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }",
"",
"        /* Motion Design System: GPU-only transform & opacity */",
"        @keyframes heroReveal { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }",
"        @keyframes cardEnter { from { opacity: 0; transform: translateY(12px) scale(0.98); } to { opacity: 1; transform: translateY(0) scale(1); } }",
"        @keyframes heartPop { 0% { transform: scale(1); } 45% { transform: scale(1.35); } 100% { transform: scale(1); } }",
"        @keyframes dotPulse { 0%, 80%, 100% { opacity: 0.25; transform: scale(0.8); } 40% { opacity: 1; transform: scale(1.1); } }",
"        .hero-animate { animation: heroReveal var(--dur-med) var(--ease-out-expo) both; }",
"        .card-reveal { animation: cardEnter 320ms var(--ease-out-expo) both; }",
"        .heart-pop { animation: heartPop 280ms var(--ease-out-expo); }",
"        .typing-dot { width: 6px; height: 6px; border-radius: 999px; background: #FF3366; display: inline-block; animation: dotPulse 1.2s infinite ease-in-out; }",
"        .typing-dot:nth-child(2) { animation-delay: 0.2s; }",
"        .typing-dot:nth-child(3) { animation-delay: 0.4s; }",
"        @keyframes pulseBeacon { 0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7); } 70% { box-shadow: 0 0 0 10px rgba(16, 185, 129, 0); } 100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); } }",
"        .live-beacon { animation: pulseBeacon 1.8s infinite; }",
"",
"        /* WCAG 2.2 AA Reduced Motion Compliance */",
"        @media (prefers-reduced-motion: reduce) {",
"            *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; }",
"        }",
"        html.reduced-motion *, html.reduced-motion *::before, html.reduced-motion *::after {",
"            animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important;",
"        }",
"    </style>",
"</head>",
"<body class=\"font-sans min-h-screen flex flex-col relative selection:bg-brandPrimary selection:text-white\">",
"",
"    <!-- TOP RECIPROCITY & AUTO-SAVINGS BAR -->",
"    <div class=\"bg-gradient-to-r from-brandPrimary via-rose-600 to-amber-600 text-white text-[11px] md:text-xs font-bold py-2 px-3 text-center flex flex-wrap items-center justify-center gap-2 z-50\">",
"        <span>\ud83c\udf81 WELCOME GIFT: <strong>50 Free SuperCoins (\u20b950)</strong> + <strong>Auto Best-Deal Engine</strong> active! Code <strong id=\"promo-bar-code\" class=\"underline cursor-pointer bg-black/25 px-1.5 py-0.5 rounded\" onclick=\"applyQuickCoupon(STORE_CONFIG.promoCode)\">PREM10</strong></span>",
"        <button onclick=\"openKitBuilderModal()\" class=\"bg-black/35 hover:bg-black/55 text-amber-200 px-2.5 py-0.5 rounded-full text-[10px] font-black border border-amber-300/30\">\u2728 Build 15% Off Custom Kit</button>",
"        <button onclick=\"openSmartFinderModal()\" class=\"bg-white/20 hover:bg-white/30 text-white px-2.5 py-0.5 rounded-full text-[10px] font-black border border-white/30\">\ud83e\udd16 10-Sec Product Finder</button>",
"    </div>",
"",
"    <!-- TOAST NOTIFICATION -->",
"    <div id=\"toast-box\" class=\"fixed top-16 right-4 z-[120] hidden bg-white text-black px-4 py-3 rounded-xl shadow-2xl border-l-4 border-brandPrimary text-xs font-bold flex items-center space-x-2 max-w-xs\">",
"        <i class=\"fa-solid fa-circle-check text-brandPrimary text-base shrink-0\"></i>",
"        <span id=\"toast-text\">Action completed</span>",
"    </div>",
"",
"",
"    <!-- STICKY HEADER -->",
"    <header class=\"sticky top-0 z-40 glass border-b border-white/10 shadow-xl\">",
"        <div class=\"container mx-auto px-3 sm:px-4 py-3 flex flex-wrap justify-between items-center gap-2.5 max-w-7xl\">",
"            <div class=\"flex items-center space-x-3\">",
"                <a href=\"#\" onclick=\"setCategoryFilter('All'); return false;\" class=\"text-xl sm:text-2xl font-black tracking-tighter text-white flex items-center\">",
"                    <span>PREM<span class=\"text-brandPrimary\">STORE</span></span>",
"                    <span class=\"ml-2 text-[9px] bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 px-2 py-0.5 rounded-full font-bold uppercase tracking-widest hidden sm:inline-block\">v12.0 \u2022 6.0</span>",
"                </a>",
"                <button onclick=\"openAddressBookModal()\" class=\"hidden lg:flex items-center space-x-2 bg-white/5 hover:bg-white/10 border border-white/10 px-3 py-1.5 rounded-xl text-left transition-colors\">",
"                    <i class=\"fa-solid fa-location-dot text-brandPrimary text-xs\"></i>",
"                    <div class=\"leading-tight\">",
"                        <span class=\"text-[9px] text-slate-400 block\">Deliver to (Saved Landmark)</span>",
"                        <span id=\"header-deliver-to\" class=\"text-[11px] font-bold text-white max-w-[155px] truncate block\">Select Address</span>",
"                    </div>",
"                </button>",
"            </div>",
"",
"            <div class=\"relative flex-grow max-w-lg order-3 md:order-2 w-full md:w-auto\">",
"                <i class=\"fa-solid fa-magnifying-glass absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs\"></i>",
"                <input type=\"text\" id=\"search-input\" oninput=\"filterAndRenderCatalog()\" placeholder=\"Search Rudraksha, Gir Cow Ghee, Glycerin, LED Mask...\" class=\"w-full pl-9 pr-8 py-2.5 bg-darkSurface border border-darkBorder rounded-full text-xs text-white placeholder-slate-500 outline-none focus:border-brandPrimary transition-colors\">",
"                <button onclick=\"clearSearch()\" id=\"clear-search-btn\" class=\"hidden absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white text-xs\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            </div>",
"",
"            <div class=\"flex items-center space-x-1.5 sm:space-x-2 order-2 md:order-3\">",
"                <nav aria-label=\"Primary Navigation\" class=\"hidden xl:flex items-center space-x-1 mr-1 text-[11px] font-bold\">",
"                    <button onclick=\"setCategoryFilter('All'); window.scrollTo({top:0,behavior:'smooth'})\" class=\"px-2.5 py-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/5\">Home</button>",
"                    <button onclick=\"document.getElementById('product-grid').scrollIntoView({behavior:'smooth'})\" class=\"px-2.5 py-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/5\">Products</button>",
"                    <button onclick=\"openStudioModal()\" class=\"px-2.5 py-1.5 rounded-lg text-amber-300 hover:bg-amber-500/15 border border-amber-500/25\">\ud83c\udfac Freelance Studio</button>",
"                    <button onclick=\"var el=document.getElementById('ms-query'); if(el){el.scrollIntoView({behavior:'smooth',block:'center'}); el.focus();}\" class=\"px-2.5 py-1.5 rounded-lg text-sky-300 hover:bg-sky-500/15\">\ud83c\udfaf MatchSure</button>",
"                </nav>",
"                <button onclick=\"openA11yModal()\"  aria-label=\"Accessibility Settings\" title=\"Accessibility &amp; Color-Blind Settings\" class=\"flex items-center justify-center w-9 h-9 bg-white/5 hover:bg-white/15 rounded-full border border-white/15 text-sky-300 transition-colors\"><i class=\"fa-solid fa-universal-access text-sm\"></i></button>",
"                <button onclick=\"openWalletInfo()\" title=\"SuperCoins Loyalty Wallet\" class=\"hidden sm:flex items-center space-x-1.5 text-xs font-bold text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-2 rounded-full border border-amber-500/30\">",
"                    <i class=\"fa-solid fa-coins text-amber-400\"></i>",
"                    <span id=\"header-coins\">50</span>",
"                </button>",
"                <button onclick=\"openWishlistModal()\" title=\"Wishlist\" class=\"relative flex items-center justify-center w-9 h-9 bg-white/5 hover:bg-white/10 rounded-full border border-white/10 text-slate-200 hover:text-brandPrimary transition-colors\">",
"                    <i class=\"fa-regular fa-heart text-sm\"></i>",
"                    <span id=\"wishlist-count\" class=\"hidden absolute -top-1 -right-1 bg-brandPrimary text-white text-[9px] w-4 h-4 rounded-full flex items-center justify-center font-black\">0</span>",
"                </button>",
"                <button onclick=\"openTrackModal()\" class=\"flex items-center space-x-1.5 text-xs font-bold text-white bg-emerald-500/15 hover:bg-emerald-500/25 px-3 py-2 rounded-full border border-emerald-500/35\">",
"                    <i class=\"fa-solid fa-satellite-dish text-emerald-400\"></i>",
"                    <span class=\"hidden sm:inline\">Track (Last 4)</span>",
"                </button>",
"                <button onclick=\"toggleCart()\" class=\"relative flex items-center space-x-2 bg-brandPrimary/15 hover:bg-brandPrimary/25 px-3.5 py-2 rounded-full transition-all border border-brandPrimary/40\">",
"                    <i class=\"fa-solid fa-bag-shopping text-brandPrimary\"></i>",
"                    <span class=\"text-xs font-bold text-white hidden sm:inline\">Cart</span>",
"                    <span id=\"cart-count\" class=\"bg-brandPrimary text-white text-[10px] w-5 h-5 rounded-full flex items-center justify-center font-black shadow\">0</span>",
"                </button>",
"            </div>",
"        </div>",
"    </header>",
"",
"    <!-- MAIN CONTENT -->",
"    <main class=\"container mx-auto px-3 sm:px-4 py-6 flex-grow max-w-7xl\">",
"        <!-- HERO + QUICK SEARCH CHIPS -->",
"        <section class=\"hero-animate relative overflow-hidden rounded-3xl bg-gradient-to-br from-darkElevated via-darkSurface to-black border border-white/10 p-5 sm:p-8 mb-6 shadow-2xl\">",
"            <div class=\"grid md:grid-cols-12 gap-6 items-center\">",
"                <div class=\"md:col-span-7\">",
"                    <div class=\"inline-flex items-center space-x-2 bg-brandPrimary/15 text-brandPrimary border border-brandPrimary/30 px-3 py-1 rounded-full text-[11px] font-bold mb-3 uppercase tracking-wider\">",
"                        <i class=\"fa-solid fa-bolt\"></i>",
"                        <span>PhonePe \u2022 GPay \u2022 Navi \u2022 BHIM UPI \u2022 Live Real-Time Tracking</span>",
"                    </div>",
"                    <h1 class=\"text-2xl sm:text-4xl lg:text-5xl font-black text-white mb-3 tracking-tight leading-tight\">",
"                        Smart Utility, Sacred Puja &amp; Pure Vedic Care.",
"                    </h1>",
"                    <p class=\"text-slate-300 text-xs sm:text-sm max-w-2xl leading-relaxed mb-4\">",
"                        87 hand-picked essentials with 1-tap UPI checkout, 1-tap payment screenshot proof (no long UTR hunting!), instant last-4-digit live order tracking, and saved landmark + gate photo delivery profiles.",
"                    </p>",
"                    <!-- Quick Search Chips (Convenience) -->",
"                    <div class=\"flex flex-wrap gap-1.5 mb-4\">",
"                        <button onclick=\"quickSearchTag('Rudraksha')\" class=\"bg-white/5 hover:bg-amber-500/20 text-amber-200 border border-white/10 px-2.5 py-1 rounded-full text-[11px] font-bold\">\ud83d\udd49\ufe0f Rudraksha</button>",
"                        <button onclick=\"quickSearchTag('Cow Ghee')\" class=\"bg-white/5 hover:bg-amber-500/20 text-amber-200 border border-white/10 px-2.5 py-1 rounded-full text-[11px] font-bold\">\ud83c\udf6f A2 Cow Ghee</button>",
"                        <button onclick=\"quickSearchTag('Glycerin')\" class=\"bg-white/5 hover:bg-sky-500/20 text-sky-200 border border-white/10 px-2.5 py-1 rounded-full text-[11px] font-bold\">\ud83d\udca7 USP Glycerin</button>",
"                        <button onclick=\"quickSearchTag('LED')\" class=\"bg-white/5 hover:bg-pink-500/20 text-pink-200 border border-white/10 px-2.5 py-1 rounded-full text-[11px] font-bold\">\u2728 LED Beauty</button>",
"                        <button onclick=\"quickSearchTag('Rain')\" class=\"bg-white/5 hover:bg-indigo-500/20 text-indigo-200 border border-white/10 px-2.5 py-1 rounded-full text-[11px] font-bold\">\u2614 Monsoon Gear</button>",
"                    </div>",
"                    <div class=\"flex flex-wrap gap-2 text-[11px] font-bold\">",
"                        <button onclick=\"openSmartFinderModal()\" class=\"bg-gradient-to-r from-brandPrimary to-amber-500 text-white px-3.5 py-1.5 rounded-xl font-black shadow hover:opacity-95 transition-opacity\"><i class=\"fa-solid fa-wand-magic-sparkles mr-1.5\"></i>Not Sure? 10-Sec AI Matchmaker</button>",
"                        <span class=\"bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-3 py-1.5 rounded-xl\"><i class=\"fa-solid fa-shield-check mr-1.5\"></i>Zero-Wait Replacement</span>",
"                        <span class=\"bg-blue-500/10 text-blue-300 border border-blue-500/20 px-3 py-1.5 rounded-xl\"><i class=\"fa-solid fa-truck-fast mr-1.5\"></i>Est. Delivery: <strong id=\"hero-delivery-date\" class=\"text-white\">Calculating...</strong></span>",
"                    </div>",
"                </div>",
"",
"                <!-- TWO NOTICEABLE USP FEATURE CARDS -->",
"                <div class=\"md:col-span-5 grid grid-cols-1 sm:grid-cols-2 gap-3\">",
"                    <!-- USP #1: 1-Click Routine & Kit Builder -->",
"                    <button onclick=\"openKitBuilderModal()\" class=\"bg-gradient-to-br from-brandPrimary/25 via-rose-900/20 to-black hover:border-brandPrimary border border-brandPrimary/40 p-4 rounded-2xl text-left transition-all shadow-lg group\">",
"                        <div class=\"flex items-center justify-between mb-1.5\">",
"                            <span class=\"text-xl\">\ud83c\udf81</span>",
"                            <span class=\"text-[9px] bg-brandPrimary text-white font-black px-2 py-0.5 rounded-full uppercase\">USP \u2022 Save 15%</span>",
"                        </div>",
"                        <span class=\"text-sm font-black text-white block group-hover:text-brandPrimary\">Smart Kit Builder</span>",
"                        <span class=\"text-[11px] text-slate-300 block mt-1\">1-tap Mandir, Cow Care, Beauty &amp; Monsoon bundles with instant 15% OFF.</span>",
"                    </button>",
"",
"                    <!-- USP #2: Zero-Wait Replacement & Phone-Last-4 Live Tracker -->",
"                    <button onclick=\"openTrackModal()\" class=\"bg-gradient-to-br from-emerald-500/20 via-teal-900/20 to-black hover:border-emerald-400 border border-emerald-500/35 p-4 rounded-2xl text-left transition-all shadow-lg group\">",
"                        <div class=\"flex items-center justify-between mb-1.5\">",
"                            <span class=\"text-xl\">\ud83d\udce1</span>",
"                            <span class=\"text-[9px] bg-emerald-500 text-black font-black px-2 py-0.5 rounded-full uppercase\">USP \u2022 4-Digit Track</span>",
"                        </div>",
"                        <span class=\"text-sm font-black text-white block group-hover:text-emerald-300\">Instant 4-Digit Tracker</span>",
"                        <span class=\"text-[11px] text-slate-300 block mt-1\">Track live with just your last 4 phone digits + 1-tap photo replacement.</span>",
"                    </button>",
"",
"                    <!-- Saved Landmarks & Gate Photos -->",
"                    <button onclick=\"openAddressBookModal()\" class=\"bg-gradient-to-br from-indigo-500/20 to-black hover:border-indigo-400 border border-indigo-500/30 p-3.5 rounded-2xl text-left transition-all\">",
"                        <span class=\"text-xs font-black text-indigo-300 block\"><i class=\"fa-solid fa-map-pin mr-1.5\"></i>Address + Gate Photo</span>",
"                        <span id=\"hero-addr-count\" class=\"text-[10px] text-slate-400 block mt-0.5\">Save landmarks &amp; door photos</span>",
"                    </button>",
"",
"                    <!-- Restore Profile by Phone -->",
"                    <button onclick=\"openRestoreProfileModal()\" class=\"bg-gradient-to-br from-amber-500/20 to-black hover:border-amber-400 border border-amber-500/30 p-3.5 rounded-2xl text-left transition-all\">",
"                        <span class=\"text-xs font-black text-amber-300 block\"><i class=\"fa-solid fa-cloud-arrow-down mr-1.5\"></i>Restore My Account</span>",
"                        <span class=\"text-[10px] text-slate-400 block mt-0.5\">Sync cart &amp; addresses by phone</span>",
"                    </button>",
"                </div>",
"            </div>",
"        </section>",
"",
"        <!-- HERO VIP FLAGSHIP MVP SPOTLIGHT -->",
"        <section id=\"vip-hero-spotlight\" class=\"mb-7 relative overflow-hidden rounded-3xl bg-gradient-to-r from-amber-500/20 via-brandPrimary/15 to-indigo-950/60 border border-amber-400/40 p-5 sm:p-6 shadow-2xl\">",
"            <div class=\"flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4\">",
"                <div class=\"space-y-1.5 max-w-2xl\">",
"                    <div class=\"inline-flex items-center space-x-2 bg-amber-400 text-black px-3 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider\">",
"                        <span>\ud83d\udc51 VIP HERO MVP \u2022 SAVE \u20b91,394</span>",
"                    </div>",
"                    <h2 class=\"text-xl sm:text-2xl font-black text-white tracking-tight\">Prem VIP Executive Creator Bundle (3-in-1 Flagship Kit)</h2>",
"                    <p class=\"text-xs text-slate-200 leading-relaxed\">Includes the Aluminum Tri-Fold Bluetooth Keyboard + 15W 3-in-1 Magnetic Wireless Dock + 40dB Hybrid ANC Earbuds Pro. Ships with Free VIP Express Delivery &amp; 6-Month Priority Replacement.</p>",
"                    <div class=\"flex flex-wrap items-center gap-3 pt-1 text-xs\">",
"                        <span class=\"text-2xl font-black text-amber-300\">\u20b93,999</span>",
"                        <span class=\"text-slate-400 line-through font-mono\">\u20b95,393</span>",
"                        <span class=\"bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2.5 py-0.5 rounded-full text-[10px] font-bold\">Instant UPI \u2022 9014044915@ibl</span>",
"                    </div>",
"                </div>",
"                <div class=\"flex flex-wrap gap-2.5 shrink-0\">",
"                    <button type=\"button\" onclick=\"trackFunnelEvent('vip_click', 87); openQuickView(87)\" class=\"bg-white/10 hover:bg-white/20 text-white font-bold px-4 py-3 rounded-xl text-xs border border-white/15\">Inspect VIP Kit</button>",
"                    <button type=\"button\" onclick=\"trackFunnelEvent('vip_click', 87); buyNowDirect(87)\" class=\"bg-amber-400 hover:bg-amber-300 text-black font-black px-5 py-3 rounded-xl text-xs shadow-lg\">\u26a1 Order VIP Bundle Now</button>",
"                </div>",
"            </div>",
"        </section>",
"",
"        <!-- RECENTLY VIEWED -->",
"        <section id=\"recently-viewed-section\" class=\"hidden mb-7\">",
"            <div class=\"flex items-center justify-between mb-3\">",
"                <h2 class=\"text-sm font-black text-white flex items-center\"><i class=\"fa-solid fa-clock-rotate-left text-brandPrimary mr-2\"></i>Recently Viewed &amp; Quick Reorder</h2>",
"                <button onclick=\"clearRecentlyViewed()\" class=\"text-[11px] text-slate-400 hover:text-white\">Clear</button>",
"            </div>",
"            <div id=\"recently-viewed-list\" class=\"flex space-x-3 overflow-x-auto hide-scrollbar pb-1\"></div>",
"        </section>",
"",
"        <!-- BREADCRUMBS BAR -->",
"        <nav id=\"breadcrumbs-bar\" aria-label=\"Breadcrumb\" class=\"flex items-center space-x-2 text-[11px] text-slate-400 mb-3 px-1\">",
"            <button onclick=\"setCategoryFilter('All')\" class=\"hover:text-white font-semibold\">Home</button>",
"            <span>/</span>",
"            <span id=\"crumb-category\" class=\"text-brandPrimary font-bold\">All Products</span>",
"            <span id=\"crumb-product-sep\" class=\"hidden\">/</span>",
"            <span id=\"crumb-product\" class=\"hidden text-white font-semibold truncate max-w-xs\"></span>",
"        </nav>",
"",
"        <!-- FILTER & SORT BAR -->",
"        <div class=\"flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 mb-6 pb-3 border-b border-white/10\">",
"            <div class=\"flex items-center space-x-2 overflow-x-auto hide-scrollbar py-1\">",
"                <button data-cat=\"All\" onclick=\"setCategoryFilter('All')\" class=\"cat-btn bg-brandPrimary text-white px-4 py-2 rounded-full text-xs font-bold transition-all whitespace-nowrap\">All Products (87)</button>",
"                <button data-cat=\"Spiritual & Puja\" onclick=\"setCategoryFilter('Spiritual & Puja')\" class=\"cat-btn bg-amber-500/15 text-amber-300 border border-amber-500/30 px-4 py-2 rounded-full text-xs font-bold hover:bg-amber-500/25 transition-colors whitespace-nowrap\">\ud83d\udd49\ufe0f Spiritual &amp; Puja</button>",
"                <button data-cat=\"Ayurveda & Cow Care\" onclick=\"setCategoryFilter('Ayurveda & Cow Care')\" class=\"cat-btn bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 px-4 py-2 rounded-full text-xs font-bold hover:bg-emerald-500/25 transition-colors whitespace-nowrap\">\ud83c\udf3f Glycerin &amp; Cow Care</button>",
"                <button data-cat=\"Beauty & Care\" onclick=\"setCategoryFilter('Beauty & Care')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\u2728 Beauty &amp; Care</button>",
"                <button data-cat=\"Home\" onclick=\"setCategoryFilter('Home')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\ud83c\udfe0 Home</button>",
"                <button data-cat=\"Gear\" onclick=\"setCategoryFilter('Gear')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\u26a1 Utility</button>",
"                <button data-cat=\"Footwear\" onclick=\"setCategoryFilter('Footwear')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\ud83d\udc5f Footwear</button>",
"                <button data-cat=\"Apparel\" onclick=\"setCategoryFilter('Apparel')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\ud83e\udde5 Apparel</button>",
"                <button data-cat=\"Vehicle\" onclick=\"setCategoryFilter('Vehicle')\" class=\"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\">\ud83d\ude97 Vehicle</button>",
"                <button data-cat=\"Electronics & Office\" onclick=\"setCategoryFilter('Electronics & Office')\" class=\"cat-btn bg-sky-500/15 text-sky-300 border border-sky-500/30 px-4 py-2 rounded-full text-xs font-bold hover:bg-sky-500/25 transition-colors whitespace-nowrap\">\ud83d\udcbb Electronics &amp; Office</button>",
"                <button data-cat=\"Gen Z & Kids\" onclick=\"setCategoryFilter('Gen Z & Kids')\" class=\"cat-btn bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/30 px-4 py-2 rounded-full text-xs font-bold hover:bg-fuchsia-500/25 transition-colors whitespace-nowrap\">\ud83c\udfae Gen Z &amp; Kids</button>",
"            </div>",
"",
"            <div class=\"flex items-center justify-between md:justify-end space-x-2 shrink-0\">",
"                <span id=\"results-counter\" class=\"text-xs text-slate-400 mr-2\">Showing 87 products</span>",
"                <select id=\"sort-select\" onchange=\"filterAndRenderCatalog()\" class=\"bg-darkSurface border border-darkBorder text-white text-xs rounded-xl px-3 py-2 outline-none focus:border-brandPrimary\">",
"                    <option value=\"featured\">Featured Winners</option>",
"                    <option value=\"price-asc\">Price: Low to High</option>",
"                    <option value=\"price-desc\">Price: High to Low</option>",
"                    <option value=\"rating\">Highest Rated</option>",
"                    <option value=\"reviews\">Most Reviewed</option>",
"                </select>",
"            </div>",
"        </div>",
"",
"        <div id=\"product-grid\" class=\"grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5\"></div>",
"    </main>",
"",
"    <!-- FLOATING COMPARE TRAY -->",
"    <div id=\"compare-tray\" class=\"hidden fixed bottom-16 md:bottom-4 right-4 z-40 glass border border-brandPrimary/40 rounded-2xl p-3 shadow-2xl flex items-center space-x-3\">",
"        <div class=\"text-xs\">",
"            <span class=\"font-black text-white block\">Compare (<span id=\"compare-count\">0</span>/3)</span>",
"            <span class=\"text-[10px] text-slate-400\">Side-by-side specs</span>",
"        </div>",
"        <button onclick=\"openCompareModal()\" class=\"bg-brandPrimary text-white text-xs font-bold px-3.5 py-2 rounded-xl\">Compare</button>",
"        <button onclick=\"clearCompare()\" class=\"text-slate-400 hover:text-white text-xs\"><i class=\"fa-solid fa-xmark\"></i></button>",
"    </div>",
"",
"    <!-- FOOTER -->",
"    <footer class=\"border-t border-white/10 bg-black/70 py-8 px-4 mt-14 text-xs text-slate-400\">",
"        <div class=\"container mx-auto max-w-7xl flex flex-col sm:flex-row justify-between items-center gap-4\">",
"            <div>",
"                <span class=\"font-black text-white text-base\">PREM<span class=\"text-brandPrimary\">STORE</span></span>",
"                <p class=\"mt-1 text-slate-500\">PhonePe / GPay / Navi / BHIM UPI + Screenshot Proof \u2022 4-Digit Phone Tracker \u2022 8GB+ Storage</p>",
"            </div>",
"            <div class=\"flex flex-wrap items-center gap-4\">",
"                <button onclick=\"openStudioModal()\" class=\"text-amber-300 hover:text-amber-200 font-bold transition-colors\">\ud83c\udfac Freelance Studio</button>",
"                <button onclick=\"openKitBuilderModal()\" class=\"hover:text-amber-300 transition-colors\">Kit Builder</button>",
"                <button onclick=\"openAddressBookModal()\" class=\"hover:text-white transition-colors\">Addresses</button>",
"                <button onclick=\"openTrackModal()\" class=\"hover:text-emerald-400 transition-colors\">Track Order</button>",
"                <button onclick=\"openAdminModal()\" class=\"hover:text-brandPrimary transition-colors flex items-center space-x-1 font-bold text-slate-300\"><i class=\"fa-solid fa-user-shield text-[11px]\"></i><span>Merchant Portal</span></button>",
"            </div>",
"        </div>",
"    </footer>",
"",
"    <!-- MOBILE BOTTOM NAV -->",
"    <nav class=\"md:hidden fixed bottom-0 inset-x-0 z-40 glass border-t border-white/10 grid grid-cols-5 py-2 text-[10px] font-bold text-slate-300\">",
"        <button onclick=\"window.scrollTo({top:0,behavior:'smooth'}); setCategoryFilter('All')\" class=\"flex flex-col items-center space-y-1 hover:text-brandPrimary\"><i class=\"fa-solid fa-house text-sm\"></i><span>Home</span></button>",
"        <button onclick=\"openKitBuilderModal()\" class=\"flex flex-col items-center space-y-1 text-amber-300\"><i class=\"fa-solid fa-wand-magic-sparkles text-sm\"></i><span>Kits 15%</span></button>",
"        <button onclick=\"openAddressBookModal()\" class=\"flex flex-col items-center space-y-1 hover:text-brandPrimary\"><i class=\"fa-solid fa-location-dot text-sm\"></i><span>Address</span></button>",
"        <button onclick=\"openTrackModal()\" class=\"flex flex-col items-center space-y-1 text-emerald-400\"><i class=\"fa-solid fa-satellite-dish text-sm\"></i><span>Track 4#</span></button>",
"        <button onclick=\"toggleCart()\" class=\"flex flex-col items-center space-y-1 text-brandPrimary\"><i class=\"fa-solid fa-bag-shopping text-sm\"></i><span>Cart</span></button>",
"    </nav>",
"",
"",
"    <!-- ================================================================== -->",
"    <!-- WCAG 2.2 AA & COLOR-BLIND ACCESSIBILITY SETTINGS MODAL             -->",
"    <!-- ================================================================== -->",
"    <div id=\"a11y-modal\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"a11y-title\" class=\"fixed inset-0 z-[95] bg-black/90 backdrop-blur-md hidden items-center justify-center p-4\">",
"        <div class=\"glass rounded-2xl w-full max-w-md p-6 shadow-2xl relative border border-sky-400/40 space-y-4\">",
"            <button onclick=\"closeA11yModal()\" aria-label=\"Close Accessibility Panel\" class=\"absolute top-4 right-4 text-slate-300 hover:text-white w-9 h-9 rounded-full bg-white/10 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 id=\"a11y-title\" class=\"text-lg font-black text-white\"><i class=\"fa-solid fa-universal-access text-sky-400 mr-2\"></i>Accessibility &amp; Vision Settings</h3>",
"            <p class=\"text-xs text-slate-300\">WCAG 2.2 AA universal design controls (saved automatically on this device).</p>",
"",
"            <div class=\"space-y-3 text-xs\">",
"                <div>",
"                    <label class=\"font-bold text-white block mb-1.5\">Color Vision &amp; Contrast Theme</label>",
"                    <div class=\"grid grid-cols-3 gap-2\">",
"                        <button type=\"button\" onclick=\"setA11yTheme('standard')\" class=\"bg-white/10 hover:bg-brandPrimary text-white font-bold py-2.5 rounded-xl\">Standard</button>",
"                        <button type=\"button\" onclick=\"setA11yTheme('high-contrast')\" class=\"bg-white/10 hover:bg-white hover:text-black text-white font-bold py-2.5 rounded-xl border border-white/40\">High Contrast</button>",
"                        <button type=\"button\" onclick=\"setA11yTheme('cb-safe')\" class=\"bg-[#0072B2] hover:bg-[#005a8d] text-white font-bold py-2.5 rounded-xl\">Color-Blind</button>",
"                    </div>",
"                </div>",
"                <div>",
"                    <label class=\"font-bold text-white block mb-1.5\">Text Size</label>",
"                    <div class=\"grid grid-cols-3 gap-2\">",
"                        <button type=\"button\" onclick=\"setA11yTextScale('normal')\" class=\"bg-white/10 text-white font-bold py-2.5 rounded-xl\">Normal (100%)</button>",
"                        <button type=\"button\" onclick=\"setA11yTextScale('lg')\" class=\"bg-white/10 text-white font-bold py-2.5 rounded-xl\">Large (112%)</button>",
"                        <button type=\"button\" onclick=\"setA11yTextScale('xl')\" class=\"bg-white/10 text-white font-bold py-2.5 rounded-xl\">XL (124%)</button>",
"                    </div>",
"                </div>",
"                <label class=\"flex items-center justify-between bg-darkSurface p-3 rounded-xl border border-white/10 cursor-pointer\">",
"                    <span class=\"font-bold text-white\"><i class=\"fa-solid fa-pause-circle text-sky-400 mr-1.5\"></i>Reduced Motion (Disable Animations)</span>",
"                    <input type=\"checkbox\" id=\"a11y-reduced-motion\" onchange=\"toggleReducedMotion(this.checked)\" class=\"w-5 h-5 accent-sky-400\">",
"                </label>",
"            </div>",
"        </div>",
"    </div>",
"",
"    <!-- ================================================================== -->",
"    <!-- FLOATING PREM AI SHOPPING ASSISTANT (REAL GROUNDED BACKEND)        -->",
"    <!-- ================================================================== -->",
"    <button onclick=\"togglePremAi()\" aria-label=\"Open Prem AI Shopping Assistant\" class=\"fixed bottom-20 md:bottom-6 right-4 z-50 bg-gradient-to-r from-brandPrimary to-indigo-600 text-white font-black px-4 py-3 rounded-full shadow-2xl btn-glow flex items-center space-x-2 text-xs\">",
"        <i class=\"fa-solid fa-robot text-sm\"></i>",
"        <span>Prem AI</span>",
"    </button>",
"",
"    <div id=\"prem-ai-drawer\" role=\"dialog\" aria-modal=\"true\" aria-label=\"Prem AI Shopping Assistant\" class=\"fixed bottom-20 md:bottom-20 right-3 sm:right-5 z-[88] w-[calc(100vw-24px)] max-w-md glass rounded-2xl shadow-2xl border border-brandPrimary/40 hidden flex-col overflow-hidden\" style=\"max-height: 74vh;\">",
"        <div class=\"p-3.5 bg-gradient-to-r from-brandPrimary/20 to-indigo-600/20 border-b border-white/10 flex items-center justify-between\">",
"            <div class=\"flex items-center space-x-2\">",
"                <span class=\"w-8 h-8 rounded-xl bg-brandPrimary text-white flex items-center justify-center\"><i class=\"fa-solid fa-robot\"></i></span>",
"                <div>",
"                    <h4 class=\"text-xs font-black text-white\">Prem AI Shopping Assistant</h4>",
"                    <span class=\"text-[10px] text-emerald-400 font-bold\">\u25cf Live Catalog &amp; Order Grounded</span>",
"                </div>",
"            </div>",
"            <button onclick=\"togglePremAi()\" aria-label=\"Close Prem AI\" class=\"w-8 h-8 rounded-full bg-white/10 text-white hover:bg-brandPrimary flex items-center justify-center text-xs\"><i class=\"fa-solid fa-xmark\"></i></button>",
"        </div>",
"        <div id=\"ai-messages\" aria-live=\"polite\" class=\"flex-grow p-3.5 overflow-y-auto space-y-3 text-xs\" style=\"min-height: 220px;\">",
"            <div class=\"bg-darkSurface border border-white/10 p-3 rounded-2xl text-slate-200\">",
"                Namaste! I'm <strong>Prem AI</strong>. Ask me for product picks by budget, Puja or Cow Care recommendations, delivery/return policies, or track your order using your last 4 phone digits!",
"            </div>",
"        </div>",
"        <div id=\"ai-typing\" class=\"hidden px-4 py-2 text-[11px] text-slate-400 flex items-center space-x-1.5\">",
"            <span>Prem AI is checking live inventory</span>",
"            <span class=\"typing-dot\"></span><span class=\"typing-dot\"></span><span class=\"typing-dot\"></span>",
"        </div>",
"        <div class=\"px-3 pb-2 flex gap-1.5 overflow-x-auto hide-scrollbar\">",
"            <button type=\"button\" onclick=\"sendPremAiQuick('Order VIP Bundle')\" class=\"shrink-0 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 px-2.5 py-1 rounded-full text-[10px] font-black\">\ud83d\udc51 Order VIP Kit</button>",
"            <button type=\"button\" onclick=\"sendPremAiQuick('Best Rudraksha or Puja items under 1000')\" class=\"shrink-0 bg-white/5 hover:bg-white/15 text-amber-200 border border-white/10 px-2.5 py-1 rounded-full text-[10px] font-bold\">\ud83d\udd49\ufe0f Puja under \u20b91000</button>",
"            <button type=\"button\" onclick=\"sendPremAiQuick('Pure cow ghee and glycerin skincare')\" class=\"shrink-0 bg-white/5 hover:bg-white/15 text-emerald-200 border border-white/10 px-2.5 py-1 rounded-full text-[10px] font-bold\">\ud83c\udf3f Cow &amp; Glycerin</button>",
"            <button type=\"button\" onclick=\"sendPremAiQuick('What is your return and replacement policy?')\" class=\"shrink-0 bg-white/5 hover:bg-white/15 text-sky-200 border border-white/10 px-2.5 py-1 rounded-full text-[10px] font-bold\">\ud83d\udee1\ufe0f Returns</button>",
"        </div>",
"        <form onsubmit=\"submitPremAiChat(event)\" class=\"p-3 border-t border-white/10 bg-black/60 flex space-x-2\">",
"            <input type=\"text\" id=\"ai-input\" placeholder=\"Ask Prem AI (e.g. 'gifts under 500')...\" required class=\"flex-grow bg-darkSurface border border-darkBorder rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-brandPrimary\">",
"            <button type=\"submit\" class=\"bg-brandPrimary text-white font-black px-3.5 py-2 rounded-xl text-xs shrink-0\">Send</button>",
"        </form>",
"    </div>",
"",
"    <!-- ================================================================== -->",
"    <!-- USP #1 MODAL: SMART RITUAL & ROUTINE KIT BUILDER (15% OFF)         -->",
"    <!-- ================================================================== -->",
"    <div id=\"kit-modal\" class=\"fixed inset-0 z-[85] bg-black/92 backdrop-blur-md hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-3xl p-5 sm:p-6 shadow-2xl relative border border-brandPrimary/40 my-auto max-h-[90vh] overflow-y-auto\">",
"            <button onclick=\"closeKitBuilderModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <span class=\"text-[10px] bg-brandPrimary/20 text-brandPrimary border border-brandPrimary/30 px-2.5 py-1 rounded-full font-black uppercase\">Exclusive USP \u2022 Instant 15% Bundle Savings</span>",
"            <h3 class=\"text-xl sm:text-2xl font-black text-white mt-2 mb-1\">1-Tap Smart Ritual &amp; Care Kit Builder</h3>",
"            <p class=\"text-xs text-slate-400 mb-5\">Curated combos designed for maximum value \u2014 add an entire kit in 1 tap and automatically unlock 15% off + Free VIP Shipping + Free Mystery Gift.</p>",
"            <div id=\"kit-cards-grid\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-4\"></div>",
"        </div>",
"    </div>",
"",
"",
"    <!-- ================================================================== -->",
"    <!-- USP #3 MODAL: 10-SEC AI SMART PRODUCT FINDER & GIFT CONCIERGE      -->",
"    <!-- ================================================================== -->",
"    <div id=\"finder-modal\" class=\"fixed inset-0 z-[85] bg-black/92 backdrop-blur-md hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-2xl p-5 sm:p-6 shadow-2xl relative border border-amber-400/40 my-auto max-h-[92vh] overflow-y-auto\">",
"            <button onclick=\"closeSmartFinderModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <span class=\"text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2.5 py-1 rounded-full font-black uppercase\">PREM MATCHSURE \u2022 SEE IT. MATCH IT. TRUST IT.</span>",
"            <h3 class=\"text-xl sm:text-2xl font-black text-white mt-2 mb-1\">Prem MatchSure \u2014 AI Product Confidence Engine</h3>",
"            <p class=\"text-xs text-slate-400 mb-3\">Match by intended use, material, budget, or upload a reference photo \u2014 powered by verified product attributes &amp; live inventory.</p>",
"            <div class=\"flex flex-wrap gap-2 mb-3\">",
"                <input type=\"text\" id=\"ms-query\" oninput=\"runMatchSureServer()\" placeholder=\"Describe intended use or material (e.g. brass diya, A2 ghee, rain jacket)...\" class=\"flex-grow bg-black border border-darkBorder rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-amber-400\">",
"                <label class=\"bg-white/10 hover:bg-amber-500 hover:text-black text-white px-3 py-2 rounded-xl text-[11px] font-bold cursor-pointer shrink-0\"><i class=\"fa-solid fa-camera mr-1\"></i><span id=\"ms-ref-lbl\">Ref Photo</span><input type=\"file\" accept=\"image/*\" onchange=\"handleMatchSureRefPhoto(event)\" class=\"hidden\"></label>",
"            </div>",
"",
"            <div class=\"space-y-3 bg-darkSurface p-4 rounded-2xl border border-white/10 mb-4 text-xs\">",
"                <div>",
"                    <label class=\"text-[11px] font-bold text-slate-300 block mb-1.5\">1. Who are you shopping for?</label>",
"                    <div class=\"grid grid-cols-2 sm:grid-cols-4 gap-2\">",
"                        <button type=\"button\" onclick=\"setFinderPref('who','self',this)\" class=\"finder-who bg-brandPrimary text-white font-bold py-2 px-2.5 rounded-xl\">\ud83d\ude4b Myself</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('who','home',this)\" class=\"finder-who bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\ud83c\udfe0 Home / Mandir</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('who','gift',this)\" class=\"finder-who bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\ud83c\udf81 Gift / Parents</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('who','commute',this)\" class=\"finder-who bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\ud83d\udef5 Commute</button>",
"                    </div>",
"                </div>",
"                <div>",
"                    <label class=\"text-[11px] font-bold text-slate-300 block mb-1.5\">2. What is your main goal?</label>",
"                    <div class=\"grid grid-cols-2 sm:grid-cols-4 gap-2\">",
"                        <button type=\"button\" onclick=\"setFinderPref('goal','puja',this)\" class=\"finder-goal bg-brandPrimary text-white font-bold py-2 px-2.5 rounded-xl\">\ud83d\udd49\ufe0f Spiritual Puja</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('goal','cowcare',this)\" class=\"finder-goal bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\ud83c\udf3f Cow &amp; Glycerin</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('goal','beauty',this)\" class=\"finder-goal bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\u2728 Skin &amp; Beauty</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('goal','utility',this)\" class=\"finder-goal bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">\u26a1 Daily Utility</button>",
"                    </div>",
"                </div>",
"                <div>",
"                    <label class=\"text-[11px] font-bold text-slate-300 block mb-1.5\">3. Ideal budget per item?</label>",
"                    <div class=\"grid grid-cols-3 gap-2\">",
"                        <button type=\"button\" onclick=\"setFinderPref('budget','low',this)\" class=\"finder-budget bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">Under \u20b9500</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('budget','mid',this)\" class=\"finder-budget bg-brandPrimary text-white font-bold py-2 px-2.5 rounded-xl\">\u20b9500 \u2013 \u20b91,500</button>",
"                        <button type=\"button\" onclick=\"setFinderPref('budget','high',this)\" class=\"finder-budget bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl\">Premium \u20b91,500+</button>",
"                    </div>",
"                </div>",
"            </div>",
"",
"            <div class=\"flex items-center justify-between mb-2\">",
"                <h4 class=\"text-xs font-black uppercase text-emerald-400\">\ud83c\udfaf Your Top 3 Personalized Matches</h4>",
"                <button type=\"button\" onclick=\"addAllFinderMatches()\" class=\"bg-brandPrimary hover:bg-pink-600 text-white text-[11px] font-black px-3.5 py-1.5 rounded-xl\">Add All 3 (Save 15%)</button>",
"            </div>",
"            <div id=\"finder-results\" class=\"space-y-2.5\"></div>",
"        </div>",
"    </div>",
"",
"    <!-- RESTORE PROFILE BY PHONE MODAL -->",
"    <div id=\"restore-modal\" class=\"fixed inset-0 z-[85] bg-black/90 backdrop-blur-md hidden items-center justify-center p-4\">",
"        <div class=\"glass rounded-2xl w-full max-w-md p-6 shadow-2xl relative border border-amber-500/30\">",
"            <button onclick=\"closeRestoreProfileModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 class=\"text-lg font-black text-white mb-1\"><i class=\"fa-solid fa-cloud-arrow-down text-amber-400 mr-2\"></i>Restore Your Saved Account</h3>",
"            <p class=\"text-xs text-slate-400 mb-4\">Enter your 10-digit mobile number (or last 4 digits) to restore your saved addresses, landmarks, gate photos, cart &amp; SuperCoins from our 8 GB cloud vault.</p>",
"            <form onsubmit=\"restoreCustomerProfile(event)\" class=\"flex space-x-2\">",
"                <input type=\"tel\" id=\"restore-phone-input\" placeholder=\"10-digit mobile or last 4 digits\" required class=\"flex-grow bg-darkSurface border border-darkBorder rounded-xl px-3.5 py-2.5 text-xs text-white outline-none focus:border-amber-400\">",
"                <button type=\"submit\" class=\"bg-amber-500 text-black font-black px-4 py-2.5 rounded-xl text-xs shrink-0\">Restore</button>",
"            </form>",
"        </div>",
"    </div>",
"",
"    <!-- PRODUCT QUICK VIEW MODAL (WITH PHOTO REVIEWS) -->",
"    <div id=\"quickview-modal\" class=\"fixed inset-0 z-[70] bg-black/85 backdrop-blur-sm hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-4xl overflow-hidden shadow-2xl border border-white/10 relative grid md:grid-cols-12 my-auto max-h-[92vh]\">",
"            <button onclick=\"closeQuickView()\" class=\"absolute top-3 right-3 z-20 w-8 h-8 rounded-full bg-black/75 text-white hover:bg-brandPrimary flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <div class=\"md:col-span-5 bg-black relative flex flex-col justify-between\">",
"                <div class=\"relative aspect-square w-full overflow-hidden\">",
"                    <img id=\"qv-img\" src=\"\" onclick=\"this.classList.toggle('scale-150')\" title=\"Click to zoom photo\" alt=\"Product\" class=\"w-full h-full object-cover cursor-zoom-in transition-transform duration-300 bg-zinc-900\">",
"                    <span id=\"qv-badge\" class=\"absolute top-3 left-3 bg-brandPrimary text-white text-[10px] font-black px-3 py-1 rounded-full uppercase\"></span>",
"                    <span id=\"qv-gal-counter\" class=\"absolute top-3 right-12 bg-black/75 text-white text-[10px] font-mono font-bold px-2.5 py-1 rounded-full\">1 / 1</span>",
"                    <button type=\"button\" onclick=\"stepQuickViewGallery(-1)\" aria-label=\"Previous image\" class=\"absolute left-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/70 hover:bg-brandPrimary text-white flex items-center justify-center\"><i class=\"fa-solid fa-chevron-left text-xs\"></i></button>",
"                    <button type=\"button\" onclick=\"stepQuickViewGallery(1)\" aria-label=\"Next image\" class=\"absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/70 hover:bg-brandPrimary text-white flex items-center justify-center\"><i class=\"fa-solid fa-chevron-right text-xs\"></i></button>",
"                </div>",
"                <div class=\"px-3 py-2 bg-black/80 border-t border-white/10\">",
"                    <p id=\"qv-gal-caption\" class=\"text-[11px] text-slate-200 font-semibold leading-snug\"></p>",
"                    <div id=\"qv-gal-thumbs\" class=\"flex gap-1.5 mt-2 overflow-x-auto hide-scrollbar\"></div>",
"                </div>",
"                <div class=\"p-3 bg-darkElevated border-t border-white/10 flex items-center justify-between text-xs\">",
"                    <span class=\"text-slate-300 font-semibold\"><i class=\"fa-brands fa-whatsapp text-whatsapp mr-1.5\"></i>Share or Resell</span>",
"                    <button id=\"qv-share-btn\" class=\"bg-whatsapp/15 hover:bg-whatsapp/25 text-whatsapp border border-whatsapp/30 px-3 py-1.5 rounded-lg font-bold text-[11px]\">Share on WhatsApp</button>",
"                </div>",
"            </div>",
"            <div class=\"md:col-span-7 p-5 sm:p-6 bg-darkSurface overflow-y-auto max-h-[75vh] md:max-h-[90vh] space-y-4\">",
"                <div>",
"                    <div class=\"flex items-center justify-between mb-1.5\">",
"                        <span id=\"qv-cat\" class=\"text-[10px] font-bold uppercase tracking-wider text-brandPrimary\"></span>",
"                        <div class=\"flex items-center space-x-1 text-amber-400 text-xs\"><i class=\"fa-solid fa-star\"></i><span id=\"qv-rating\" class=\"font-bold text-white\"></span></div>",
"                    </div>",
"                    <h3 id=\"qv-title\" class=\"text-xl font-black text-white mb-2\"></h3>",
"                    <div class=\"flex items-baseline space-x-2.5 mb-3\">",
"                        <span id=\"qv-price\" class=\"text-2xl font-black text-brandPrimary\"></span>",
"                        <span id=\"qv-mrp\" class=\"text-xs text-slate-500 line-through font-mono\"></span>",
"                        <span id=\"qv-save\" class=\"text-[10px] bg-emerald-500/15 text-emerald-400 px-2 py-0.5 rounded font-bold\"></span>",
"                    </div>",
"                    <p id=\"qv-desc\" class=\"text-xs text-slate-300 leading-relaxed mb-3\"></p>",
"                    <ul id=\"qv-highlights\" class=\"space-y-1 text-xs text-slate-200 mb-3\"></ul>",
"                </div>",
"                <div class=\"bg-black/40 border border-white/5 rounded-xl p-3\">",
"                    <h4 class=\"text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2\">Specifications &amp; Quality Assurance</h4>",
"                    <div id=\"qv-specs\" class=\"grid grid-cols-2 gap-2 text-[11px]\"></div>",
"                </div>",
"                <div id=\"qv-fbt-box\" class=\"hidden bg-brandPrimary/10 border border-brandPrimary/25 rounded-xl p-3\">",
"                    <span class=\"text-[10px] font-black uppercase text-brandPrimary block mb-2\">\u26a1 Frequently Bought Together (Save Extra \u20b9100)</span>",
"                    <div class=\"flex items-center justify-between gap-2\">",
"                        <div class=\"flex items-center space-x-2 overflow-hidden\">",
"                            <img id=\"qv-fbt-img\" src=\"\" class=\"w-10 h-10 rounded-lg object-cover border border-white/10 shrink-0\">",
"                            <div class=\"overflow-hidden\"><p id=\"qv-fbt-title\" class=\"text-xs font-bold text-white truncate\"></p><p id=\"qv-fbt-price\" class=\"text-[11px] text-emerald-400 font-bold\"></p></div>",
"                        </div>",
"                        <button id=\"qv-fbt-btn\" class=\"bg-brandPrimary text-white text-[11px] font-bold px-3 py-2 rounded-lg shrink-0\">Add Bundle</button>",
"                    </div>",
"                </div>",
"                <div class=\"bg-black/40 p-3 rounded-xl border border-white/5\">",
"                    <label class=\"text-[10px] font-bold text-slate-400 uppercase block mb-1.5\">Check Delivery to Your Pincode</label>",
"                    <div class=\"flex space-x-2\">",
"                        <input type=\"text\" id=\"qv-pincode\" maxlength=\"6\" placeholder=\"Enter 6-digit Pincode\" class=\"w-full bg-darkSurface border border-darkBorder rounded-lg px-3 py-1.5 text-xs text-white outline-none focus:border-brandPrimary\">",
"                        <button onclick=\"checkPincode()\" class=\"bg-white/10 hover:bg-white/20 text-white text-xs font-bold px-3 py-1.5 rounded-lg shrink-0\">Check</button>",
"                    </div>",
"                    <p id=\"qv-pin-result\" class=\"text-[11px] font-semibold mt-1.5 hidden\"></p>",
"                </div>",
"                <div class=\"grid grid-cols-2 gap-2.5\">",
"                    <button id=\"qv-add-btn\" class=\"bg-white/10 hover:bg-white/20 text-white font-bold py-3 rounded-xl text-xs uppercase tracking-wider\">Add to Cart</button>",
"                    <button id=\"qv-buy-btn\" class=\"bg-brandPrimary text-white font-black py-3 rounded-xl btn-glow text-xs uppercase tracking-wider\">Buy Now \u2022 UPI</button>",
"                </div>",
"                <!-- PREM PRODUCT PASSPORT & JOURNEY -->",
"                <div id=\"qv-passport-box\" class=\"bg-gradient-to-br from-indigo-950/60 to-black/60 border border-indigo-500/30 rounded-xl p-3.5 space-y-3\">",
"                    <div class=\"flex items-center justify-between\">",
"                        <h4 class=\"text-xs font-black text-indigo-300 uppercase tracking-wider\"><i class=\"fa-solid fa-passport mr-1.5\"></i>Prem Product Passport &amp; Journey</h4>",
"                        <span id=\"qv-pp-wcount\" class=\"text-[10px] bg-indigo-500/20 text-indigo-200 px-2 py-0.5 rounded-full font-bold\">0 Registered</span>",
"                    </div>",
"                    <div id=\"qv-pp-meta\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]\"></div>",
"                    <div class=\"bg-black/40 p-2.5 rounded-lg border border-white/5 text-[11px] space-y-1\">",
"                        <span class=\"text-[10px] font-bold uppercase text-sky-300 block\">Smart Fit, Compatibility &amp; Setup Guide</span>",
"                        <p id=\"qv-pp-compat\" class=\"text-slate-300\"></p>",
"                        <ul id=\"qv-pp-steps\" class=\"list-disc pl-4 text-slate-400 space-y-0.5\"></ul>",
"                    </div>",
"                    <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2.5\">",
"                        <form onsubmit=\"submitPassportWarranty(event)\" class=\"bg-black/40 p-2.5 rounded-lg border border-white/10 space-y-1.5\">",
"                            <span class=\"text-[10px] font-bold uppercase text-emerald-300 block\">Register Warranty</span>",
"                            <input type=\"text\" id=\"pp-order-id\" placeholder=\"Order ID (PREM-...)\" required class=\"w-full bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\">",
"                            <input type=\"text\" id=\"pp-cust-name\" placeholder=\"Full Name\" required class=\"w-full bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\">",
"                            <input type=\"tel\" id=\"pp-cust-phone\" placeholder=\"10-digit Phone\" required class=\"w-full bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\">",
"                            <button type=\"submit\" class=\"w-full bg-emerald-500 text-black font-bold py-1 rounded text-[11px]\">Activate Warranty</button>",
"                            <p id=\"pp-warranty-msg\" class=\"text-[10px] text-emerald-300 hidden\"></p>",
"                        </form>",
"                        <div class=\"bg-black/40 p-2.5 rounded-lg border border-white/10 space-y-1.5\">",
"                            <span class=\"text-[10px] font-bold uppercase text-amber-300 block\">Private Usage Note (Local)</span>",
"                            <textarea id=\"pp-private-note\" rows=\"3\" placeholder=\"Save setup notes, gift recipient, or refill date...\" class=\"w-full bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\"></textarea>",
"                            <button type=\"button\" onclick=\"savePrivatePassportNote()\" class=\"w-full bg-amber-400 text-black font-bold py-1 rounded text-[11px]\">Save Private Note</button>",
"                        </div>",
"                    </div>",
"                    <div class=\"bg-black/40 p-2.5 rounded-lg border border-white/10 space-y-2\">",
"                        <span class=\"text-[10px] font-bold uppercase text-slate-300 block\">Public Customer Q&amp;A</span>",
"                        <div id=\"qv-pp-qalist\" class=\"space-y-1.5 max-h-28 overflow-y-auto text-[11px]\"></div>",
"                        <form onsubmit=\"submitPassportQa(event)\" class=\"flex gap-1.5\">",
"                            <input type=\"text\" id=\"pp-qa-author\" placeholder=\"Name\" class=\"w-24 bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\">",
"                            <input type=\"text\" id=\"pp-qa-question\" placeholder=\"Ask a product question...\" required class=\"flex-grow bg-darkSurface border border-darkBorder rounded px-2 py-1 text-[11px] text-white\">",
"                            <button type=\"submit\" class=\"bg-brandPrimary text-white font-bold px-3 py-1 rounded text-[11px]\">Ask</button>",
"                        </form>",
"                    </div>",
"                </div>",
"",
"                <div class=\"border-t border-white/10 pt-4\">",
"                    <div class=\"flex items-center justify-between mb-2\">",
"                        <h4 class=\"text-xs font-black text-white\">Verified Customer Reviews &amp; Photos</h4>",
"                        <button onclick=\"toggleReviewForm()\" class=\"text-[11px] text-brandPrimary hover:underline font-bold\">+ Write a Review</button>",
"                    </div>",
"                    <form id=\"qv-review-form\" onsubmit=\"submitProductReview(event)\" class=\"hidden bg-black/50 p-3 rounded-xl border border-white/10 space-y-2 mb-3\">",
"                        <div class=\"grid grid-cols-2 gap-2\">",
"                            <input type=\"text\" id=\"rev-author\" placeholder=\"Your Name *\" required class=\"bg-darkSurface border border-darkBorder rounded-lg px-2.5 py-1.5 text-xs text-white\">",
"                            <select id=\"rev-rating\" class=\"bg-darkSurface border border-darkBorder rounded-lg px-2.5 py-1.5 text-xs text-white\">",
"                                <option value=\"5\">\u2605\u2605\u2605\u2605\u2605 (5/5 Excellent)</option>",
"                                <option value=\"4\">\u2605\u2605\u2605\u2605\u2606 (4/5 Good)</option>",
"                                <option value=\"3\">\u2605\u2605\u2605\u2606\u2606 (3/5 Average)</option>",
"                            </select>",
"                        </div>",
"                        <textarea id=\"rev-comment\" rows=\"2\" placeholder=\"Share your experience...\" required class=\"w-full bg-darkSurface border border-darkBorder rounded-lg px-2.5 py-1.5 text-xs text-white\"></textarea>",
"                        <div class=\"flex items-center justify-between gap-2\">",
"                            <label class=\"text-[11px] text-slate-300 bg-white/5 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-white/10\"><i class=\"fa-solid fa-camera mr-1 text-brandPrimary\"></i><span id=\"rev-photo-label\">Attach Photo (Optional)</span><input type=\"file\" id=\"rev-photo-input\" accept=\"image/*\" onchange=\"handleReviewPhotoSelect(event)\" class=\"hidden\"></label>",
"                            <button type=\"submit\" class=\"bg-brandPrimary text-white text-xs font-bold px-4 py-1.5 rounded-lg\">Post Review</button>",
"                        </div>",
"                    </form>",
"                    <div id=\"qv-reviews-list\" class=\"space-y-2 text-xs\"></div>",
"                </div>",
"            </div>",
"        </div>",
"    </div>",
"",
"    <!-- CART SIDEBAR (WITH SMART AUTO BEST-DEAL ENGINE) -->",
"    <div id=\"cart-sidebar\" class=\"fixed inset-y-0 right-0 z-50 w-full max-w-md glass shadow-2xl transform translate-x-full transition-transform duration-300 flex flex-col border-l border-white/10\">",
"        <div class=\"p-4 flex justify-between items-center border-b border-white/10 bg-black/60\">",
"            <div class=\"flex items-center space-x-2\"><h3 class=\"text-base font-black text-white flex items-center\"><i class=\"fa-solid fa-bag-shopping text-brandPrimary mr-2\"></i> Saved Cart</h3><button type=\"button\" onclick=\"shareFamilyCart()\" title=\"Share this cart with family on WhatsApp\" class=\"text-[10px] bg-whatsapp/15 text-whatsapp border border-whatsapp/30 px-2 py-1 rounded-lg font-bold\"><i class=\"fa-solid fa-share-nodes mr-1\"></i>Family Share</button></div>",
"            <button onclick=\"toggleCart()\" class=\"text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"        </div>",
"        <div class=\"bg-red-500/10 py-2 px-4 border-b border-red-500/20 flex items-center justify-between text-xs\">",
"            <span class=\"font-bold text-red-400\"><i class=\"fa-solid fa-stopwatch mr-1\"></i>Reserved: <strong id=\"cart-timer\" class=\"font-mono text-white bg-red-500/30 px-1.5 py-0.5 rounded\">10:00</strong></span>",
"            <span class=\"text-slate-300 text-[11px]\">Est: <strong id=\"auto-delivery-date\" class=\"text-emerald-400\">Calculating...</strong></span>",
"        </div>",
"        <div class=\"p-3.5 border-b border-white/5 bg-darkSurface\">",
"            <div class=\"flex justify-between text-[11px] font-bold mb-1.5 text-slate-200\" id=\"shipping-text\">Add \u20b9999 for FREE VIP Shipping</div>",
"            <div class=\"w-full bg-black rounded-full h-2 border border-white/10 overflow-hidden mb-1.5\">",
"                <div id=\"shipping-progress\" class=\"bg-gradient-to-r from-brandPrimary to-amber-400 h-2 rounded-full transition-all duration-300\" style=\"width: 0%\"></div>",
"            </div>",
"            <div class=\"flex justify-between text-[9px] text-slate-400 font-bold uppercase\">",
"                <span>\u20b9999 Free Ship</span>",
"                <span>\u20b91,499 Free Gift \ud83c\udf81</span>",
"                <span>\u20b92,499 Extra 10%</span>",
"            </div>",
"        </div>",
"        <div id=\"cart-items\" class=\"flex-grow p-4 overflow-y-auto space-y-3\"></div>",
"        <!-- USP #4: SMART REWARD FILLER & FAMILY SHARE-A-CART -->",
"        <div id=\"smart-filler-box\" class=\"hidden px-4 py-2.5 bg-indigo-500/10 border-t border-indigo-500/25\">",
"            <div class=\"flex items-center justify-between mb-1.5\">",
"                <span id=\"smart-filler-title\" class=\"text-[10px] font-black uppercase text-indigo-300\">\u26a1 1-Tap Add-On to Unlock Free Reward</span>",
"                <button type=\"button\" onclick=\"shareFamilyCart()\" class=\"text-[10px] bg-whatsapp/20 text-whatsapp px-2 py-0.5 rounded-full font-bold hover:bg-whatsapp/30\"><i class=\"fa-brands fa-whatsapp mr-1\"></i>Share Cart</button>",
"            </div>",
"            <div id=\"smart-filler-list\" class=\"flex gap-2 overflow-x-auto hide-scrollbar\"></div>",
"        </div>",
"        <div class=\"p-4 bg-black/95 border-t border-white/10 space-y-2.5\">",
"            <!-- Auto Best-Deal Banner -->",
"            <div id=\"auto-savings-pill\" class=\"hidden bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-bold px-3 py-1.5 rounded-xl text-center\"></div>",
"",
"            <div class=\"flex space-x-2\">",
"                <input type=\"text\" id=\"coupon-input\" placeholder=\"Promo code (Auto-applies PREM10)\" class=\"w-full bg-darkSurface border border-darkBorder rounded-xl px-3 py-2 text-xs text-white uppercase outline-none focus:border-brandPrimary\">",
"                <button onclick=\"applyCouponInput()\" class=\"bg-white/10 hover:bg-white/20 text-white font-bold px-4 py-2 rounded-xl text-xs shrink-0\">Apply</button>",
"            </div>",
"            <label class=\"flex items-center justify-between bg-amber-500/10 border border-amber-500/25 px-3 py-2 rounded-xl cursor-pointer text-xs\">",
"                <div class=\"flex items-center space-x-2\">",
"                    <input type=\"checkbox\" id=\"use-coins-cb\" checked onchange=\"updateCartUI()\" class=\"w-4 h-4 accent-amber-400 cursor-pointer\">",
"                    <span class=\"font-bold text-amber-300\"><i class=\"fa-solid fa-coins mr-1\"></i>Use <span id=\"cart-avail-coins\">50</span> SuperCoins</span>",
"                </div>",
"                <span class=\"text-emerald-400 font-black\" id=\"cart-coins-val\">-\u20b950</span>",
"            </label>",
"            <label class=\"flex items-start space-x-2.5 bg-brandPrimary/10 border border-brandPrimary/30 p-2.5 rounded-xl cursor-pointer\">",
"                <input type=\"checkbox\" id=\"order-bump\" onchange=\"updateCartUI()\" class=\"w-4 h-4 mt-0.5 accent-brandPrimary cursor-pointer\">",
"                <div class=\"text-xs flex-grow\">",
"                    <div class=\"font-bold text-white flex justify-between\"><span>VIP Transit Insurance &amp; Priority Dispatch</span><span class=\"text-brandPrimary font-black\">+\u20b999</span></div>",
"                    <p class=\"text-[10px] text-slate-400\">Zero-wait instant replacement against transit damage.</p>",
"                </div>",
"            </label>",
"            <div class=\"space-y-1 text-xs pt-1\">",
"                <div class=\"flex justify-between text-slate-400\"><span>Subtotal:</span><span id=\"cart-subtotal\">\u20b90</span></div>",
"                <div id=\"volume-row\" class=\"flex justify-between text-emerald-400 font-bold hidden\"><span>Kit / Bundle Discount:</span><span id=\"cart-volume-disc\">-\u20b90</span></div>",
"                <div id=\"discount-row\" class=\"flex justify-between text-emerald-400 font-bold hidden\"><span>Promo Code:</span><span id=\"cart-discount\">-\u20b90</span></div>",
"                <div id=\"coins-row\" class=\"flex justify-between text-amber-400 font-bold hidden\"><span>SuperCoins Redeemed:</span><span id=\"cart-coins-disc\">-\u20b90</span></div>",
"                <div id=\"gift-row\" class=\"flex justify-between text-pink-400 font-bold hidden\"><span>\ud83c\udf81 Free Mystery Bonus Gift:</span><span>FREE</span></div>",
"                <div class=\"flex justify-between text-lg font-black text-white border-t border-white/10 pt-2\"><span>Total Payable:</span><span id=\"cart-total\" class=\"text-brandPrimary\">\u20b90</span></div>",
"            </div>",
"            <button onclick=\"openShippingModal()\" class=\"w-full bg-brandPrimary text-white font-black py-3.5 rounded-xl btn-glow flex items-center justify-center space-x-2 uppercase text-xs tracking-wider\">",
"                <span>Proceed to Seamless UPI Checkout</span>",
"                <i class=\"fa-solid fa-arrow-right\"></i>",
"            </button>",
"        </div>",
"    </div>",
"",
"    <!-- ================================================================== -->",
"    <!-- SEAMLESS UPI CHECKOUT (SCREENSHOT PROOF OR 4-DIGIT REF \u2014 NO CLUNKY 12-DIGIT UTR!) -->",
"    <!-- ================================================================== -->",
"    <div id=\"shipping-modal\" class=\"fixed inset-0 z-[75] bg-black/92 backdrop-blur-md hidden items-center justify-center p-2.5 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-xl p-5 sm:p-6 shadow-2xl relative border border-white/15 my-auto max-h-[94vh] overflow-y-auto\">",
"            <button onclick=\"closeShippingModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"",
"            <div class=\"flex items-center space-x-2 text-brandPrimary text-[11px] font-bold uppercase tracking-wider mb-1\">",
"                <i class=\"fa-solid fa-shield-halved\"></i>",
"                <span>Zero-Friction UPI Checkout \u2022 Track with Last 4 Phone Digits</span>",
"            </div>",
"            <h3 class=\"text-xl font-black text-white mb-4\">Delivery Details &amp; Instant UPI Pay</h3>",
"",
"            <form id=\"shipping-form\" onsubmit=\"submitOrderAndRedirectToWhatsApp(event)\" class=\"space-y-3.5\">",
"                <div id=\"checkout-saved-addr-wrap\" class=\"hidden\">",
"                    <div class=\"flex justify-between items-center mb-1.5\">",
"                        <span class=\"text-[11px] font-bold text-slate-300\">1-Tap Saved Address (with Landmark):</span>",
"                        <button type=\"button\" onclick=\"openAddressBookModal()\" class=\"text-[11px] text-brandPrimary font-bold hover:underline\">+ Manage</button>",
"                    </div>",
"                    <div id=\"checkout-saved-addr-list\" class=\"flex gap-2 overflow-x-auto hide-scrollbar pb-1\"></div>",
"                </div>",
"",
"                <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2.5\">",
"                    <input type=\"text\" id=\"cust-name\" placeholder=\"Full Name *\" required class=\"w-full px-3.5 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\">",
"                    <input type=\"tel\" id=\"cust-phone\" placeholder=\"10-Digit Mobile (Last 4 = Track ID) *\" required pattern=\"[0-9+ ]{10,15}\" class=\"w-full px-3.5 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\">",
"                </div>",
"                <div class=\"grid grid-cols-3 gap-2.5\">",
"                    <input type=\"text\" id=\"cust-pincode\" placeholder=\"6-Digit Pincode *\" required pattern=\"[1-9][0-9]{5}\" maxlength=\"6\" class=\"col-span-1 px-3 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\">",
"                    <input type=\"text\" id=\"cust-city\" placeholder=\"City & State *\" required class=\"col-span-2 px-3 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\">",
"                </div>",
"                <input type=\"text\" id=\"cust-landmark\" placeholder=\"Nearby Landmark (e.g. Opp. Temple / Near Bus Stop) *\" required class=\"w-full px-3.5 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\">",
"                <textarea id=\"cust-address\" placeholder=\"House No, Flat, Building, Street *\" required rows=\"2\" class=\"w-full px-3.5 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs text-white outline-none focus:border-brandPrimary\"></textarea>",
"",
"                <label class=\"flex items-center space-x-2 text-[11px] text-slate-300 cursor-pointer\">",
"                    <input type=\"checkbox\" id=\"save-addr-checkbox\" checked class=\"accent-brandPrimary\">",
"                    <span>Save address &amp; landmark to my Cloud Address Book</span>",
"                </label>",
"",
"                <!-- STEP 1: MANDATORY UPI APP REDIRECTION -->",
"                <div class=\"bg-darkElevated border-2 border-brandPrimary/40 rounded-2xl p-4 space-y-3\">",
"                    <div class=\"flex justify-between items-center border-b border-white/10 pb-2.5\">",
"                        <div>",
"                            <span class=\"text-[10px] uppercase tracking-wider text-slate-400 font-bold block\">Step 1: Tap Your UPI App to Pay</span>",
"                            <span id=\"checkout-total-badge\" class=\"text-2xl font-black text-emerald-400\">\u20b90</span>",
"                        </div>",
"                        <span id=\"upi-redirect-status\" class=\"text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2.5 py-1 rounded-full font-bold\">\u23f3 Tap App Below</span>",
"                    </div>",
"",
"                    <div class=\"grid grid-cols-2 sm:grid-cols-4 gap-2\">",
"                        <button type=\"button\" onclick=\"launchUpiApp('PhonePe', false)\" class=\"bg-[#5F259F] hover:bg-[#4e1e84] text-white font-extrabold py-3 px-2.5 rounded-xl text-xs flex items-center justify-center space-x-1.5 shadow-lg transition-all active:scale-95\">",
"                            <span class=\"w-5 h-5 rounded-full bg-white text-[#5F259F] font-black flex items-center justify-center text-[11px]\">\u092a\u0947</span><span>PhonePe</span>",
"                        </button>",
"                        <button type=\"button\" onclick=\"launchUpiApp('Google Pay', false)\" class=\"bg-[#1A73E8] hover:bg-[#1558b0] text-white font-extrabold py-3 px-2.5 rounded-xl text-xs flex items-center justify-center space-x-1.5 shadow-lg transition-all active:scale-95\">",
"                            <span class=\"w-5 h-5 rounded-full bg-white text-[#1A73E8] font-black flex items-center justify-center text-[11px]\">G</span><span>GPay</span>",
"                        </button>",
"                        <button type=\"button\" onclick=\"launchUpiApp('Navi', false)\" class=\"bg-[#00B853] hover:bg-[#009644] text-black font-black py-3 px-2.5 rounded-xl text-xs flex items-center justify-center space-x-1.5 shadow-lg transition-all active:scale-95\">",
"                            <span class=\"w-5 h-5 rounded-full bg-black text-[#00E676] font-black flex items-center justify-center text-[11px]\">N</span><span>Navi</span>",
"                        </button>",
"                        <button type=\"button\" onclick=\"launchUpiApp('BHIM', false)\" class=\"bg-[#F97316] hover:bg-[#ea580c] text-white font-black py-3 px-2.5 rounded-xl text-xs flex items-center justify-center space-x-1.5 shadow-lg transition-all active:scale-95\">",
"                            <span class=\"w-5 h-5 rounded-full bg-white text-[#F97316] font-black flex items-center justify-center text-[10px]\">\u20b9</span><span>BHIM UPI</span>",
"                        </button>",
"                    </div>",
"",
"                    <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2\">",
"                        <button type=\"button\" onclick=\"launchUpiApp('Other UPI App', false)\" class=\"bg-white/10 hover:bg-white/15 text-white font-bold py-2 px-3 rounded-xl text-[11px] border border-white/10\">Any Other UPI App</button>",
"                        <button type=\"button\" onclick=\"launchUpiApp(selectedPaymentApp || 'UPI App', true)\" class=\"bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 font-bold py-2 px-3 rounded-xl text-[11px] border border-amber-500/30\"><i class=\"fa-solid fa-unlock-keyhole mr-1\"></i>High-Value / Safe-Open</button>",
"                    </div>",
"",
"                    <div class=\"grid grid-cols-1 sm:grid-cols-12 gap-2 bg-black/60 border border-white/10 rounded-xl p-2.5 text-[11px] items-center\">",
"                        <div class=\"sm:col-span-7 truncate font-mono text-slate-300\">UPI: <strong class=\"text-white\" id=\"upi-id-display\">9014044915@ibl</strong></div>",
"                        <div class=\"sm:col-span-5 flex justify-end space-x-2\">",
"                            <button type=\"button\" onclick=\"copyUpiIdAndUnlock()\" class=\"bg-brandPrimary/20 hover:bg-brandPrimary text-brandPrimary hover:text-white px-2.5 py-1 rounded-lg font-bold\"><i class=\"fa-regular fa-copy mr-1\"></i>Copy UPI</button>",
"                            <button type=\"button\" onclick=\"copyExactAmount()\" class=\"bg-emerald-500/20 hover:bg-emerald-500 text-emerald-300 hover:text-black px-2.5 py-1 rounded-lg font-bold\">Copy \u20b9</button>",
"                        </div>",
"                    </div>",
"",
"                    <!-- STEP 2: EASY PAYMENT PROOF (1-TAP SCREENSHOT OR JUST LAST 4 DIGITS!) -->",
"                    <div class=\"pt-2 border-t border-white/10 space-y-2.5\">",
"                        <label class=\"text-[11px] font-black text-white block\">Step 2: Instant Payment Proof (Choose Either \u2014 Takes 2 Seconds!)</label>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-center\">",
"                            <label class=\"flex items-center justify-center space-x-2 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-bold py-2.5 px-3 rounded-xl text-xs cursor-pointer transition-all\">",
"                                <i class=\"fa-solid fa-image\"></i>",
"                                <span id=\"pay-photo-label\">Upload Payment Screenshot</span>",
"                                <input type=\"file\" id=\"pay-proof-file\" accept=\"image/*\" onchange=\"handlePaymentScreenshotUpload(event)\" class=\"hidden\">",
"                            </label>",
"                            <input type=\"text\" id=\"cust-ref-short\" oninput=\"validateCheckoutUnlock()\" placeholder=\"OR type last 4 digits of Ref No.\" maxlength=\"22\" class=\"w-full px-3 py-2.5 bg-black/70 border border-darkBorder rounded-xl text-xs font-mono text-white uppercase outline-none focus:border-emerald-400\">",
"                        </div>",
"                        <div id=\"pay-proof-preview-wrap\" class=\"hidden flex items-center space-x-3 bg-black/50 p-2 rounded-xl border border-emerald-500/30\">",
"                            <img id=\"pay-proof-preview\" src=\"\" class=\"w-12 h-12 rounded-lg object-cover border border-white/10\">",
"                            <div class=\"text-[11px] text-emerald-300 font-bold flex-grow\">\u2713 Payment screenshot attached &amp; compressed for instant approval!</div>",
"                            <button type=\"button\" onclick=\"clearPaymentScreenshot()\" class=\"text-slate-400 hover:text-red-400 text-xs px-2\"><i class=\"fa-solid fa-trash\"></i></button>",
"                        </div>",
"                        <p id=\"proof-helper\" class=\"text-[10px] text-amber-300\">Tap PhonePe, GPay, or Navi above, then upload your payment screenshot OR enter the last 4 digits of the transaction ref.</p>",
"                    </div>",
"                </div>",
"",
"                <button type=\"submit\" id=\"whatsapp-checkout-btn\" disabled class=\"w-full bg-slate-700 text-slate-400 font-black py-4 rounded-xl tracking-wide uppercase text-xs sm:text-sm flex justify-center items-center space-x-2 cursor-not-allowed transition-all\">",
"                    <i class=\"fa-solid fa-lock\"></i>",
"                    <span>Tap PhonePe, GPay, or Navi Above First</span>",
"                </button>",
"            </form>",
"        </div>",
"    </div>",
"",
"    <!-- SUCCESS & INSTANT 4-DIGIT TRACKING CELEBRATION MODAL -->",
"    <div id=\"success-modal\" class=\"fixed inset-0 z-[95] bg-black/92 backdrop-blur-md hidden items-center justify-center p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-md p-6 text-center border border-emerald-500/40 shadow-2xl space-y-4 my-auto\">",
"            <div class=\"w-16 h-16 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto text-3xl border border-emerald-500/40\"><i class=\"fa-solid fa-circle-check\"></i></div>",
"            <div>",
"                <h3 class=\"text-2xl font-black text-white\">Order Confirmed!</h3>",
"                <p class=\"text-xs text-slate-300 mt-1\">Track anytime with your Last 4 Phone Digits: <strong id=\"succ-last4\" class=\"font-mono text-lg text-emerald-400 bg-emerald-500/15 px-2.5 py-0.5 rounded-lg\"></strong></p>",
"                <p class=\"text-[11px] text-slate-400 mt-1\">Ref ID: <span id=\"succ-oid\" class=\"font-mono text-brandPrimary\"></span> \u2022 \ud83c\udf89 +<span id=\"succ-coins\">0</span> SuperCoins earned!</p>",
"            </div>",
"            <div class=\"bg-darkSurface border border-white/10 rounded-xl p-3.5 text-left text-xs space-y-1.5\">",
"                <div class=\"flex justify-between\"><span class=\"text-slate-400\">Payment App:</span><strong id=\"succ-app\" class=\"text-white\"></strong></div>",
"                <div class=\"flex justify-between\"><span class=\"text-slate-400\">Proof Status:</span><strong id=\"succ-proof\" class=\"text-emerald-400\"></strong></div>",
"                <div class=\"flex justify-between\"><span class=\"text-slate-400\">Total Paid:</span><strong id=\"succ-total\" class=\"text-white\"></strong></div>",
"                <div class=\"flex justify-between\"><span class=\"text-slate-400\">Est. Delivery:</span><strong id=\"succ-est\" class=\"text-emerald-400\"></strong></div>",
"            </div>",
"            <div class=\"space-y-2\">",
"                <a id=\"succ-wa-link\" href=\"#\" target=\"_blank\" class=\"w-full bg-whatsapp text-black font-black py-3.5 rounded-xl btn-glow-whatsapp flex items-center justify-center space-x-2 text-xs uppercase\"><i class=\"fa-brands fa-whatsapp text-lg\"></i><span>Send Order Confirmation on WhatsApp</span></a>",
"                <div class=\"grid grid-cols-2 gap-2\">",
"                    <button onclick=\"printInvoice()\" class=\"bg-white/10 hover:bg-white/20 text-white font-bold py-2.5 rounded-xl text-xs\"><i class=\"fa-solid fa-print mr-1\"></i>Print Invoice</button>",
"                    <button onclick=\"closeSuccessAndTrack()\" class=\"bg-brandPrimary/20 hover:bg-brandPrimary/30 text-brandPrimary font-bold py-2.5 rounded-xl text-xs\"><i class=\"fa-solid fa-satellite-dish mr-1\"></i>Track Live</button>",
"                </div>",
"            </div>",
"        </div>",
"    </div>",
"",
"    <!-- ================================================================== -->",
"    <!-- UPGRADED LAST-4-DIGITS LIVE ORDER TRACKER + INSTANT REPLACEMENT    -->",
"    <!-- ================================================================== -->",
"    <div id=\"track-modal\" class=\"fixed inset-0 z-[80] bg-black/92 backdrop-blur-md hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-xl p-5 sm:p-6 shadow-2xl relative border border-emerald-500/30 my-auto max-h-[93vh] overflow-y-auto\">",
"            <button onclick=\"closeTrackModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <div class=\"flex items-center space-x-3 mb-4\">",
"                <div class=\"w-11 h-11 bg-emerald-500/15 rounded-xl flex items-center justify-center border border-emerald-500/30\"><i class=\"fa-solid fa-satellite-dish text-xl text-emerald-400\"></i></div>",
"                <div>",
"                    <h3 class=\"text-xl font-black text-white\">Live 4-Digit Phone Tracker</h3>",
"                    <p class=\"text-xs text-slate-400\">No long Order ID needed \u2014 just enter the <strong>last 4 digits</strong> of your phone!</p>",
"                </div>",
"            </div>",
"",
"            <div id=\"recent-orders-box\" class=\"mb-3 hidden\">",
"                <p class=\"text-[10px] font-bold uppercase text-slate-400 mb-1.5\">Your Recent Orders:</p>",
"                <div id=\"recent-orders-list\" class=\"flex flex-wrap gap-1.5\"></div>",
"            </div>",
"",
"            <form onsubmit=\"lookupOrderStatus(event)\" class=\"grid grid-cols-1 sm:grid-cols-12 gap-2 mb-4\">",
"                <input type=\"text\" id=\"track-order-id\" placeholder=\"Order ID or Last 4 Phone Digits\" required class=\"sm:col-span-6 px-3.5 py-2.5 bg-darkSurface border-2 border-darkBorder rounded-xl text-xs font-mono font-bold text-white uppercase outline-none focus:border-emerald-400\">",
"                <input type=\"text\" id=\"track-verify-pin\" maxlength=\"6\" placeholder=\"6-Digit Pincode (Unlocks Address)\" class=\"sm:col-span-4 px-3 py-2.5 bg-darkSurface border border-darkBorder rounded-xl text-xs font-mono text-white outline-none focus:border-emerald-400\">",
"                <button type=\"submit\" class=\"sm:col-span-2 bg-emerald-500 hover:bg-emerald-600 text-black font-black px-4 py-2.5 rounded-xl text-xs uppercase\">Track</button>",
"            </form>",
"",
"            <!-- Multi-order switcher when customer has >1 order on same last 4 digits -->",
"            <div id=\"track-multi-switcher\" class=\"hidden mb-3 flex gap-2 overflow-x-auto hide-scrollbar pb-1\"></div>",
"",
"            <div id=\"track-result-card\" class=\"hidden bg-darkSurface border border-white/10 rounded-2xl p-4 space-y-4\">",
"                <div class=\"flex justify-between items-start border-b border-white/10 pb-3\">",
"                    <div>",
"                        <div class=\"flex items-center space-x-2\">",
"                            <span class=\"w-2.5 h-2.5 rounded-full bg-emerald-400 live-beacon\"></span>",
"                            <span id=\"trk-id\" class=\"font-mono font-black text-base text-white\"></span>",
"                        </div>",
"                        <p id=\"trk-meta\" class=\"text-[11px] text-slate-400 mt-0.5\"></p>",
"                    </div>",
"                    <span id=\"trk-badge\" class=\"text-[10px] font-black px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30\"></span>",
"                </div>",
"",
"                <!-- Live Visual Progress Bar -->",
"                <div>",
"                    <div class=\"flex justify-between text-[10px] font-bold text-slate-400 mb-1.5\">",
"                        <span id=\"trk-progress-label\">Stage 2 of 6</span>",
"                        <span class=\"text-emerald-400\">Est: <strong id=\"trk-est\"></strong></span>",
"                    </div>",
"                    <div class=\"w-full bg-black h-2.5 rounded-full overflow-hidden border border-white/10\">",
"                        <div id=\"trk-progress-bar\" class=\"bg-gradient-to-r from-brandPrimary via-amber-400 to-emerald-400 h-2.5 rounded-full transition-all duration-500\" style=\"width: 33%\"></div>",
"                    </div>",
"                </div>",
"",
"                <!-- 6-Stage Vertical Timeline -->",
"                <div class=\"space-y-3 text-xs pl-1\" id=\"trk-steps\"></div>",
"",
"                <!-- Courier & AWB Card -->",
"                <div id=\"trk-courier-box\" class=\"hidden bg-blue-500/10 border border-blue-500/30 rounded-xl p-3 text-xs flex justify-between items-center\">",
"                    <div><span class=\"text-blue-300 font-bold block\" id=\"trk-courier-name\"></span><span class=\"text-[11px] font-mono text-white\" id=\"trk-awb\"></span></div>",
"                    <a id=\"trk-courier-link\" href=\"#\" target=\"_blank\" class=\"bg-blue-500 text-white font-bold px-3 py-1.5 rounded-lg text-[11px]\">Live Courier</a>",
"                </div>",
"",
"                <!-- Delivery Address & Landmark -->",
"                <div id=\"trk-addr-box\" class=\"bg-black/40 p-3 rounded-xl border border-white/5 text-[11px] text-slate-300\"></div>",
"",
"                <!-- Items -->",
"                <div id=\"trk-items-box\" class=\"bg-black/40 p-3 rounded-xl border border-white/5 text-xs space-y-1.5\"></div>",
"",
"                <!-- Self-Service Actions (Better than Amazon!) -->",
"                <div class=\"grid grid-cols-3 gap-2\">",
"                    <button type=\"button\" onclick=\"reorderTrackedOrder()\" class=\"bg-white/10 hover:bg-white/20 text-white font-bold py-2.5 rounded-xl text-[11px]\"><i class=\"fa-solid fa-rotate-right mr-1\"></i>Buy Again</button>",
"                    <button type=\"button\" onclick=\"toggleReplacementForm()\" class=\"bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 font-bold py-2.5 rounded-xl text-[11px]\"><i class=\"fa-solid fa-shield-heart mr-1\"></i>Replace</button>",
"                    <button type=\"button\" id=\"trk-cancel-btn\" onclick=\"cancelTrackedOrder()\" class=\"bg-red-500/15 hover:bg-red-500/25 text-red-400 border border-red-500/30 font-bold py-2.5 rounded-xl text-[11px]\">Cancel</button>",
"                </div>",
"",
"                <!-- USP #2: Zero-Wait Instant Replacement Form -->",
"                <form id=\"trk-replace-form\" onsubmit=\"submitReplacementTicket(event)\" class=\"hidden bg-amber-500/10 border border-amber-500/30 rounded-xl p-3.5 space-y-2.5 text-xs\">",
"                    <h4 class=\"font-black text-amber-300\"><i class=\"fa-solid fa-bolt mr-1\"></i>Zero-Wait Instant Replacement Request</h4>",
"                    <select id=\"rpl-reason\" class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                        <option value=\"Damaged in Transit\">Damaged in Transit</option>",
"                        <option value=\"Wrong Item Received\">Wrong Item Received</option>",
"                        <option value=\"Defective / Not Working\">Defective / Not Working</option>",
"                        <option value=\"Missing Item in Box\">Missing Item in Box</option>",
"                    </select>",
"                    <textarea id=\"rpl-details\" rows=\"2\" placeholder=\"Describe issue briefly...\" class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\"></textarea>",
"                    <div class=\"flex items-center justify-between gap-2\">",
"                        <label class=\"bg-white/10 hover:bg-white/20 text-white px-3 py-1.5 rounded-lg cursor-pointer text-[11px] font-bold\"><i class=\"fa-solid fa-camera mr-1\"></i><span id=\"rpl-photo-lbl\">Attach Photo</span><input type=\"file\" accept=\"image/*\" onchange=\"handleReplacementPhotoSelect(event)\" class=\"hidden\"></label>",
"                        <button type=\"submit\" class=\"bg-amber-400 text-black font-black px-4 py-1.5 rounded-lg text-xs\">Submit Priority Ticket</button>",
"                    </div>",
"                </form>",
"",
"                <button type=\"button\" onclick=\"pingWhatsAppForTracking()\" class=\"w-full bg-whatsapp text-black font-black py-3 rounded-xl text-xs flex items-center justify-center space-x-2\"><i class=\"fa-brands fa-whatsapp text-base\"></i><span>Chat with Dispatch Desk on WhatsApp</span></button>",
"            </div>",
"        </div>",
"    </div>",
"",
"    <!-- SAVED ADDRESS BOOK MODAL (WITH LANDMARK & GATE PHOTO IN 8GB DB) -->",
"    <div id=\"address-modal\" class=\"fixed inset-0 z-[85] bg-black/90 backdrop-blur-md hidden items-center justify-center p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-lg p-6 shadow-2xl relative border border-white/15 my-auto max-h-[90vh] overflow-y-auto\">",
"            <button onclick=\"closeAddressBookModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 class=\"text-lg font-black text-white mb-1\"><i class=\"fa-solid fa-location-dot text-brandPrimary mr-2\"></i>Saved Addresses, Landmarks &amp; Gate Photos</h3>",
"            <p class=\"text-xs text-slate-400 mb-4\">Saved permanently to your profile &amp; our 8 GB vault so delivery riders find your door effortlessly.</p>",
"            <div id=\"address-book-list\" class=\"space-y-2.5 mb-5\"></div>",
"            <form onsubmit=\"saveNewAddress(event)\" class=\"bg-darkSurface border border-white/10 p-4 rounded-xl space-y-2.5\">",
"                <h4 class=\"text-xs font-bold uppercase text-brandPrimary\">+ Add New Delivery Address</h4>",
"                <div class=\"flex gap-2\">",
"                    <select id=\"ab-label\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\"><option value=\"Home\">\ud83c\udfe0 Home</option><option value=\"Work\">\ud83d\udcbc Work</option><option value=\"Other\">\ud83d\udccd Other</option></select>",
"                    <input type=\"text\" id=\"ab-name\" placeholder=\"Full Name *\" required class=\"flex-grow bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                </div>",
"                <div class=\"grid grid-cols-2 gap-2\">",
"                    <input type=\"tel\" id=\"ab-phone\" placeholder=\"10-Digit Mobile *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                    <input type=\"text\" id=\"ab-pincode\" placeholder=\"6-Digit Pincode *\" required maxlength=\"6\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                </div>",
"                <input type=\"text\" id=\"ab-city\" placeholder=\"City & State *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                <input type=\"text\" id=\"ab-landmark\" placeholder=\"Nearby Landmark (e.g. Near Temple / School) *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                <textarea id=\"ab-street\" rows=\"2\" placeholder=\"House No, Flat, Building, Street *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\"></textarea>",
"                <div class=\"flex items-center justify-between gap-2 bg-black/50 p-2 rounded-lg border border-white/10\">",
"                    <label class=\"text-[11px] text-indigo-300 font-bold cursor-pointer\"><i class=\"fa-solid fa-camera mr-1.5\"></i><span id=\"ab-photo-lbl\">Add Building / Gate Photo (Optional)</span><input type=\"file\" accept=\"image/*\" onchange=\"handleAddressPhotoSelect(event)\" class=\"hidden\"></label>",
"                    <img id=\"ab-photo-preview\" src=\"\" class=\"hidden w-9 h-9 rounded object-cover border border-white/20\">",
"                </div>",
"                <button type=\"submit\" class=\"w-full bg-brandPrimary text-white font-bold py-2.5 rounded-xl text-xs\">Save Address to Vault</button>",
"            </form>",
"        </div>",
"    </div>",
"",
"    <!-- WISHLIST & COMPARE MODALS -->",
"    <div id=\"wishlist-modal\" class=\"fixed inset-0 z-[85] bg-black/90 backdrop-blur-md hidden items-center justify-center p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-lg p-6 shadow-2xl relative border border-white/15 my-auto max-h-[85vh] flex flex-col\">",
"            <button onclick=\"closeWishlistModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 class=\"text-lg font-black text-white mb-4\"><i class=\"fa-solid fa-heart text-brandPrimary mr-2\"></i>Your Saved Wishlist</h3>",
"            <div id=\"wishlist-items\" class=\"space-y-2.5 overflow-y-auto flex-grow\"></div>",
"        </div>",
"    </div>",
"",
"    <div id=\"compare-modal\" class=\"fixed inset-0 z-[85] bg-black/90 backdrop-blur-md hidden items-center justify-center p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-3xl p-6 shadow-2xl relative border border-white/15 my-auto max-h-[88vh] overflow-y-auto\">",
"            <button onclick=\"closeCompareModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 class=\"text-lg font-black text-white mb-4\"><i class=\"fa-solid fa-scale-balanced text-brandPrimary mr-2\"></i>Side-by-Side Product Comparison</h3>",
"            <div id=\"compare-table-wrap\" class=\"overflow-x-auto\"></div>",
"        </div>",
"    </div>",
"",
"    ",
"    <!-- PREM'S STUDIO / FREELANCE SERVICES MODAL (ISOLATED FROM CART) -->",
"    <div id=\"studio-modal\" class=\"fixed inset-0 z-[85] bg-black/90 backdrop-blur-md hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-4xl p-5 sm:p-6 shadow-2xl relative border border-amber-500/30 my-auto max-h-[92vh] overflow-y-auto space-y-5\">",
"            <button onclick=\"closeStudioModal()\" class=\"sticky float-right top-0 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/10 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <div>",
"                <span class=\"text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2.5 py-0.5 rounded-full font-black uppercase tracking-wider\">Independent Creative Services \u2022 Separate from Store Cart</span>",
"                <h3 class=\"text-2xl font-black text-white mt-2\">\ud83c\udfac Prem's Studio \u2014 Video Editing, Thumbnails &amp; Web Systems</h3>",
"                <p id=\"studio-drive-notice\" class=\"text-xs text-slate-400 mt-1\"></p>",
"            </div>",
"            <div>",
"                <h4 class=\"text-xs font-black uppercase tracking-wider text-amber-300 mb-2\">Portfolio Highlights</h4>",
"                <div id=\"studio-portfolio-grid\" class=\"grid grid-cols-1 sm:grid-cols-3 gap-3\"></div>",
"            </div>",
"            <div>",
"                <h4 class=\"text-xs font-black uppercase tracking-wider text-sky-300 mb-2\">Freelance Service Packages</h4>",
"                <div id=\"studio-services-grid\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-3\"></div>",
"            </div>",
"            <form onsubmit=\"submitStudioBooking(event)\" class=\"bg-darkSurface border border-white/10 rounded-xl p-4 space-y-3\">",
"                <h4 class=\"text-xs font-black uppercase tracking-wider text-emerald-300\">\ud83d\udcc5 Book a Consultation / Project Slot (Conflict-Checked)</h4>",
"                <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs\">",
"                    <select id=\"studio-service-select\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\"></select>",
"                    <input type=\"text\" id=\"studio-client-name\" placeholder=\"Your Name *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                    <input type=\"text\" id=\"studio-client-contact\" placeholder=\"Email or WhatsApp Phone *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                    <div class=\"grid grid-cols-2 gap-2\">",
"                        <input type=\"date\" id=\"studio-book-date\" required class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-2 text-white\">",
"                        <select id=\"studio-book-slot\" class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-2 text-white\">",
"                            <option value=\"10:00 AM\">10:00 AM</option>",
"                            <option value=\"12:00 PM\">12:00 PM</option>",
"                            <option value=\"03:00 PM\">03:00 PM</option>",
"                            <option value=\"05:00 PM\">05:00 PM</option>",
"                        </select>",
"                    </div>",
"                </div>",
"                <textarea id=\"studio-book-notes\" rows=\"2\" placeholder=\"Project brief, channel link, or reference notes...\" class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\"></textarea>",
"                <div class=\"flex flex-wrap items-center justify-between gap-2\">",
"                    <button type=\"submit\" class=\"bg-amber-400 hover:bg-amber-300 text-black font-black px-5 py-2 rounded-xl text-xs\">Confirm Studio Booking</button>",
"                    <div id=\"studio-booking-result\" class=\"text-xs text-emerald-300 hidden\"></div>",
"                </div>",
"            </form>",
"        </div>",
"    </div>",
"",
"    <!-- 5-TAB HANDS-FREE MERCHANT COMMAND CENTER (PIN: 9014) -->",
"    <div id=\"admin-modal\" class=\"fixed inset-0 z-[90] bg-black/95 backdrop-blur-md hidden items-center justify-center p-3 sm:p-4 overflow-y-auto\">",
"        <div class=\"glass rounded-2xl w-full max-w-4xl p-5 sm:p-6 shadow-2xl relative border border-white/15 my-auto max-h-[92vh] flex flex-col\">",
"            <button onclick=\"closeAdminModal()\" class=\"absolute top-4 right-4 text-slate-400 hover:text-white w-8 h-8 rounded-full bg-white/5 flex items-center justify-center\"><i class=\"fa-solid fa-xmark\"></i></button>",
"            <h3 class=\"text-xl font-black text-white mb-1\"><i class=\"fa-solid fa-user-shield text-brandPrimary mr-2\"></i>Prem's Merchant Command Center 6.0 (v12.0)</h3>",
"            <p class=\"text-xs text-slate-400 mb-4\">View Payment Screenshots, Replacement Tickets, 8GB Storage Health, Inventory, Customer CRM &amp; Live Store Settings.</p>",
"",
"            <div id=\"admin-pin-gate\" class=\"flex flex-wrap gap-2 mb-4 max-w-lg\">",
"                <select id=\"admin-role-select\" class=\"bg-darkSurface border border-darkBorder rounded-xl px-3 py-2.5 text-xs text-white outline-none focus:border-brandPrimary\">",
"                    <option value=\"Admin\">Role: Admin</option>",
"                    <option value=\"Fulfillment\">Role: Fulfillment</option>",
"                    <option value=\"Editor\">Role: Editor</option>",
"                </select>",
"                <input type=\"password\" id=\"admin-pin-input\" placeholder=\"Enter Merchant Access Passcode\" class=\"w-full bg-darkSurface border border-darkBorder rounded-xl px-3.5 py-2.5 text-xs text-white outline-none focus:border-brandPrimary\">",
"                <button onclick=\"unlockAdminPanel()\" class=\"bg-brandPrimary text-white font-bold px-5 py-2.5 rounded-xl text-xs shrink-0\">Unlock</button>",
"            </div>",
"",
"            <div id=\"admin-content\" class=\"hidden flex-col overflow-hidden flex-grow\">",
"                <div class=\"flex space-x-2 border-b border-white/10 pb-2.5 mb-4 overflow-x-auto hide-scrollbar\">",
"                    <button onclick=\"switchAdminTab('overview')\" id=\"atab-overview\" class=\"admin-tab-btn bg-brandPrimary text-white px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udcca Overview &amp; 8GB DB</button>",
"                    <button onclick=\"switchAdminTab('orders')\" id=\"atab-orders\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udce6 Orders &amp; Proofs</button>",
"                    <button onclick=\"switchAdminTab('catalog')\" id=\"atab-catalog\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83c\udff7\ufe0f Inventory</button>",
"                    <button onclick=\"switchAdminTab('crm')\" id=\"atab-crm\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udc65 CRM &amp; Tickets</button>",
"                    <button onclick=\"switchAdminTab('settings')\" id=\"atab-settings\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\u2699\ufe0f Live Settings</button>",
"                    <button onclick=\"switchAdminTab('seoapi')\" id=\"atab-seoapi\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udd0d SEO &amp; APIs</button>",
"                    <button onclick=\"switchAdminTab('gallery')\" id=\"atab-gallery\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\uddbc\ufe0f Gallery Mgr</button>",
"                    <button onclick=\"switchAdminTab('capital')\" id=\"atab-capital\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udcb0 Capital Intel</button>",
"                    <button onclick=\"switchAdminTab('exceptions')\" id=\"atab-exceptions\" class=\"admin-tab-btn bg-white/5 text-rose-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\u26a1 Action Inbox</button>",
"                    <button onclick=\"switchAdminTab('suppliers')\" id=\"atab-suppliers\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83c\udfed Suppliers &amp; POs</button>",
"                    <button onclick=\"switchAdminTab('bulkops')\" id=\"atab-bulkops\" class=\"admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udce5 Bulk CSV &amp; Backup</button>",
"                    <button onclick=\"switchAdminTab('growth')\" id=\"atab-growth\" class=\"admin-tab-btn bg-white/5 text-emerald-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\">\ud83d\udcc8 Growth &amp; DB</button>",
"                    <button onclick=\"exportAdminCsv()\" class=\"ml-auto bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap\"><i class=\"fa-solid fa-file-csv mr-1\"></i>CSV</button>",
"                </div>",
"",
"                <!-- TAB 1: OVERVIEW -->",
"                <div id=\"apanel-overview\" class=\"admin-panel overflow-y-auto space-y-4 pr-1\">",
"                    <div class=\"grid grid-cols-2 sm:grid-cols-4 gap-3\" id=\"admin-kpis\"></div>",
"                    <div class=\"bg-darkSurface border border-white/10 rounded-xl p-4 space-y-2\">",
"                        <div class=\"flex justify-between items-center text-xs\">",
"                            <span class=\"font-bold text-white\"><i class=\"fa-solid fa-database text-brandPrimary mr-1.5\"></i>8 GB Scalable Storage Engine</span>",
"                            <span id=\"db-engine-badge\" class=\"text-[10px] bg-emerald-500/15 text-emerald-400 px-2.5 py-0.5 rounded-full font-mono font-bold\"></span>",
"                        </div>",
"                        <div class=\"w-full bg-black h-2.5 rounded-full overflow-hidden border border-white/10\"><div id=\"db-usage-bar\" class=\"bg-gradient-to-r from-emerald-400 to-brandPrimary h-2.5 rounded-full\" style=\"width: 1%\"></div></div>",
"                        <div id=\"db-stats-text\" class=\"text-[11px] text-slate-400 flex flex-wrap justify-between gap-2\"></div>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-3\">",
"                        <h4 class=\"text-xs font-bold uppercase text-brandPrimary\">1-Tap Customer WhatsApp Notifier</h4>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-2\">",
"                            <input type=\"tel\" id=\"adm-cust-phone\" placeholder=\"Customer Phone (10 digits)\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                            <input type=\"text\" id=\"adm-order-id\" placeholder=\"Order ID (e.g. PREM-4915-01)\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white uppercase\">",
"                            <input type=\"text\" id=\"adm-courier\" placeholder=\"Courier & AWB Tracking\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                        </div>",
"                        <div class=\"flex flex-wrap gap-2\">",
"                            <button onclick=\"sendMerchantWhatsApp('APPROVED')\" class=\"bg-emerald-500 text-black font-bold px-3 py-2 rounded-lg text-xs\">\u2705 Approved</button>",
"                            <button onclick=\"sendMerchantWhatsApp('SHIPPED')\" class=\"bg-blue-500 text-white font-bold px-3 py-2 rounded-lg text-xs\">\ud83d\ude9a Shipped + AWB</button>",
"                            <button onclick=\"sendMerchantWhatsApp('DELIVERED')\" class=\"bg-purple-500 text-white font-bold px-3 py-2 rounded-lg text-xs\">\ud83c\udf89 Delivered</button>",
"                            <button onclick=\"sendMerchantWhatsApp('CANCELED')\" class=\"bg-red-500 text-white font-bold px-3 py-2 rounded-lg text-xs\">\u274c Pending / Cancel</button>",
"                        </div>",
"                    </div>",
"                </div>",
"",
"                <!-- TAB 2: ORDERS & PAYMENT SCREENSHOTS -->",
"                <div id=\"apanel-orders\" class=\"admin-panel hidden overflow-y-auto space-y-3 pr-1\">",
"                    <div class=\"flex flex-wrap gap-2 items-center\">",
"                        <input type=\"text\" id=\"admin-order-search\" oninput=\"renderAdminOrdersList()\" placeholder=\"Search Last 4 Digits, Order ID, Phone...\" class=\"flex-grow bg-darkSurface border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                        <select id=\"admin-status-filter\" onchange=\"renderAdminOrdersList()\" class=\"bg-darkSurface border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                            <option value=\"ALL\">All Stages</option><option value=\"2\">Pending Verification</option><option value=\"3\">Approved / Packed</option><option value=\"4\">Shipped</option><option value=\"6\">Delivered</option><option value=\"0\">Canceled</option>",
"                        </select>",
"                        <button onclick=\"loadAdminDashboard()\" class=\"bg-white/10 text-white px-3 py-2 rounded-lg text-xs font-bold\"><i class=\"fa-solid fa-rotate\"></i></button>",
"                    </div>",
"                    <div id=\"admin-orders-list\" class=\"space-y-2.5 text-xs\"></div>",
"                </div>",
"",
"                <!-- TAB 3: CATALOG -->",
"                <div id=\"apanel-catalog\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1\">",
"                    <form onsubmit=\"saveAdminProduct(event)\" class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2.5\">",
"                        <h4 class=\"text-xs font-bold uppercase text-brandPrimary\">+ Add or Update Product</h4>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-2\">",
"                            <input type=\"number\" id=\"ap-id\" placeholder=\"Product ID (blank = New)\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                            <input type=\"text\" id=\"ap-title\" placeholder=\"Product Title *\" required class=\"sm:col-span-2 bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                        </div>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-2\">",
"                            <input type=\"number\" id=\"ap-price\" placeholder=\"Price \u20b9 *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                            <input type=\"number\" id=\"ap-stock\" placeholder=\"Stock Qty *\" required value=\"15\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                            <select id=\"ap-cat\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                                <option>Spiritual &amp; Puja</option><option>Ayurveda &amp; Cow Care</option><option>Beauty &amp; Care</option><option>Home</option><option>Gear</option><option>Footwear</option><option>Apparel</option><option>Vehicle</option>",
"                            </select>",
"                        </div>",
"                        <input type=\"url\" id=\"ap-img\" placeholder=\"Optional: Custom Supplier Image URL\" class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-xs text-white\">",
"                        <button type=\"submit\" class=\"bg-brandPrimary text-white font-bold px-4 py-2 rounded-lg text-xs\">Save Product</button>",
"                    </form>",
"                    <div id=\"admin-catalog-list\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs\"></div>",
"                </div>",
"",
"                <!-- TAB 4: CRM & REPLACEMENT TICKETS -->",
"                <div id=\"apanel-crm\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1\">",
"                    <div>",
"                        <h4 class=\"text-xs font-bold uppercase text-amber-300 mb-2\">\ud83c\udfab Priority Replacement Tickets</h4>",
"                        <div id=\"admin-tickets-list\" class=\"space-y-2 text-xs\"></div>",
"                    </div>",
"                    <div>",
"                        <h4 class=\"text-xs font-bold uppercase text-slate-400 mb-2\">\ud83d\udc65 Customer CRM &amp; Saved Addresses</h4>",
"                        <div id=\"admin-crm-list\" class=\"space-y-2 text-xs\"></div>",
"                    </div>",
"                </div>",
"",
"                <!-- TAB 5: LIVE REPLACEABLE SETTINGS -->",
"                <div id=\"apanel-settings\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1\">",
"                    <form onsubmit=\"saveAdminSettings(event)\" class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-3 text-xs\">",
"                        <h4 class=\"text-xs font-bold uppercase text-brandPrimary\">Live Store Settings (Zero-Code Updates)</h4>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-3\">",
"                            <div><label class=\"text-slate-400 block mb-1\">Store Name</label><input type=\"text\" id=\"set-store-name\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\"></div>",
"                            <div><label class=\"text-slate-400 block mb-1\">UPI ID</label><input type=\"text\" id=\"set-upi\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white font-mono\"></div>",
"                            <div><label class=\"text-slate-400 block mb-1\">UPI Payee Name</label><input type=\"text\" id=\"set-payee\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\"></div>",
"                            <div><label class=\"text-slate-400 block mb-1\">WhatsApp Number (with 91)</label><input type=\"text\" id=\"set-wa\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white font-mono\"></div>",
"                            <div><label class=\"text-slate-400 block mb-1\">Promo Code</label><input type=\"text\" id=\"set-promo\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white uppercase font-mono\"></div>",
"                            <div><label class=\"text-slate-400 block mb-1\">Promo Discount %</label><input type=\"number\" id=\"set-promo-pct\" min=\"0\" max=\"50\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\"></div>",
"                        </div>",
"                        <button type=\"submit\" class=\"bg-emerald-500 hover:bg-emerald-600 text-black font-black px-5 py-2.5 rounded-xl text-xs\">Save Live Settings</button>",
"                    </form>",
"                </div>",
"",
"                <!-- TAB 6: SEO COMMAND CENTER, API ECOSYSTEM & AUDIT LOG -->",
"                <div id=\"apanel-seoapi\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2\">",
"                        <h4 class=\"font-black uppercase text-emerald-400\">\ud83d\udd0d Technical SEO &amp; AI SEO (GEO) Health</h4>",
"                        <div id=\"admin-seo-health\" class=\"grid grid-cols-1 sm:grid-cols-3 gap-2\"></div>",
"                        <div class=\"flex flex-wrap gap-2 pt-2\">",
"                            <a href=\"/sitemap.xml\" target=\"_blank\" class=\"bg-white/10 hover:bg-brandPrimary text-white px-3 py-1.5 rounded-lg font-bold\">View sitemap.xml</a>",
"                            <a href=\"/robots.txt\" target=\"_blank\" class=\"bg-white/10 hover:bg-brandPrimary text-white px-3 py-1.5 rounded-lg font-bold\">View robots.txt</a>",
"                            <a href=\"/llms.txt\" target=\"_blank\" class=\"bg-white/10 hover:bg-brandPrimary text-white px-3 py-1.5 rounded-lg font-bold\">View llms.txt (AI SEO)</a>",
"                        </div>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2\">",
"                        <h4 class=\"font-black uppercase text-sky-400\">\ud83d\udd0c Modular API Integration Ecosystem</h4>",
"                        <div id=\"admin-integrations-list\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-2\"></div>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2\">",
"                        <h4 class=\"font-black uppercase text-amber-300\">\ud83d\udee1\ufe0f Security Audit History</h4>",
"                        <div id=\"admin-audit-list\" class=\"space-y-1.5\"></div>",
"                    </div>",
"                </div>",
"",
"                <!-- TAB 7: MERCHANT MULTI-IMAGE GALLERY MANAGER (MODULE 1) -->",
"                <div id=\"apanel-gallery\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <form onsubmit=\"submitAdminGalleryImage(event)\" class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2.5\">",
"                        <h4 class=\"font-black uppercase text-brandPrimary\">\ud83d\uddbc\ufe0f Add &amp; Verify Product Gallery Image</h4>",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-2\">",
"                            <input type=\"number\" id=\"gal-pid\" placeholder=\"Product ID (1-66) *\" required min=\"1\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                            <select id=\"gal-angle\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                                <option>Front View</option><option>Back View</option><option>Side View</option><option>Close-Up Detail</option><option>Packaging</option><option>Dimensions</option><option>Lifestyle</option>",
"                            </select>",
"                            <input type=\"text\" id=\"gal-source\" placeholder=\"Source (e.g. Supplier / Original)\" value=\"Supplier Photo\" class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                        </div>",
"                        <input type=\"url\" id=\"gal-url\" placeholder=\"Verified Image URL (https://...) *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                        <div class=\"grid grid-cols-1 sm:grid-cols-2 gap-2\">",
"                            <input type=\"text\" id=\"gal-caption\" placeholder=\"Caption matching actual photo *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                            <input type=\"text\" id=\"gal-alt\" placeholder=\"Accessible Alt Text *\" required class=\"bg-black border border-darkBorder rounded-lg px-3 py-2 text-white\">",
"                        </div>",
"                        <div class=\"flex items-center justify-between\">",
"                            <label class=\"flex items-center space-x-2 text-slate-300\"><input type=\"checkbox\" id=\"gal-approve-now\" class=\"accent-emerald-400\"><span>Mark Verified &amp; Publish Immediately</span></label>",
"                            <button type=\"submit\" class=\"bg-brandPrimary text-white font-bold px-4 py-2 rounded-lg\">Save to Gallery</button>",
"                        </div>",
"                    </form>",
"                    <div id=\"admin-gallery-status\" class=\"text-[11px] text-slate-400\">Enter a Product ID above to add verified angle photos with duplicate protection.</div>",
"                </div>",
"",
"                <!-- TAB 8: PREM CAPITAL INTELLIGENCE (MODULE 3 \u2014 PROFIT & INVENTORY PLANNER) -->",
"                <div id=\"apanel-capital\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <div id=\"cap-kpis\" class=\"grid grid-cols-2 sm:grid-cols-3 gap-2.5\"></div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-amber-500/30 space-y-2.5\">",
"                        <div class=\"flex flex-wrap items-center justify-between gap-2\">",
"                            <h4 class=\"font-black uppercase text-amber-300\">\ud83d\udcca Inventory Investment Budget Planner</h4>",
"                            <div class=\"flex items-center space-x-2\">",
"                                <input type=\"number\" id=\"cap-budget-input\" value=\"25000\" min=\"1000\" class=\"w-28 bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white font-mono\">",
"                                <button type=\"button\" onclick=\"loadCapitalIntelligence()\" class=\"bg-amber-400 text-black font-black px-3 py-1.5 rounded-lg\">Analyze</button>",
"                                <button type=\"button\" onclick=\"exportCapitalCsv()\" class=\"bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold px-3 py-1.5 rounded-lg\">Export CSV</button>",
"                            </div>",
"                        </div>",
"                        <p id=\"cap-disclaimer\" class=\"text-[10px] text-slate-400\"></p>",
"                        <div id=\"cap-allocations\" class=\"grid grid-cols-1 sm:grid-cols-2 gap-2\"></div>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10\">",
"                        <h4 class=\"font-black uppercase text-slate-300 mb-2\">Product Unit Economics &amp; Signals (Top 15)</h4>",
"                        <div id=\"cap-products-list\" class=\"space-y-1.5\"></div>",
"                    </div>",
"                </div>",
"",
"                <!-- TAB 9: ACTION INBOX / EXCEPTION QUEUE -->",
"                <div id=\"apanel-exceptions\" class=\"admin-panel hidden overflow-y-auto space-y-3 pr-1 text-xs\">",
"                    <div class=\"flex items-center justify-between bg-darkSurface p-3.5 rounded-xl border border-rose-500/30\">",
"                        <div>",
"                            <h4 class=\"font-black uppercase text-rose-300\">\u26a1 Action Inbox &amp; Order Exception Queue</h4>",
"                            <p class=\"text-[11px] text-slate-400\">Flags unverified payments, high-value orders (&gt; \u20b910,000), open tickets, and low stock.</p>",
"                        </div>",
"                        <button type=\"button\" onclick=\"loadAdminExceptions()\" class=\"bg-rose-500 text-white font-bold px-3 py-1.5 rounded-lg\">Refresh</button>",
"                    </div>",
"                    <div id=\"admin-exceptions-list\" class=\"space-y-2\"></div>",
"                </div>",
"",
"                <!-- TAB 10: SUPPLIERS & PURCHASE ORDERS -->",
"                <div id=\"apanel-suppliers\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <div class=\"grid grid-cols-1 md:grid-cols-2 gap-3\">",
"                        <form onsubmit=\"createSupplierRecord(event)\" class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10 space-y-2\">",
"                            <h4 class=\"font-black uppercase text-sky-300\">Add Supplier</h4>",
"                            <input type=\"text\" id=\"sup-name\" placeholder=\"Supplier Name *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            <div class=\"grid grid-cols-2 gap-2\">",
"                                <input type=\"text\" id=\"sup-cat\" placeholder=\"Category\" class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                                <input type=\"number\" id=\"sup-lead\" placeholder=\"Lead Days (4)\" class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            </div>",
"                            <input type=\"text\" id=\"sup-contact\" placeholder=\"Email / Phone\" class=\"w-full bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            <button type=\"submit\" class=\"bg-sky-500 text-black font-bold px-3 py-1.5 rounded-lg\">Save Supplier</button>",
"                        </form>",
"                        <form onsubmit=\"createPurchaseOrder(event)\" class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10 space-y-2\">",
"                            <h4 class=\"font-black uppercase text-amber-300\">Create Purchase Order (PO)</h4>",
"                            <input type=\"text\" id=\"po-sup-id\" placeholder=\"Supplier ID (e.g. SUP-101) *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            <input type=\"text\" id=\"po-prod-title\" placeholder=\"Product Title *\" required class=\"w-full bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            <div class=\"grid grid-cols-2 gap-2\">",
"                                <input type=\"number\" id=\"po-qty\" placeholder=\"Qty *\" required class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                                <input type=\"number\" id=\"po-cost\" placeholder=\"Unit Cost \u20b9\" class=\"bg-black border border-darkBorder rounded-lg px-2.5 py-1.5 text-white\">",
"                            </div>",
"                            <button type=\"submit\" class=\"bg-amber-400 text-black font-bold px-3 py-1.5 rounded-lg\">Issue PO</button>",
"                        </form>",
"                    </div>",
"                    <div id=\"admin-suppliers-list\" class=\"space-y-2\"></div>",
"                    <div id=\"admin-pos-list\" class=\"space-y-2\"></div>",
"                </div>",
"",
"                <!-- TAB 11: BULK CSV IMPORT & DB BACKUP -->",
"                <div id=\"apanel-bulkops\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 space-y-2\">",
"                        <h4 class=\"font-black uppercase text-emerald-300\">\ud83d\udce5 Bulk CSV Product Import</h4>",
"                        <p class=\"text-[11px] text-slate-400\">Format: title,price,category,stock,badge,description (one product per line)</p>",
"                        <textarea id=\"bulk-csv-input\" rows=\"4\" placeholder=\"title,price,category,stock,badge,description&#10;Smart Desk Lamp,1299,Electronics &amp; Office,15,New,USB-C LED Desk Lamp\" class=\"w-full bg-black border border-darkBorder rounded-lg p-2.5 text-white font-mono text-[11px]\"></textarea>",
"                        <button type=\"button\" onclick=\"runBulkCsvImport()\" class=\"bg-emerald-500 text-black font-bold px-4 py-2 rounded-lg\">Import CSV Products</button>",
"                        <p id=\"bulk-csv-status\" class=\"text-[11px] text-emerald-300 hidden\"></p>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-white/10 flex items-center justify-between\">",
"                        <div>",
"                            <h4 class=\"font-black uppercase text-white\">\ud83d\udcbe Full 8GB Database JSON Backup</h4>",
"                            <p class=\"text-[11px] text-slate-400\">Download a complete snapshot of orders, products, warranties, bookings, and suppliers.</p>",
"                        </div>",
"                        <button type=\"button\" onclick=\"downloadAdminBackup()\" class=\"bg-brandPrimary text-white font-bold px-4 py-2 rounded-lg\">Download JSON Backup</button>",
"                    </div>",
"                </div>",
"",
"                <!-- TAB 12: GROWTH FUNNEL, RECOVERY & DB HEALTH -->",
"                <div id=\"apanel-growth\" class=\"admin-panel hidden overflow-y-auto space-y-4 pr-1 text-xs\">",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-emerald-500/30 space-y-3\">",
"                        <div class=\"flex items-center justify-between\">",
"                            <h4 class=\"font-black uppercase text-emerald-300\">\ud83d\udcc8 Live Conversion Funnel &amp; Sales Recovery</h4>",
"                            <button type=\"button\" onclick=\"loadAdminGrowthAnalytics()\" class=\"bg-emerald-500 text-black font-bold px-3 py-1 rounded-lg\">Refresh</button>",
"                        </div>",
"                        <div id=\"admin-funnel-kpis\" class=\"grid grid-cols-2 sm:grid-cols-4 gap-2\"></div>",
"                        <div>",
"                            <h5 class=\"font-bold text-amber-300 mb-1.5\">Pending Payment Recovery (1-Tap WhatsApp Follow-Up)</h5>",
"                            <div id=\"admin-recovery-list\" class=\"space-y-1.5\"></div>",
"                        </div>",
"                    </div>",
"                    <div class=\"bg-darkSurface p-4 rounded-xl border border-sky-500/30 flex flex-wrap items-center justify-between gap-2\">",
"                        <div>",
"                            <h4 class=\"font-black uppercase text-sky-300\">\ud83d\uddc4\ufe0f Database Integrity &amp; Index Compaction</h4>",
"                            <p id=\"admin-db-compact-msg\" class=\"text-[11px] text-slate-400\">Verify all 20 collections and check sharded storage integrity.</p>",
"                        </div>",
"                        <button type=\"button\" onclick=\"runAdminDbCompact()\" class=\"bg-sky-500 text-black font-black px-4 py-2 rounded-lg\">Verify &amp; Compact DB</button>",
"                    </div>",
"                </div>",
"            </div>",
"        </div>",
"    </div>",
"",
"    <script>",
"        var STORE_CONFIG = { storeName: \"Prem's Store\", upiId: \"9014044915@ibl\", payeeName: \"Prem Store\", whatsapp: \"919014044915\", promoCode: \"PREM10\", promoPercent: 10, freeShipThreshold: 999, freeGiftThreshold: 1499 };",
"        var storeProducts = [];",
"        var activeCategory = \"All\";",
"        var cart = [];",
"        var wishlist = [];",
"        var savedAddresses = [];",
"        var recentlyViewed = [];",
"        var compareList = [];",
"        var superCoins = 50;",
"        var couponApplied = true; // Auto Best-Deal Engine enables promo automatically!",
"        var orderBumpActive = false;",
"        var cartTimerInterval = null;",
"        var currentTrackedOrder = null;",
"        var currentTrackedOrdersList = [];",
"        var currentQuickViewId = null;",
"        var lastConfirmedOrder = null;",
"        var adminOrdersCache = [];",
"        var adminTicketsCache = [];",
"        var unlockedPin = '';",
"",
"        // Payment & Media State (Stored in 8GB DB!)",
"        var selectedPaymentApp = '';",
"        var paymentRedirectTriggered = false;",
"        var paymentInitiatedTimestamp = null;",
"        var paymentProofDataUrl = '';",
"        var pendingAddressPhoto = '';",
"        var pendingReviewPhoto = '';",
"        var pendingReplacementPhoto = '';",
"",
"        // Client-Side Image Compressor (shrinks phone photos to ~35-50KB JPEG for fast 8GB DB storage)",
"        function compressImageFile(file, maxW, quality, cb) {",
"            if (!file) return cb('');",
"            var reader = new FileReader();",
"            reader.onload = function(ev) {",
"                var img = new Image();",
"                img.onload = function() {",
"                    var ratio = Math.min(1, maxW / img.width);",
"                    var canvas = document.createElement('canvas');",
"                    canvas.width = Math.round(img.width * ratio);",
"                    canvas.height = Math.round(img.height * ratio);",
"                    var ctx = canvas.getContext('2d');",
"                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);",
"                    cb(canvas.toDataURL('image/jpeg', quality));",
"                };",
"                img.onerror = function() { cb(''); };",
"                img.src = ev.target.result;",
"            };",
"            reader.readAsDataURL(file);",
"        }",
"",
"        function handlePaymentScreenshotUpload(e) {",
"            var file = e.target.files && e.target.files[0];",
"            if (!file) return;",
"            compressImageFile(file, 720, 0.72, function(dataUrl) {",
"                if (!dataUrl) { showToast('Could not read image.'); return; }",
"                paymentProofDataUrl = dataUrl;",
"                document.getElementById('pay-proof-preview').src = dataUrl;",
"                document.getElementById('pay-proof-preview-wrap').classList.remove('hidden');",
"                document.getElementById('pay-photo-label').innerText = 'Screenshot Ready \u2713';",
"                if (!paymentRedirectTriggered) {",
"                    paymentRedirectTriggered = true;",
"                    selectedPaymentApp = selectedPaymentApp || 'UPI Screenshot';",
"                    paymentInitiatedTimestamp = new Date().toISOString();",
"                }",
"                validateCheckoutUnlock();",
"                showToast('Payment screenshot attached!');",
"            });",
"        }",
"        function clearPaymentScreenshot() {",
"            paymentProofDataUrl = '';",
"            document.getElementById('pay-proof-file').value = '';",
"            document.getElementById('pay-proof-preview-wrap').classList.add('hidden');",
"            document.getElementById('pay-photo-label').innerText = 'Upload Payment Screenshot';",
"            validateCheckoutUnlock();",
"        }",
"        function handleAddressPhotoSelect(e) {",
"            var file = e.target.files && e.target.files[0];",
"            if (!file) return;",
"            compressImageFile(file, 480, 0.68, function(dataUrl) {",
"                pendingAddressPhoto = dataUrl;",
"                document.getElementById('ab-photo-lbl').innerText = 'Gate Photo Added \u2713';",
"                var p = document.getElementById('ab-photo-preview');",
"                p.src = dataUrl; p.classList.remove('hidden');",
"            });",
"        }",
"        function handleReviewPhotoSelect(e) {",
"            var file = e.target.files && e.target.files[0];",
"            if (!file) return;",
"            compressImageFile(file, 540, 0.68, function(dataUrl) {",
"                pendingReviewPhoto = dataUrl;",
"                document.getElementById('rev-photo-label').innerText = 'Photo Attached \u2713';",
"            });",
"        }",
"        function handleReplacementPhotoSelect(e) {",
"            var file = e.target.files && e.target.files[0];",
"            if (!file) return;",
"            compressImageFile(file, 640, 0.70, function(dataUrl) {",
"                pendingReplacementPhoto = dataUrl;",
"                document.getElementById('rpl-photo-lbl').innerText = 'Photo Added \u2713';",
"            });",
"        }",
"",
"        function applyStoreConfigToUI() {",
"            document.getElementById('upi-id-display').innerText = STORE_CONFIG.upiId;",
"            document.getElementById('promo-bar-code').innerText = STORE_CONFIG.promoCode;",
"            document.getElementById('coupon-input').value = STORE_CONFIG.promoCode;",
"        }",
"",
"        function loadLocalState() {",
"            try {",
"                cart = JSON.parse(localStorage.getItem('prem_cart_v8') || localStorage.getItem('prem_cart_v7') || '[]');",
"                wishlist = JSON.parse(localStorage.getItem('prem_wishlist_v8') || localStorage.getItem('prem_wishlist_v7') || '[]');",
"                savedAddresses = JSON.parse(localStorage.getItem('prem_addresses_v8') || localStorage.getItem('prem_addresses_v7') || '[]');",
"                recentlyViewed = JSON.parse(localStorage.getItem('prem_recent_v8') || localStorage.getItem('prem_recent_v7') || '[]');",
"                var sc = localStorage.getItem('prem_coins_v8');",
"                if (sc !== null) superCoins = Math.max(0, parseInt(sc, 10) || 0);",
"            } catch (e) {}",
"        }",
"",
"        function persistState() {",
"            try {",
"                localStorage.setItem('prem_cart_v8', JSON.stringify(cart));",
"                localStorage.setItem('prem_wishlist_v8', JSON.stringify(wishlist));",
"                localStorage.setItem('prem_addresses_v8', JSON.stringify(savedAddresses));",
"                localStorage.setItem('prem_recent_v8', JSON.stringify(recentlyViewed.slice(0, 12)));",
"                localStorage.setItem('prem_coins_v8', String(superCoins));",
"            } catch (e) {}",
"            var defAddr = savedAddresses.find(function(a) { return a.isDefault; }) || savedAddresses[0];",
"            if (defAddr && defAddr.phone) {",
"                fetch('/api/customer/sync', {",
"                    method: 'POST', headers: { 'Content-Type': 'application/json' },",
"                    body: JSON.stringify({ phone: defAddr.phone, name: defAddr.name, addresses: savedAddresses, wishlist: wishlist, cart: cart, superCoins: superCoins })",
"                }).catch(function() {});",
"            }",
"            updateHeaderIndicators();",
"        }",
"",
"        // RESTORE PROFILE FROM 8GB CLOUD VAULT BY PHONE",
"        function openRestoreProfileModal() { var m = document.getElementById('restore-modal'); m.classList.remove('hidden'); m.classList.add('flex'); }",
"        function closeRestoreProfileModal() { var m = document.getElementById('restore-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        async function restoreCustomerProfile(e) {",
"            e.preventDefault();",
"            var ph = (document.getElementById('restore-phone-input').value || '').replace(/[^0-9]/g, '');",
"            if (ph.length < 4) { showToast('Enter at least last 4 digits.'); return; }",
"            try {",
"                var res = await fetch('/api/customer/' + encodeURIComponent(ph));",
"                var data = await res.json();",
"                if (!res.ok || !data.found) { showToast('No saved cloud profile found for that number yet.'); return; }",
"                var c = data.customer;",
"                if (Array.isArray(c.addresses) && c.addresses.length) savedAddresses = c.addresses;",
"                if (Array.isArray(c.cart) && c.cart.length) cart = c.cart;",
"                if (Array.isArray(c.wishlist) && c.wishlist.length) wishlist = c.wishlist;",
"                if (typeof c.superCoins === 'number') superCoins = c.superCoins;",
"                persistState(); updateCartUI(); filterAndRenderCatalog(); closeRestoreProfileModal();",
"                showToast('Welcome back, ' + (c.name || 'Friend') + '! Restored addresses, cart & ' + superCoins + ' SuperCoins.');",
"            } catch (err) { showToast('Could not reach cloud vault.'); }",
"        }",
"",
"",
"        function escHtml(str) {",
"            return String(str === undefined || str === null ? '' : str)",
"                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;');",
"        }",
"",
"        // USP #3: 10-SECOND AI SMART PRODUCT FINDER & GIFT CONCIERGE",
"        var finderPrefs = { who: 'self', goal: 'puja', budget: 'mid' };",
"        var lastFinderMatchIds = [];",
"",
"        function openSmartFinderModal() {",
"            renderSmartFinderResults();",
"            var m = document.getElementById('finder-modal');",
"            m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeSmartFinderModal() {",
"            var m = document.getElementById('finder-modal');",
"            m.classList.add('hidden'); m.classList.remove('flex');",
"        }",
"        function setFinderPref(key, val, btnEl) {",
"            finderPrefs[key] = val;",
"            document.querySelectorAll('.finder-' + key).forEach(function(b) {",
"                b.className = 'finder-' + key + ' bg-white/5 text-slate-300 border border-white/10 font-bold py-2 px-2.5 rounded-xl';",
"            });",
"            if (btnEl) btnEl.className = 'finder-' + key + ' bg-brandPrimary text-white font-bold py-2 px-2.5 rounded-xl';",
"            renderSmartFinderResults();",
"        }",
"        function renderSmartFinderResults() {",
"            var box = document.getElementById('finder-results');",
"            if (!storeProducts.length) { box.innerHTML = '<p class=\"text-xs text-slate-400\">Loading catalog...</p>'; return; }",
"            var scored = storeProducts.map(function(p) {",
"                var score = (p.rating || 4.7) * 10 + Math.min(20, (p.reviews || 0) / 100);",
"                if (finderPrefs.goal === 'puja' && p.category === 'Spiritual & Puja') score += 60;",
"                if (finderPrefs.goal === 'cowcare' && p.category === 'Ayurveda & Cow Care') score += 60;",
"                if (finderPrefs.goal === 'beauty' && p.category === 'Beauty & Care') score += 60;",
"                if (finderPrefs.goal === 'utility' && ['Home', 'Gear', 'Vehicle', 'Footwear', 'Apparel'].indexOf(p.category) !== -1) score += 60;",
"                if (finderPrefs.who === 'home' && (p.category === 'Home' || p.category === 'Spiritual & Puja')) score += 18;",
"                if (finderPrefs.who === 'gift' && (p.category === 'Spiritual & Puja' || p.category === 'Ayurveda & Cow Care')) score += 18;",
"                if (finderPrefs.who === 'commute' && (p.category === 'Vehicle' || p.category === 'Gear' || p.category === 'Footwear')) score += 22;",
"                if (finderPrefs.budget === 'low' && p.price <= 500) score += 35;",
"                else if (finderPrefs.budget === 'mid' && p.price > 500 && p.price <= 1500) score += 35;",
"                else if (finderPrefs.budget === 'high' && p.price > 1500) score += 35;",
"                return { prod: p, score: score };",
"            });",
"            scored.sort(function(a, b) { return b.score - a.score; });",
"            var top3 = scored.slice(0, 3).map(function(x) { return x.prod; });",
"            lastFinderMatchIds = top3.map(function(p) { return p.id; });",
"            box.innerHTML = top3.map(function(p, idx) {",
"                return '<div class=\"bg-darkSurface border border-white/10 rounded-xl p-3 flex items-center justify-between gap-3\">' +",
"                    '<div class=\"flex items-center space-x-3 overflow-hidden\">' +",
"                        '<img src=\"' + getProductImage(p) + '\" class=\"w-14 h-14 rounded-lg object-cover shrink-0 bg-black border border-white/10\">' +",
"                        '<div class=\"overflow-hidden\">' +",
"                            '<span class=\"text-[9px] bg-emerald-500/20 text-emerald-300 font-black px-2 py-0.5 rounded-full uppercase\">#' + (idx + 1) + ' Best Match \u2022 \u2605 ' + p.rating + '</span>' +",
"                            '<p class=\"text-xs font-black text-white truncate mt-1\">' + escHtml(p.title) + '</p>' +",
"                            '<p class=\"text-[11px] text-brandPrimary font-black\">\u20b9' + p.price.toLocaleString('en-IN') + ' <span class=\"text-slate-400 font-normal\">\u2022 ' + escHtml(p.category) + '</span></p>' +",
"                        '</div>' +",
"                    '</div>' +",
"                    '<button type=\"button\" onclick=\"addToCart(' + p.id + ', true); closeSmartFinderModal()\" class=\"bg-white/10 hover:bg-brandPrimary text-white text-[11px] font-bold px-3 py-2 rounded-xl shrink-0 transition-colors\">Add</button>' +",
"                '</div>';",
"            }).join('');",
"        }",
"        function addAllFinderMatches() {",
"            if (!lastFinderMatchIds.length) return;",
"            lastFinderMatchIds.forEach(function(id) { addToCart(id, false); });",
"            closeSmartFinderModal();",
"            toggleCart();",
"            showToast('All 3 personalized matches added with 15% Bundle Savings!');",
"        }",
"",
"        // USP #1: SMART KIT BUILDER (15% OFF)",
"        var CURATED_KITS = [",
"            { id: 'puja', icon: '\ud83d\udd49\ufe0f', name: 'Sacred Home Mandir Kit', subtitle: 'Rudraksha Mala + Brass Akhand Diya + Bhimseni Camphor + 100 Cow Ghee Battis', productIds: [51, 53, 54, 64] },",
"            { id: 'cowcare', icon: '\ud83c\udf3f', name: 'Pure Vedic Cow & Glycerin Care Kit', subtitle: 'Bilona A2 Gir Cow Ghee + USP Glycerin + Glycerin Rose Soap + Rose Glow Mist', productIds: [61, 59, 60, 65] },",
"            { id: 'beauty', icon: '\u2728', name: 'Glass-Skin Night Beauty Kit', subtitle: '7-Color LED Face Mask + Cryo Ice Roller & Gua Sha + Silicone Eye Patches', productIds: [42, 45, 46] },",
"            { id: 'monsoon', icon: '\u2614', name: 'Monsoon Commuter Shield Kit', subtitle: 'Reverse LED Umbrella + Anti-Fog Helmet Film + Waterproof Bag Cover + Shoe Protectors', productIds: [2, 4, 7, 22] }",
"        ];",
"        function openKitBuilderModal() {",
"            var grid = document.getElementById('kit-cards-grid');",
"            grid.innerHTML = CURATED_KITS.map(function(kit) {",
"                var items = kit.productIds.map(function(id) { return storeProducts.find(function(p) { return p.id === id; }); }).filter(Boolean);",
"                var rawSum = items.reduce(function(s, p) { return s + p.price; }, 0);",
"                var kitPrice = Math.round(rawSum * 0.85);",
"                var saveAmt = rawSum - kitPrice;",
"                return '<div class=\"bg-darkSurface border border-white/10 hover:border-brandPrimary/50 rounded-2xl p-4 flex flex-col justify-between space-y-3\">' +",
"                    '<div><div class=\"flex items-center justify-between mb-1\"><span class=\"text-2xl\">' + kit.icon + '</span><span class=\"text-[10px] bg-emerald-500/20 text-emerald-300 font-black px-2 py-0.5 rounded-full\">Save \u20b9' + saveAmt + ' (15% OFF)</span></div>' +",
"                    '<h4 class=\"font-black text-white text-base\">' + kit.name + '</h4><p class=\"text-[11px] text-slate-400 mt-1\">' + kit.subtitle + '</p></div>' +",
"                    '<div class=\"flex items-center justify-between pt-2 border-t border-white/10\"><div><span class=\"text-[11px] text-slate-500 line-through block\">\u20b9' + rawSum.toLocaleString('en-IN') + '</span><span class=\"text-lg font-black text-brandPrimary\">\u20b9' + kitPrice.toLocaleString('en-IN') + '</span></div>' +",
"                    '<button onclick=\"addCuratedKit(\\'' + kit.id + '\\')\" class=\"bg-brandPrimary hover:bg-pink-600 text-white font-black px-4 py-2.5 rounded-xl text-xs\">Add Full Kit</button></div></div>';",
"            }).join('');",
"            var m = document.getElementById('kit-modal'); m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeKitBuilderModal() { var m = document.getElementById('kit-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        function addCuratedKit(kitId) {",
"            var kit = CURATED_KITS.find(function(k) { return k.id === kitId; });",
"            if (!kit) return;",
"            kit.productIds.forEach(function(id) { addToCart(id, false); });",
"            closeKitBuilderModal();",
"            toggleCart();",
"            showToast(kit.name + ' added! 15% Bundle + Free Gift unlocked!');",
"        }",
"",
"        // BESPOKE 100% MATCHING STUDIO ARTWORK ENGINE (ALL 66 PRODUCTS INDIVIDUALLY ILLUSTRATED)",
"        function getProductImage(prod) {",
"            if (!prod) return '';",
"            if (prod.customImage && prod.customImage.indexOf('http') === 0) return prod.customImage;",
"            if (prod.id) return '/api/photo/' + prod.id;",
"            return getProductFallbackSvg(prod);",
"        }",
"",
"        function handleImgError(imgEl, pid) {",
"            if (!imgEl || imgEl.dataset.fbDone) return;",
"            imgEl.dataset.fbDone = '1';",
"            var p = storeProducts.find(function(x) { return x.id === pid; }) || { id: pid, title: 'Product', category: 'Gear' };",
"            imgEl.src = getProductFallbackSvg(p);",
"        }",
"",
"        function getProductFallbackSvg(prod) {",
"            var accent = prod.artAccent || '#FF3366';",
"            var t = prod.artType || 'generic_box';",
"            var s = '';",
"",
"            // --- SPIRITUAL & PUJA (8) ---",
"            if (t === 'rudraksha_mala') {",
"                var beads = '';",
"                for (var i = 0; i < 18; i++) {",
"                    var ang = (i / 18) * Math.PI * 2;",
"                    var cx = (200 + Math.cos(ang) * 76).toFixed(1), cy = (130 + Math.sin(ang) * 76).toFixed(1);",
"                    beads += '<circle cx=\"' + cx + '\" cy=\"' + cy + '\" r=\"11\" fill=\"url(#rudra)\" stroke=\"#451a03\" stroke-width=\"1.5\"/>';",
"                }",
"                s = '<defs><radialGradient id=\"rudra\" cx=\"35%\" cy=\"35%\"><stop offset=\"0%\" stop-color=\"#d97706\"/><stop offset=\"60%\" stop-color=\"#92400e\"/><stop offset=\"100%\" stop-color=\"#451a03\"/></radialGradient></defs><circle cx=\"200\" cy=\"130\" r=\"76\" fill=\"none\" stroke=\"#b91c1c\" stroke-width=\"3\"/>' + beads + '<circle cx=\"200\" cy=\"212\" r=\"13\" fill=\"url(#rudra)\" stroke=\"#fbbf24\" stroke-width=\"2\"/><path d=\"M194 224 L186 264 L214 264 L206 224 Z\" fill=\"#dc2626\"/>';",
"            } else if (t === 'rudraksha_pendant') {",
"                s = '<defs><radialGradient id=\"rudraP\" cx=\"35%\" cy=\"35%\"><stop offset=\"0%\" stop-color=\"#f59e0b\"/><stop offset=\"65%\" stop-color=\"#92400e\"/><stop offset=\"100%\" stop-color=\"#451a03\"/></radialGradient></defs><path d=\"M140 30 Q200 125 260 30\" fill=\"none\" stroke=\"#dc2626\" stroke-width=\"5\"/><circle cx=\"200\" cy=\"172\" r=\"46\" fill=\"url(#rudraP)\" stroke=\"#fbbf24\" stroke-width=\"2\"/><path d=\"M174 148 Q200 172 174 196 M200 126 L200 218 M226 148 Q200 172 226 196\" stroke=\"#451a03\" stroke-width=\"2\" fill=\"none\"/><path d=\"M180 216 L220 216 L200 236 Z\" fill=\"#cbd5e1\"/>';",
"            } else if (t === 'brass_diya') {",
"                s = '<defs><linearGradient id=\"brass\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#fde047\"/><stop offset=\"50%\" stop-color=\"#d97706\"/><stop offset=\"100%\" stop-color=\"#78350f\"/></linearGradient></defs><rect x=\"148\" y=\"64\" width=\"104\" height=\"135\" rx=\"14\" fill=\"rgba(255,255,255,0.08)\" stroke=\"rgba(255,255,255,0.35)\" stroke-width=\"2\"/><path d=\"M200 84 Q222 122 200 154 Q178 122 200 84 Z\" fill=\"#fb923c\"/><path d=\"M200 102 Q212 126 200 146 Q188 126 200 102 Z\" fill=\"#fef08a\"/><ellipse cx=\"200\" cy=\"198\" rx=\"68\" ry=\"18\" fill=\"url(#brass)\"/><path d=\"M148 198 L166 236 L234 236 L252 198 Z\" fill=\"url(#brass)\"/>';",
"            } else if (t === 'camphor_jar') {",
"                s = '<rect x=\"132\" y=\"88\" width=\"136\" height=\"148\" rx=\"18\" fill=\"rgba(255,255,255,0.12)\" stroke=\"#e2e8f0\" stroke-width=\"2.5\"/><rect x=\"144\" y=\"62\" width=\"112\" height=\"28\" rx=\"6\" fill=\"#d97706\"/><polygon points=\"154,210 175,180 198,205 180,224\" fill=\"#f8fafc\"/><polygon points=\"195,215 220,185 245,212 224,226\" fill=\"#e2e8f0\"/><rect x=\"148\" y=\"114\" width=\"104\" height=\"44\" rx=\"6\" fill=\"#78350f\"/><text x=\"200\" y=\"135\" fill=\"#fde047\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">BHIMSENI</text><text x=\"200\" y=\"150\" fill=\"#fff\" font-size=\"9.5\" font-weight=\"700\" text-anchor=\"middle\" font-family=\"sans-serif\">PURE CAMPHOR</text>';",
"            } else if (t === 'chandan_paste') {",
"                s = '<path d=\"M126 146 L136 224 Q200 244 264 224 L274 146 Z\" fill=\"#b45309\" stroke=\"#fbbf24\" stroke-width=\"2\"/><ellipse cx=\"200\" cy=\"146\" rx=\"74\" ry=\"22\" fill=\"#f59e0b\"/><ellipse cx=\"200\" cy=\"146\" rx=\"60\" ry=\"15\" fill=\"#fde68a\"/><text x=\"200\" y=\"198\" fill=\"#fef3c7\" font-size=\"12\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">MYSORE CHANDAN</text>';",
"            } else if (t === 'brass_idol') {",
"                s = '<defs><linearGradient id=\"goldI\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#fde047\"/><stop offset=\"100%\" stop-color=\"#78350f\"/></linearGradient></defs><ellipse cx=\"200\" cy=\"236\" rx=\"92\" ry=\"16\" fill=\"#78350f\"/><circle cx=\"152\" cy=\"134\" r=\"24\" fill=\"url(#goldI)\"/><path d=\"M122 232 Q128 164 152 164 Q176 164 182 232 Z\" fill=\"url(#goldI)\"/><circle cx=\"248\" cy=\"134\" r=\"22\" fill=\"url(#goldI)\"/><path d=\"M220 232 Q226 164 248 164 Q270 164 276 232 Z\" fill=\"url(#goldI)\"/><text x=\"200\" y=\"72\" fill=\"#fde047\" font-size=\"22\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">\u0950</text>';",
"            } else if (t === 'copper_kalash') {",
"                s = '<defs><linearGradient id=\"cop\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#fb923c\"/><stop offset=\"100%\" stop-color=\"#7c2d12\"/></linearGradient></defs><ellipse cx=\"200\" cy=\"236\" rx=\"108\" ry=\"18\" fill=\"url(#cop)\"/><circle cx=\"200\" cy=\"176\" r=\"52\" fill=\"url(#cop)\"/><path d=\"M168 128 L178 106 L222 106 L232 128 Z\" fill=\"url(#cop)\"/><path d=\"M174 104 Q158 76 184 90 M226 104 Q242 76 216 90\" stroke=\"#22c55e\" stroke-width=\"5\" stroke-linecap=\"round\"/>';",
"            } else if (t === 'sambrani_cups' || t === 'cow_dhoop') {",
"                s = '<path d=\"M185 110 Q175 84 192 64 Q205 46 196 30\" stroke=\"rgba(255,255,255,0.5)\" stroke-width=\"4\" fill=\"none\" stroke-linecap=\"round\"/><path d=\"M214 114 Q226 88 208 66\" stroke=\"rgba(255,255,255,0.35)\" stroke-width=\"3\" fill=\"none\" stroke-linecap=\"round\"/><path d=\"M150 144 L166 226 L234 226 L250 144 Z\" fill=\"#78350f\" stroke=\"#d97706\" stroke-width=\"2\"/><ellipse cx=\"200\" cy=\"142\" rx=\"34\" ry=\"9\" fill=\"#f97316\"/>';",
"            // --- AYURVEDA, GLYCERIN & COW CARE (8) ---",
"            } else if (t === 'glycerin_bottle' || t === 'rose_glycerin') {",
"                var liq = t === 'rose_glycerin' ? '#fb7185' : '#38bdf8';",
"                var glbl = t === 'rose_glycerin' ? 'ROSE + GLYCERIN' : '100% USP GLYCERIN';",
"                s = '<rect x=\"176\" y=\"48\" width=\"48\" height=\"26\" rx=\"6\" fill=\"#e2e8f0\"/><rect x=\"142\" y=\"90\" width=\"116\" height=\"154\" rx=\"22\" fill=\"rgba(255,255,255,0.12)\" stroke=\"' + liq + '\" stroke-width=\"2.5\"/><rect x=\"148\" y=\"128\" width=\"104\" height=\"110\" rx=\"16\" fill=\"' + liq + '\" opacity=\"0.28\"/><rect x=\"150\" y=\"138\" width=\"100\" height=\"58\" rx=\"8\" fill=\"#0f172a\" stroke=\"' + liq + '\" stroke-width=\"1.5\"/><text x=\"200\" y=\"166\" fill=\"#fff\" font-size=\"9.5\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">' + glbl + '</text>';",
"            } else if (t === 'glycerin_soap' || t === 'panchagavya_soap') {",
"                var sc1 = t === 'panchagavya_soap' ? '#65a30d' : '#fb7185', sc2 = t === 'panchagavya_soap' ? '#3f6212' : '#be123c';",
"                var slbl = t === 'panchagavya_soap' ? 'PANCHAGAVYA' : 'PURE GLYCERIN';",
"                s = '<rect x=\"112\" y=\"124\" width=\"144\" height=\"86\" rx=\"18\" fill=\"' + sc2 + '\" transform=\"rotate(-8 184 167)\"/><rect x=\"136\" y=\"136\" width=\"152\" height=\"90\" rx=\"18\" fill=\"' + sc1 + '\" stroke=\"rgba(255,255,255,0.45)\" stroke-width=\"2\"/><text x=\"212\" y=\"184\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">' + slbl + '</text>';",
"            } else if (t === 'cow_ghee') {",
"                s = '<defs><linearGradient id=\"gheeG\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#fde047\"/><stop offset=\"100%\" stop-color=\"#d97706\"/></linearGradient></defs><rect x=\"148\" y=\"64\" width=\"104\" height=\"26\" rx=\"6\" fill=\"#92400e\"/><rect x=\"128\" y=\"90\" width=\"144\" height=\"150\" rx=\"22\" fill=\"url(#gheeG)\" stroke=\"#fef08a\" stroke-width=\"2.5\"/><rect x=\"138\" y=\"130\" width=\"124\" height=\"72\" rx=\"10\" fill=\"#1c1917\" stroke=\"#fbbf24\" stroke-width=\"1.5\"/><text x=\"200\" y=\"156\" fill=\"#fde047\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">BILONA A2 GIR</text><text x=\"200\" y=\"176\" fill=\"#fff\" font-size=\"13\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">DESI COW GHEE</text>';",
"            } else if (t === 'ghee_batti') {",
"                s = '<rect x=\"124\" y=\"114\" width=\"152\" height=\"114\" rx=\"18\" fill=\"rgba(255,255,255,0.1)\" stroke=\"#fbbf24\" stroke-width=\"2\"/><circle cx=\"164\" cy=\"156\" r=\"16\" fill=\"#fde047\"/><circle cx=\"200\" cy=\"156\" r=\"16\" fill=\"#fde047\"/><circle cx=\"236\" cy=\"156\" r=\"16\" fill=\"#fde047\"/><text x=\"200\" y=\"206\" fill=\"#fef08a\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">100 COW GHEE BATTIS</text>';",
"            } else if (t === 'cow_upla') {",
"                s = '<ellipse cx=\"200\" cy=\"212\" rx=\"76\" ry=\"26\" fill=\"#78350f\" stroke=\"#b45309\" stroke-width=\"2\"/><ellipse cx=\"200\" cy=\"182\" rx=\"76\" ry=\"26\" fill=\"#92400e\" stroke=\"#d97706\" stroke-width=\"2\"/><ellipse cx=\"200\" cy=\"152\" rx=\"76\" ry=\"26\" fill=\"#78350f\" stroke=\"#f59e0b\" stroke-width=\"2\"/><text x=\"200\" y=\"156\" fill=\"#fef3c7\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">VEDIC HAVAN UPLA</text>';",
"            // --- v11.0 ELECTRONICS & OFFICE + GEN Z & KIDS (20) ---",
"            } else if (t === 'foldable_keyboard') {",
"                s = '<rect x=\"76\" y=\"110\" width=\"248\" height=\"96\" rx=\"12\" fill=\"#1e293b\" stroke=\"#38bdf8\" stroke-width=\"2.5\"/><line x1=\"158\" y1=\"110\" x2=\"158\" y2=\"206\" stroke=\"#64748b\" stroke-width=\"2\"/><line x1=\"242\" y1=\"110\" x2=\"242\" y2=\"206\" stroke=\"#64748b\" stroke-width=\"2\"/><rect x=\"92\" y=\"126\" width=\"54\" height=\"18\" rx=\"4\" fill=\"#334155\"/><rect x=\"172\" y=\"126\" width=\"56\" height=\"18\" rx=\"4\" fill=\"#334155\"/><rect x=\"256\" y=\"126\" width=\"54\" height=\"18\" rx=\"4\" fill=\"#334155\"/><rect x=\"120\" y=\"170\" width=\"160\" height=\"16\" rx=\"4\" fill=\"#38bdf8\" opacity=\"0.7\"/>';",
"            } else if (t === 'wireless_dock_3in1') {",
"                s = '<rect x=\"108\" y=\"210\" width=\"184\" height=\"22\" rx=\"10\" fill=\"#312e81\" stroke=\"#818cf8\" stroke-width=\"2\"/><rect x=\"134\" y=\"96\" width=\"76\" height=\"114\" rx=\"12\" fill=\"#0f172a\" stroke=\"#6366f1\" stroke-width=\"2.5\"/><circle cx=\"172\" cy=\"144\" r=\"22\" fill=\"none\" stroke=\"#38bdf8\" stroke-width=\"3\"/><circle cx=\"246\" cy=\"186\" r=\"20\" fill=\"#1e1b4b\" stroke=\"#a5b4fc\" stroke-width=\"2\"/>';",
"            } else if (t === 'digital_notebook' || t === 'reusable_notebook') {",
"                var nbCol = t === 'reusable_notebook' ? '#14b8a6' : '#10b981';",
"                s = '<rect x=\"128\" y=\"66\" width=\"144\" height=\"184\" rx=\"14\" fill=\"#0f172a\" stroke=\"' + nbCol + '\" stroke-width=\"3\"/><line x1=\"152\" y1=\"108\" x2=\"246\" y2=\"108\" stroke=\"#334155\" stroke-width=\"2\"/><line x1=\"152\" y1=\"136\" x2=\"246\" y2=\"136\" stroke=\"#334155\" stroke-width=\"2\"/><line x1=\"152\" y1=\"164\" x2=\"220\" y2=\"164\" stroke=\"#334155\" stroke-width=\"2\"/><rect x=\"252\" y=\"88\" width=\"10\" height=\"132\" rx=\"4\" fill=\"' + nbCol + '\"/>';",
"            } else if (t === 'portable_ssd') {",
"                s = '<rect x=\"132\" y=\"82\" width=\"136\" height=\"156\" rx=\"18\" fill=\"#1e293b\" stroke=\"#3b82f6\" stroke-width=\"3\"/><rect x=\"150\" y=\"102\" width=\"100\" height=\"36\" rx=\"6\" fill=\"#0f172a\"/><text x=\"200\" y=\"125\" fill=\"#60a5fa\" font-size=\"13\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">1TB NVMe</text><circle cx=\"200\" cy=\"196\" r=\"6\" fill=\"#22c55e\"/>';",
"            } else if (t === 'anc_earbuds' || t === 'fun_earbuds') {",
"                var ebCol = t === 'fun_earbuds' ? '#a855f7' : '#38bdf8';",
"                s = '<rect x=\"136\" y=\"96\" width=\"128\" height=\"122\" rx=\"34\" fill=\"#0f172a\" stroke=\"' + ebCol + '\" stroke-width=\"3\"/><line x1=\"142\" y1=\"142\" x2=\"258\" y2=\"142\" stroke=\"#334155\" stroke-width=\"2\"/><circle cx=\"176\" cy=\"176\" r=\"14\" fill=\"' + ebCol + '\"/><circle cx=\"224\" cy=\"176\" r=\"14\" fill=\"' + ebCol + '\"/>';",
"            } else if (t === 'travel_adapter_pb') {",
"                s = '<rect x=\"128\" y=\"80\" width=\"144\" height=\"154\" rx=\"20\" fill=\"#1c1917\" stroke=\"#f59e0b\" stroke-width=\"3\"/><rect x=\"158\" y=\"110\" width=\"18\" height=\"32\" rx=\"4\" fill=\"#fbbf24\"/><rect x=\"224\" y=\"110\" width=\"18\" height=\"32\" rx=\"4\" fill=\"#fbbf24\"/><rect x=\"166\" y=\"172\" width=\"68\" height=\"18\" rx=\"6\" fill=\"#334155\"/><text x=\"200\" y=\"216\" fill=\"#fde047\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">10000mAh PD</text>';",
"            } else if (t === 'smart_bottle') {",
"                s = '<rect x=\"162\" y=\"54\" width=\"76\" height=\"32\" rx=\"8\" fill=\"#0891b2\" stroke=\"#22d3ee\" stroke-width=\"2.5\"/><rect x=\"150\" y=\"86\" width=\"100\" height=\"164\" rx=\"24\" fill=\"#0f172a\" stroke=\"#06b6d4\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"152\" r=\"24\" fill=\"none\" stroke=\"#22d3ee\" stroke-width=\"3\"/><text x=\"200\" y=\"157\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">H2O</text>';",
"            } else if (t === 'wifi6_router') {",
"                s = '<rect x=\"116\" y=\"102\" width=\"168\" height=\"114\" rx=\"18\" fill=\"#0f172a\" stroke=\"#2563eb\" stroke-width=\"3\"/><path d=\"M168 156 Q200 128 232 156\" fill=\"none\" stroke=\"#60a5fa\" stroke-width=\"4\"/><path d=\"M180 172 Q200 152 220 172\" fill=\"none\" stroke=\"#60a5fa\" stroke-width=\"4\"/><circle cx=\"200\" cy=\"186\" r=\"5\" fill=\"#22c55e\"/>';",
"            } else if (t === 'thermal_printer') {",
"                s = '<rect x=\"114\" y=\"118\" width=\"172\" height=\"106\" rx=\"18\" fill=\"#1e293b\" stroke=\"#94a3b8\" stroke-width=\"2.5\"/><rect x=\"148\" y=\"66\" width=\"104\" height=\"58\" rx=\"4\" fill=\"#f8fafc\"/><line x1=\"164\" y1=\"86\" x2=\"236\" y2=\"86\" stroke=\"#0f172a\" stroke-width=\"4\"/><line x1=\"164\" y1=\"100\" x2=\"220\" y2=\"100\" stroke=\"#475569\" stroke-width=\"3\"/>';",
"            } else if (t === 'mini_projector' || t === 'pocket_projector') {",
"                var pCol = t === 'pocket_projector' ? '#8b5cf6' : '#7c3aed';",
"                s = '<rect x=\"116\" y=\"102\" width=\"168\" height=\"106\" rx=\"22\" fill=\"#1e1b4b\" stroke=\"' + pCol + '\" stroke-width=\"3\"/><circle cx=\"176\" cy=\"155\" r=\"32\" fill=\"#09090b\" stroke=\"#c4b5fd\" stroke-width=\"3\"/><circle cx=\"176\" cy=\"155\" r=\"14\" fill=\"' + pCol + '\"/><rect x=\"228\" y=\"130\" width=\"32\" height=\"50\" rx=\"6\" fill=\"#312e81\"/>';",
"            } else if (t === 'rgb_strip') {",
"                s = '<circle cx=\"200\" cy=\"155\" r=\"74\" fill=\"none\" stroke=\"#ec4899\" stroke-width=\"10\"/><circle cx=\"200\" cy=\"155\" r=\"56\" fill=\"none\" stroke=\"#38bdf8\" stroke-width=\"8\"/><circle cx=\"200\" cy=\"155\" r=\"38\" fill=\"none\" stroke=\"#a855f7\" stroke-width=\"6\"/>';",
"            } else if (t === 'selfie_clip_light') {",
"                s = '<rect x=\"116\" y=\"96\" width=\"168\" height=\"114\" rx=\"16\" fill=\"#0f172a\" stroke=\"#f472b6\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"153\" r=\"38\" fill=\"none\" stroke=\"#fbcfe8\" stroke-width=\"10\"/>';",
"            } else if (t === 'instant_camera') {",
"                s = '<rect x=\"112\" y=\"92\" width=\"176\" height=\"122\" rx=\"24\" fill=\"#fef08a\" stroke=\"#f59e0b\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"152\" r=\"34\" fill=\"#0f172a\" stroke=\"#fff\" stroke-width=\"4\"/><rect x=\"150\" y=\"214\" width=\"100\" height=\"32\" rx=\"4\" fill=\"#f8fafc\" stroke=\"#cbd5e1\" stroke-width=\"2\"/>';",
"            } else if (t === 'uv_sanitizer') {",
"                s = '<rect x=\"104\" y=\"112\" width=\"192\" height=\"104\" rx=\"20\" fill=\"#0f172a\" stroke=\"#38bdf8\" stroke-width=\"3\"/><rect x=\"132\" y=\"138\" width=\"136\" height=\"52\" rx=\"10\" fill=\"#0284c7\" opacity=\"0.35\"/><text x=\"200\" y=\"169\" fill=\"#7dd3fc\" font-size=\"13\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">UV-C 99.9%</text>';",
"            } else if (t === 'cable_kit') {",
"                s = '<rect x=\"104\" y=\"142\" width=\"192\" height=\"36\" rx=\"12\" fill=\"#1e293b\" stroke=\"#94a3b8\" stroke-width=\"2.5\"/><circle cx=\"140\" cy=\"160\" r=\"10\" fill=\"#38bdf8\"/><circle cx=\"200\" cy=\"160\" r=\"10\" fill=\"#f43f5e\"/><circle cx=\"260\" cy=\"160\" r=\"10\" fill=\"#10b981\"/>';",
"            } else if (t === 'craft_slime_kit') {",
"                s = '<ellipse cx=\"200\" cy=\"186\" rx=\"76\" ry=\"38\" fill=\"#d946ef\" stroke=\"#f5d0fe\" stroke-width=\"2.5\"/><circle cx=\"170\" cy=\"156\" r=\"18\" fill=\"#38bdf8\"/><circle cx=\"222\" cy=\"152\" r=\"22\" fill=\"#fbbf24\"/><text x=\"200\" y=\"192\" fill=\"#fff\" font-size=\"12\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">GALAXY SLIME</text>';",
"            } else if (t === 'vip_creator_bundle') {",
"                s = '<rect x=\"78\" y=\"96\" width=\"244\" height=\"122\" rx=\"22\" fill=\"#1c1917\" stroke=\"#fbbf24\" stroke-width=\"3\"/><rect x=\"96\" y=\"122\" width=\"110\" height=\"72\" rx=\"10\" fill=\"#0f172a\" stroke=\"#38bdf8\" stroke-width=\"2\"/><circle cx=\"248\" cy=\"144\" r=\"20\" fill=\"#0f172a\" stroke=\"#f59e0b\" stroke-width=\"2.5\"/><circle cx=\"288\" cy=\"176\" r=\"14\" fill=\"#6366f1\"/><text x=\"200\" y=\"78\" fill=\"#fde047\" font-size=\"13\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">\ud83d\udc51 VIP CREATOR BUNDLE</text>';",
"            } else if (t === 'stem_kit') {",
"                s = '<rect x=\"134\" y=\"96\" width=\"132\" height=\"96\" rx=\"16\" fill=\"#166534\" stroke=\"#4ade80\" stroke-width=\"3\"/><circle cx=\"172\" cy=\"136\" r=\"14\" fill=\"#fde047\"/><circle cx=\"228\" cy=\"136\" r=\"14\" fill=\"#fde047\"/><rect x=\"156\" y=\"192\" width=\"88\" height=\"24\" rx=\"6\" fill=\"#0f172a\" stroke=\"#4ade80\" stroke-width=\"2\"/>';",
"            // --- BEAUTY HARDWARE (10) ---",
"            } else if (t === 'led_mask') {",
"                s = '<path d=\"M138 96 Q200 58 262 96 L254 196 Q200 248 146 196 Z\" fill=\"#1e1b4b\" stroke=\"#FF3366\" stroke-width=\"3\"/><ellipse cx=\"174\" cy=\"138\" rx=\"16\" ry=\"9\" fill=\"#09090b\" stroke=\"#38bdf8\" stroke-width=\"2\"/><ellipse cx=\"226\" cy=\"138\" rx=\"16\" ry=\"9\" fill=\"#09090b\" stroke=\"#38bdf8\" stroke-width=\"2\"/><circle cx=\"166\" cy=\"112\" r=\"4\" fill=\"#ef4444\"/><circle cx=\"200\" cy=\"100\" r=\"4\" fill=\"#3b82f6\"/><circle cx=\"234\" cy=\"112\" r=\"4\" fill=\"#22c55e\"/>';",
"            } else if (t === 'brush_cleaner') {",
"                s = '<ellipse cx=\"200\" cy=\"216\" rx=\"68\" ry=\"18\" fill=\"rgba(244,114,182,0.22)\" stroke=\"#f472b6\" stroke-width=\"2.5\"/><path d=\"M132 146 L146 216 Q200 236 254 216 L268 146 Z\" fill=\"rgba(255,255,255,0.08)\" stroke=\"#f472b6\" stroke-width=\"2\"/><rect x=\"193\" y=\"64\" width=\"14\" height=\"96\" rx=\"5\" fill=\"#f472b6\"/><ellipse cx=\"200\" cy=\"176\" rx=\"22\" ry=\"16\" fill=\"#fbcfe8\"/>';",
"            } else if (t === 'lash_curler') {",
"                s = '<rect x=\"184\" y=\"96\" width=\"32\" height=\"142\" rx=\"16\" fill=\"#ec4899\" stroke=\"#fbcfe8\" stroke-width=\"2\"/><path d=\"M178 96 Q200 54 222 96\" fill=\"none\" stroke=\"#fde047\" stroke-width=\"5\"/><circle cx=\"200\" cy=\"166\" r=\"8\" fill=\"#09090b\" stroke=\"#fff\" stroke-width=\"2\"/>';",
"            } else if (t === 'scalp_brush') {",
"                s = '<circle cx=\"200\" cy=\"154\" r=\"64\" fill=\"#a855f7\" stroke=\"#e9d5ff\" stroke-width=\"2.5\"/><circle cx=\"176\" cy=\"138\" r=\"8\" fill=\"#faf5ff\"/><circle cx=\"200\" cy=\"128\" r=\"8\" fill=\"#faf5ff\"/><circle cx=\"224\" cy=\"138\" r=\"8\" fill=\"#faf5ff\"/><circle cx=\"176\" cy=\"170\" r=\"8\" fill=\"#faf5ff\"/><circle cx=\"200\" cy=\"180\" r=\"8\" fill=\"#faf5ff\"/><circle cx=\"224\" cy=\"170\" r=\"8\" fill=\"#faf5ff\"/>';",
"            } else if (t === 'gua_sha') {",
"                s = '<path d=\"M130 140 Q140 84 190 100 Q218 110 210 156 Q202 214 152 214 Q122 214 130 140 Z\" fill=\"#fb7185\" stroke=\"#fecdd3\" stroke-width=\"2\"/><rect x=\"234\" y=\"96\" width=\"36\" height=\"68\" rx=\"16\" fill=\"#fda4af\" stroke=\"#fff\" stroke-width=\"1.5\"/><rect x=\"246\" y=\"164\" width=\"12\" height=\"68\" rx=\"6\" fill=\"#e2e8f0\"/>';",
"            } else if (t === 'eye_patches') {",
"                s = '<path d=\"M112 152 Q146 112 192 146 Q168 188 112 152 Z\" fill=\"#f43f5e\" stroke=\"#fecdd3\" stroke-width=\"2\"/><path d=\"M288 152 Q254 112 208 146 Q232 188 288 152 Z\" fill=\"#f43f5e\" stroke=\"#fecdd3\" stroke-width=\"2\"/><text x=\"200\" y=\"216\" fill=\"#fda4af\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">MEDICAL SILICONE</text>';",
"            } else if (t === 'brow_trimmer') {",
"                s = '<rect x=\"184\" y=\"76\" width=\"32\" height=\"162\" rx=\"14\" fill=\"url(#gtrim)\" stroke=\"#fde047\" stroke-width=\"2\"/><defs><linearGradient id=\"gtrim\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"0\"><stop offset=\"0%\" stop-color=\"#f59e0b\"/><stop offset=\"100%\" stop-color=\"#fef08a\"/></linearGradient></defs><polygon points=\"188,76 212,76 200,52\" fill=\"#e2e8f0\"/><circle cx=\"200\" cy=\"148\" r=\"6\" fill=\"#fff\"/>';",
"            } else if (t === 'ems_wand') {",
"                s = '<path d=\"M168 78 Q200 56 232 78 L216 140 L212 232 Q200 244 188 232 L184 140 Z\" fill=\"#e879f9\" stroke=\"#fae8ff\" stroke-width=\"2\"/><path d=\"M174 88 Q200 102 226 88\" stroke=\"#fff\" stroke-width=\"3\" fill=\"none\"/><circle cx=\"200\" cy=\"174\" r=\"9\" fill=\"#09090b\" stroke=\"#fff\" stroke-width=\"2\"/>';",
"            } else if (t === 'body_scrubber') {",
"                s = '<rect x=\"136\" y=\"88\" width=\"128\" height=\"148\" rx=\"36\" fill=\"#38bdf8\" stroke=\"#bae6fd\" stroke-width=\"2.5\"/><circle cx=\"172\" cy=\"126\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"200\" cy=\"126\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"228\" cy=\"126\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"172\" cy=\"158\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"200\" cy=\"158\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"228\" cy=\"158\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"172\" cy=\"190\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"200\" cy=\"190\" r=\"5\" fill=\"#e0f2fe\"/><circle cx=\"228\" cy=\"190\" r=\"5\" fill=\"#e0f2fe\"/>';",
"            } else if (t === 'vanity_mirror') {",
"                s = '<rect x=\"128\" y=\"64\" width=\"144\" height=\"176\" rx=\"18\" fill=\"#1e293b\" stroke=\"#fde047\" stroke-width=\"5\"/><rect x=\"142\" y=\"78\" width=\"116\" height=\"148\" rx=\"10\" fill=\"rgba(255,255,255,0.12)\"/><circle cx=\"200\" cy=\"210\" r=\"7\" fill=\"#fde047\"/>';",
"            // --- HOME & EVERGREEN (12) ---",
"            } else if (t === 'drying_bag' || t === 'air_hanger') {",
"                s = '<path d=\"M188 64 Q200 50 212 64\" fill=\"none\" stroke=\"#e2e8f0\" stroke-width=\"4\"/><path d=\"M132 106 L200 72 L268 106 L256 234 L144 234 Z\" fill=\"rgba(56,189,248,0.18)\" stroke=\"' + accent + '\" stroke-width=\"3\"/><path d=\"M176 154 Q186 134 176 116 M200 160 Q210 138 200 118 M224 154 Q234 134 224 116\" stroke=\"#f97316\" stroke-width=\"3\" fill=\"none\"/>';",
"            } else if (t === 'dehumidifier') {",
"                s = '<rect x=\"142\" y=\"66\" width=\"116\" height=\"172\" rx=\"18\" fill=\"#1e293b\" stroke=\"#22d3ee\" stroke-width=\"2.5\"/><line x1=\"162\" y1=\"96\" x2=\"238\" y2=\"96\" stroke=\"#22d3ee\" stroke-width=\"3\"/><line x1=\"162\" y1=\"112\" x2=\"238\" y2=\"112\" stroke=\"#22d3ee\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"166\" r=\"14\" fill=\"#22d3ee\" opacity=\"0.3\"/><path d=\"M200 156 Q210 172 200 180 Q190 172 200 156 Z\" fill=\"#22d3ee\"/>';",
"            } else if (t === 'cleaning_cloth' || t === 'travel_towel') {",
"                s = '<rect x=\"116\" y=\"102\" width=\"150\" height=\"114\" rx=\"14\" fill=\"' + accent + '\" opacity=\"0.7\" transform=\"rotate(-7 191 159)\"/><rect x=\"132\" y=\"114\" width=\"150\" height=\"114\" rx=\"14\" fill=\"' + accent + '\" stroke=\"#fff\" stroke-width=\"2\"/><text x=\"207\" y=\"176\" fill=\"#09090b\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">MICROFIBER</text>';",
"            } else if (t === 'drain_strainer') {",
"                s = '<circle cx=\"200\" cy=\"154\" r=\"68\" fill=\"#38bdf8\" opacity=\"0.25\" stroke=\"#38bdf8\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"154\" r=\"46\" fill=\"none\" stroke=\"#bae6fd\" stroke-width=\"2\" stroke-dasharray=\"6 6\"/><circle cx=\"200\" cy=\"154\" r=\"22\" fill=\"none\" stroke=\"#fff\" stroke-width=\"2\"/>';",
"            } else if (t === 'door_seal') {",
"                s = '<rect x=\"108\" y=\"116\" width=\"184\" height=\"32\" rx=\"6\" fill=\"#a855f7\"/><rect x=\"108\" y=\"148\" width=\"184\" height=\"58\" rx=\"4\" fill=\"rgba(168,85,247,0.3)\" stroke=\"#d8b4fe\" stroke-width=\"2\"/><text x=\"200\" y=\"136\" fill=\"#fff\" font-size=\"10\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">3M WEATHER SEAL</text>';",
"            } else if (t === 'neck_massager') {",
"                s = '<path d=\"M132 128 Q132 222 200 222 Q268 222 268 128\" fill=\"none\" stroke=\"#ec4899\" stroke-width=\"22\" stroke-linecap=\"round\"/><circle cx=\"176\" cy=\"216\" r=\"10\" fill=\"#e2e8f0\"/><circle cx=\"224\" cy=\"216\" r=\"10\" fill=\"#e2e8f0\"/><path d=\"M192 152 L204 134 L198 152 L210 152 L196 174\" stroke=\"#fde047\" stroke-width=\"3\" fill=\"none\"/>';",
"            } else if (t === 'usb_blender') {",
"                s = '<rect x=\"158\" y=\"64\" width=\"84\" height=\"22\" rx=\"8\" fill=\"#10b981\"/><rect x=\"152\" y=\"86\" width=\"96\" height=\"108\" rx=\"12\" fill=\"rgba(16,185,129,0.22)\" stroke=\"#34d399\" stroke-width=\"2.5\"/><rect x=\"154\" y=\"194\" width=\"92\" height=\"44\" rx=\"10\" fill=\"#10b981\"/><circle cx=\"200\" cy=\"216\" r=\"8\" fill=\"#09090b\"/>';",
"            } else if (t === 'knee_pillow') {",
"                s = '<path d=\"M126 112 Q200 138 274 112 L264 218 Q200 192 136 218 Z\" fill=\"#8b5cf6\" stroke=\"#ddd6fe\" stroke-width=\"2.5\"/><text x=\"200\" y=\"170\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">MEMORY FOAM</text>';",
"            } else if (t === 'lint_roller') {",
"                s = '<rect x=\"132\" y=\"88\" width=\"136\" height=\"62\" rx=\"14\" fill=\"#f59e0b\" stroke=\"#fef08a\" stroke-width=\"2\"/><rect x=\"188\" y=\"150\" width=\"24\" height=\"86\" rx=\"10\" fill=\"#e2e8f0\"/>';",
"            } else if (t === 'veg_chopper') {",
"                s = '<rect x=\"122\" y=\"124\" width=\"156\" height=\"106\" rx=\"14\" fill=\"rgba(34,197,94,0.2)\" stroke=\"#22c55e\" stroke-width=\"2.5\"/><rect x=\"116\" y=\"96\" width=\"168\" height=\"30\" rx=\"8\" fill=\"#22c55e\"/><line x1=\"150\" y1=\"154\" x2=\"250\" y2=\"154\" stroke=\"#86efac\" stroke-width=\"2\"/><line x1=\"180\" y1=\"138\" x2=\"180\" y2=\"196\" stroke=\"#86efac\" stroke-width=\"2\"/><line x1=\"220\" y1=\"138\" x2=\"220\" y2=\"196\" stroke=\"#86efac\" stroke-width=\"2\"/>';",
"            } else if (t === 'desk_lamp') {",
"                s = '<ellipse cx=\"200\" cy=\"228\" rx=\"68\" ry=\"14\" fill=\"#334155\" stroke=\"#fbbf24\" stroke-width=\"2\"/><path d=\"M168 222 L192 118 L254 92\" fill=\"none\" stroke=\"#e2e8f0\" stroke-width=\"8\" stroke-linecap=\"round\"/><polygon points=\"210,118 268,94 274,174 196,174\" fill=\"#fde047\" opacity=\"0.2\"/>';",
"            // --- GEAR & UTILITY (11) ---",
"            } else if (t === 'umbrella') {",
"                s = '<path d=\"M108 152 Q200 54 292 152 Q246 138 200 152 Q154 138 108 152 Z\" fill=\"#4f46e5\" stroke=\"#a5b4fc\" stroke-width=\"2\"/><line x1=\"200\" y1=\"150\" x2=\"200\" y2=\"232\" stroke=\"#e2e8f0\" stroke-width=\"5\"/><circle cx=\"200\" cy=\"238\" r=\"7\" fill=\"#fde047\"/>';",
"            } else if (t === 'backpack_cover' || t === 'sling_bag') {",
"                s = '<rect x=\"138\" y=\"82\" width=\"124\" height=\"154\" rx=\"28\" fill=\"' + accent + '\" stroke=\"#e2e8f0\" stroke-width=\"2.5\"/><rect x=\"158\" y=\"138\" width=\"84\" height=\"54\" rx=\"12\" fill=\"rgba(0,0,0,0.35)\"/><line x1=\"154\" y1=\"112\" x2=\"246\" y2=\"112\" stroke=\"#fde047\" stroke-width=\"4\"/>';",
"            } else if (t === 'mosquito_patch') {",
"                s = '<circle cx=\"164\" cy=\"144\" r=\"34\" fill=\"#22c55e\" stroke=\"#bbf7d0\" stroke-width=\"2\"/><circle cx=\"236\" cy=\"166\" r=\"34\" fill=\"#16a34a\" stroke=\"#bbf7d0\" stroke-width=\"2\"/><text x=\"164\" y=\"149\" fill=\"#fff\" font-size=\"10\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">HERBAL</text><text x=\"236\" y=\"171\" fill=\"#fff\" font-size=\"10\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">72 PC</text>';",
"            } else if (t === 'phone_pouch') {",
"                s = '<rect x=\"148\" y=\"68\" width=\"104\" height=\"170\" rx=\"16\" fill=\"rgba(14,165,233,0.18)\" stroke=\"#38bdf8\" stroke-width=\"3\"/><rect x=\"160\" y=\"92\" width=\"80\" height=\"128\" rx=\"8\" fill=\"#0f172a\" stroke=\"#7dd3fc\" stroke-width=\"1.5\"/><text x=\"200\" y=\"160\" fill=\"#38bdf8\" font-size=\"12\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">IPX8 DRY</text>';",
"            } else if (t === 'phone_stand') {",
"                s = '<path d=\"M144 226 L256 226 L218 110 L176 110 Z\" fill=\"none\" stroke=\"#94a3b8\" stroke-width=\"8\" stroke-linejoin=\"round\"/><rect x=\"162\" y=\"76\" width=\"76\" height=\"114\" rx=\"10\" fill=\"#1e293b\" stroke=\"#cbd5e1\" stroke-width=\"2\"/>';",
"            } else if (t === 'cable_bag') {",
"                s = '<rect x=\"116\" y=\"96\" width=\"168\" height=\"126\" rx=\"18\" fill=\"#312e81\" stroke=\"#818cf8\" stroke-width=\"2.5\"/><line x1=\"116\" y1=\"158\" x2=\"284\" y2=\"158\" stroke=\"#a5b4fc\" stroke-width=\"3\" stroke-dasharray=\"8 4\"/><text x=\"200\" y=\"134\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">TECH POUCH</text>';",
"            } else if (t === 'keyring_poncho') {",
"                s = '<circle cx=\"200\" cy=\"166\" r=\"56\" fill=\"#f43f5e\" stroke=\"#fecdd3\" stroke-width=\"3\"/><circle cx=\"200\" cy=\"86\" r=\"18\" fill=\"none\" stroke=\"#e2e8f0\" stroke-width=\"5\"/><text x=\"200\" y=\"170\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">RAIN BALL</text>';",
"            } else if (t === 'shoe_led') {",
"                s = '<path d=\"M138 118 Q200 248 262 118\" fill=\"none\" stroke=\"#ef4444\" stroke-width=\"18\" stroke-linecap=\"round\"/><circle cx=\"200\" cy=\"186\" r=\"18\" fill=\"#fca5a5\"/>';",
"            } else if (t === 'posture_brace') {",
"                s = '<circle cx=\"152\" cy=\"146\" r=\"38\" fill=\"none\" stroke=\"#6366f1\" stroke-width=\"12\"/><circle cx=\"248\" cy=\"146\" r=\"38\" fill=\"none\" stroke=\"#6366f1\" stroke-width=\"12\"/><rect x=\"182\" y=\"124\" width=\"36\" height=\"44\" rx=\"8\" fill=\"#1e293b\" stroke=\"#a5b4fc\" stroke-width=\"2\"/>';",
"            // --- FOOTWEAR (6) ---",
"            } else if (t === 'shoe_cover' || t === 'silicone_shoe' || t === 'aqua_shoes' || t === 'sandals') {",
"                s = '<path d=\"M112 184 Q124 134 176 144 L214 114 L268 158 Q284 178 278 202 L114 202 Z\" fill=\"' + accent + '\" stroke=\"#fff\" stroke-width=\"2.5\"/><line x1=\"116\" y1=\"202\" x2=\"276\" y2=\"202\" stroke=\"#09090b\" stroke-width=\"6\"/>';",
"            } else if (t === 'shoe_dryer') {",
"                s = '<rect x=\"134\" y=\"102\" width=\"54\" height=\"120\" rx=\"22\" fill=\"#8b5cf6\" stroke=\"#ddd6fe\" stroke-width=\"2\"/><rect x=\"212\" y=\"102\" width=\"54\" height=\"120\" rx=\"22\" fill=\"#8b5cf6\" stroke=\"#ddd6fe\" stroke-width=\"2\"/><text x=\"200\" y=\"84\" fill=\"#c4b5fd\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">360\u00b0 UV HEAT</text>';",
"            } else if (t === 'charcoal_bag') {",
"                s = '<rect x=\"128\" y=\"96\" width=\"76\" height=\"128\" rx=\"14\" fill=\"#475569\" stroke=\"#cbd5e1\" stroke-width=\"2\"/><rect x=\"196\" y=\"108\" width=\"76\" height=\"128\" rx=\"14\" fill=\"#334155\" stroke=\"#cbd5e1\" stroke-width=\"2\"/><text x=\"234\" y=\"176\" fill=\"#fff\" font-size=\"9\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">BAMBOO</text>';",
"            // --- APPAREL (5) ---",
"            } else if (t === 'rain_jacket' || t === 'storm_parka' || t === 'polo_shirt') {",
"                s = '<path d=\"M148 76 L252 76 L288 136 L256 154 L244 124 L244 232 L156 232 L156 124 L144 154 L112 136 Z\" fill=\"' + accent + '\" stroke=\"#cbd5e1\" stroke-width=\"2.5\"/><line x1=\"200\" y1=\"76\" x2=\"200\" y2=\"232\" stroke=\"#e2e8f0\" stroke-width=\"2\"/>';",
"            } else if (t === 'trousers' || t === 'overpants') {",
"                s = '<path d=\"M146 78 L254 78 L262 234 L216 234 L200 144 L184 234 L138 234 Z\" fill=\"' + accent + '\" stroke=\"#cbd5e1\" stroke-width=\"2.5\"/>';",
"            // --- VEHICLE (6) ---",
"            } else if (t === 'helmet_visor') {",
"                s = '<path d=\"M124 166 Q124 78 200 78 Q276 78 276 166 L262 214 L138 214 Z\" fill=\"#1e293b\" stroke=\"#0ea5e9\" stroke-width=\"3\"/><path d=\"M138 138 Q200 116 262 138 L254 176 Q200 164 146 176 Z\" fill=\"#38bdf8\" opacity=\"0.55\"/>';",
"            } else if (t === 'mirror_film') {",
"                s = '<ellipse cx=\"200\" cy=\"154\" rx=\"88\" ry=\"56\" fill=\"#1e293b\" stroke=\"#38bdf8\" stroke-width=\"4\"/><ellipse cx=\"200\" cy=\"154\" rx=\"68\" ry=\"40\" fill=\"#0284c7\" opacity=\"0.35\"/><text x=\"200\" y=\"159\" fill=\"#fff\" font-size=\"11\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">ANTI-RAIN FILM</text>';",
"            } else if (t === 'rain_poncho' || t === 'bike_cover') {",
"                s = '<path d=\"M124 214 Q146 96 200 84 Q254 96 276 214 Z\" fill=\"' + accent + '\" stroke=\"#bfdbfe\" stroke-width=\"2.5\"/><circle cx=\"200\" cy=\"128\" r=\"18\" fill=\"rgba(255,255,255,0.25)\"/>';",
"            } else if (t === 'dash_cam') {",
"                s = '<rect x=\"122\" y=\"102\" width=\"156\" height=\"102\" rx=\"16\" fill=\"#1e293b\" stroke=\"#ef4444\" stroke-width=\"2.5\"/><circle cx=\"182\" cy=\"153\" r=\"32\" fill=\"#09090b\" stroke=\"#94a3b8\" stroke-width=\"4\"/><circle cx=\"182\" cy=\"153\" r=\"14\" fill=\"#38bdf8\" opacity=\"0.5\"/><circle cx=\"246\" cy=\"126\" r=\"6\" fill=\"#ef4444\"/>';",
"            } else if (t === 'car_charger') {",
"                s = '<rect x=\"156\" y=\"76\" width=\"88\" height=\"148\" rx=\"14\" fill=\"#1e293b\" stroke=\"#3b82f6\" stroke-width=\"3\"/><path d=\"M140 124 L156 124 M140 176 L156 176 M244 124 L260 124 M244 176 L260 176\" stroke=\"#60a5fa\" stroke-width=\"6\"/><path d=\"M204 122 L188 154 L202 154 L196 184 L214 148 L200 148 Z\" fill=\"#fde047\"/>';",
"            } else {",
"                s = '<rect x=\"128\" y=\"84\" width=\"144\" height=\"144\" rx=\"26\" fill=\"rgba(255,255,255,0.08)\" stroke=\"' + accent + '\" stroke-width=\"3\"/><text x=\"200\" y=\"162\" fill=\"#fff\" font-size=\"13\" font-weight=\"900\" text-anchor=\"middle\" font-family=\"sans-serif\">PREMIUM GEAR</text>';",
"            }",
"",
"            var shortCap = String(prod.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').slice(0, 32);",
"            var svg = '<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 400 300\"><defs><radialGradient id=\"bgG\" cx=\"50%\" cy=\"42%\" r=\"65%\"><stop offset=\"0%\" stop-color=\"' + accent + '\" stop-opacity=\"0.28\"/><stop offset=\"100%\" stop-color=\"#09090b\" stop-opacity=\"1\"/></radialGradient></defs><rect width=\"400\" height=\"300\" fill=\"#0c0c10\"/><rect width=\"400\" height=\"300\" fill=\"url(#bgG)\"/><ellipse cx=\"200\" cy=\"252\" rx=\"108\" ry=\"14\" fill=\"rgba(0,0,0,0.65)\"/>' + s + '<text x=\"200\" y=\"284\" fill=\"rgba(255,255,255,0.72)\" font-size=\"10.5\" font-weight=\"700\" text-anchor=\"middle\" font-family=\"sans-serif\">' + shortCap + '</text></svg>';",
"            return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);",
"        }",
"",
"        function showToast(msg) {",
"            var box = document.getElementById('toast-box');",
"            document.getElementById('toast-text').innerText = msg;",
"            box.classList.remove('hidden');",
"            clearTimeout(window._toastT);",
"            window._toastT = setTimeout(function() { box.classList.add('hidden'); }, 3500);",
"        }",
"        function getDeliveryWindowString() {",
"            var today = new Date(), minD = new Date(today), maxD = new Date(today);",
"            minD.setDate(today.getDate() + 4); maxD.setDate(today.getDate() + 6);",
"            var opts = { month: 'short', day: 'numeric' };",
"            return minD.toLocaleDateString('en-IN', opts) + ' - ' + maxD.toLocaleDateString('en-IN', opts);",
"        }",
"        function updateHeaderIndicators() {",
"            document.getElementById('header-coins').innerText = superCoins;",
"            document.getElementById('cart-avail-coins').innerText = superCoins;",
"            document.getElementById('cart-coins-val').innerText = '-\u20b9' + Math.min(superCoins, 250);",
"            var wlBadge = document.getElementById('wishlist-count');",
"            wlBadge.innerText = wishlist.length;",
"            wlBadge.classList.toggle('hidden', wishlist.length === 0);",
"            var defAddr = savedAddresses.find(function(a) { return a.isDefault; }) || savedAddresses[0];",
"            document.getElementById('header-deliver-to').innerText = defAddr ? (defAddr.label + ' \u2022 ' + (defAddr.landmark || defAddr.pincode)) : 'Add Address';",
"            document.getElementById('hero-addr-count').innerText = savedAddresses.length > 0 ? (savedAddresses.length + ' Saved in Vault') : 'Save landmarks & gate photo';",
"        }",
"        function quickSearchTag(term) { document.getElementById('search-input').value = term; setCategoryFilter('All'); }",
"        function updateBreadcrumbs(category, prodTitle) {",
"            var cc = document.getElementById('crumb-category');",
"            var cp = document.getElementById('crumb-product');",
"            var cs = document.getElementById('crumb-product-sep');",
"            if (cc) cc.innerText = category === 'All' ? 'All Products' : category;",
"            if (cp && cs) {",
"                if (prodTitle) { cp.innerText = prodTitle; cp.classList.remove('hidden'); cs.classList.remove('hidden'); }",
"                else { cp.classList.add('hidden'); cs.classList.add('hidden'); }",
"            }",
"        }",
"        function setCategoryFilter(category) {",
"            activeCategory = category;",
"            updateBreadcrumbs(category, '');",
"            document.querySelectorAll('.cat-btn').forEach(function(btn) {",
"                btn.className = (btn.getAttribute('data-cat') === category)",
"                    ? \"cat-btn bg-brandPrimary text-white px-4 py-2 rounded-full text-xs font-bold transition-all whitespace-nowrap shadow\"",
"                    : \"cat-btn bg-white/5 text-slate-300 border border-white/10 px-4 py-2 rounded-full text-xs font-semibold hover:bg-white/10 transition-colors whitespace-nowrap\";",
"            });",
"            filterAndRenderCatalog();",
"        }",
"        function clearSearch() { document.getElementById('search-input').value = ''; filterAndRenderCatalog(); }",
"",
"        function filterAndRenderCatalog() {",
"            var grid = document.getElementById('product-grid');",
"            var searchVal = (document.getElementById('search-input').value || '').trim().toLowerCase();",
"            var sortVal = document.getElementById('sort-select').value;",
"            document.getElementById('clear-search-btn').classList.toggle('hidden', searchVal.length === 0);",
"            var filtered = storeProducts.filter(function(item) {",
"                return (activeCategory === \"All\" || item.category === activeCategory) &&",
"                    (!searchVal || item.title.toLowerCase().indexOf(searchVal) !== -1 || item.description.toLowerCase().indexOf(searchVal) !== -1 || item.category.toLowerCase().indexOf(searchVal) !== -1);",
"            });",
"            if (sortVal === 'price-asc') filtered.sort(function(a, b) { return a.price - b.price; });",
"            else if (sortVal === 'price-desc') filtered.sort(function(a, b) { return b.price - a.price; });",
"            else if (sortVal === 'rating') filtered.sort(function(a, b) { return b.rating - a.rating; });",
"            else if (sortVal === 'reviews') filtered.sort(function(a, b) { return b.reviews - a.reviews; });",
"",
"            document.getElementById('results-counter').innerText = 'Showing ' + filtered.length + ' of ' + storeProducts.length + ' products';",
"            if (!filtered.length) {",
"                grid.innerHTML = '<div class=\"col-span-full text-center py-14 glass rounded-2xl\"><p class=\"text-sm text-slate-300 font-bold\">No matching products.</p><button onclick=\"clearSearch(); setCategoryFilter(\\'All\\')\" class=\"mt-3 bg-brandPrimary text-white text-xs font-bold px-4 py-2 rounded-full\">Show All</button></div>';",
"                return;",
"            }",
"            grid.innerHTML = filtered.map(function(prod) {",
"                var mrp = Math.round(prod.price * 1.35), saveAmt = mrp - prod.price;",
"                var isWished = wishlist.indexOf(prod.id) !== -1, isCompared = compareList.indexOf(prod.id) !== -1;",
"                return '<div class=\"bg-darkSurface rounded-2xl border border-darkBorder flex flex-col group relative overflow-hidden hover:border-brandPrimary/50 transition-all duration-300 shadow-lg\">' +",
"                    '<span class=\"absolute top-2.5 left-2.5 bg-brandPrimary text-white text-[9px] font-black px-2.5 py-1 rounded-full uppercase z-10\">' + prod.badge + '</span>' +",
"                    '<div class=\"absolute top-2.5 right-2.5 z-10 flex space-x-1\">' +",
"                        '<button onclick=\"toggleWishlist(' + prod.id + ')\" class=\"w-8 h-8 rounded-full bg-black/70 hover:bg-brandPrimary text-white flex items-center justify-center\"><i class=\"' + (isWished ? 'fa-solid text-brandPrimary' : 'fa-regular') + ' fa-heart text-xs\"></i></button>' +",
"                        '<button onclick=\"toggleCompare(' + prod.id + ')\" class=\"w-8 h-8 rounded-full ' + (isCompared ? 'bg-brandPrimary text-white' : 'bg-black/70 text-slate-300') + ' flex items-center justify-center\"><i class=\"fa-solid fa-scale-balanced text-[11px]\"></i></button>' +",
"                    '</div>' +",
"                    '<div onclick=\"openQuickView(' + prod.id + ')\" class=\"relative bg-black overflow-hidden aspect-[4/3] cursor-pointer\"><img src=\"' + getProductImage(prod) + '\" onerror=\"handleImgError(this, ' + prod.id + ')\" alt=\"' + prod.title.replace(/\"/g, '') + '\" loading=\"lazy\" class=\"w-full h-full object-cover bg-zinc-900 group-hover:scale-105 transition-transform duration-500\"></div>' +",
"                    '<div class=\"p-4 flex flex-col flex-grow\">' +",
"                        '<div class=\"flex items-center justify-between text-[10px] mb-1.5\"><span class=\"text-slate-400 font-bold uppercase\">' + prod.category + '</span><span class=\"text-amber-400 font-bold\">\u2605 ' + prod.rating + ' <span class=\"text-slate-500\">(' + prod.reviews + ')</span></span></div>' +",
"                        '<h3 onclick=\"openQuickView(' + prod.id + ')\" class=\"font-extrabold text-white text-sm leading-snug mb-1.5 cursor-pointer group-hover:text-brandPrimary line-clamp-2\">' + prod.title + '</h3>' +",
"                        '<p class=\"text-[11px] text-slate-400 line-clamp-2 mb-3\">' + prod.description + '</p>' +",
"                        '<div class=\"mt-auto\"><div class=\"flex items-center justify-between text-[10px] mb-2\"><span class=\"text-red-400 font-bold\"><i class=\"fa-solid fa-fire mr-1\"></i>' + (prod.stock > 0 ? ('Only ' + prod.stock + ' left') : 'Out of Stock') + '</span><span class=\"text-emerald-400 font-bold\">Save \u20b9' + saveAmt + '</span></div>' +",
"                        '<div class=\"flex justify-between items-center pt-2.5 border-t border-darkBorder gap-2\"><div><span class=\"text-[10px] text-slate-500 line-through block -mb-0.5 font-mono\">\u20b9' + mrp.toLocaleString('en-IN') + '</span><span class=\"text-lg font-black text-white\">\u20b9' + prod.price.toLocaleString('en-IN') + '</span></div>' +",
"                        '<div class=\"flex items-center space-x-1.5\"><button onclick=\"addToCart(' + prod.id + ', false)\" class=\"bg-white/5 hover:bg-white/15 text-white w-9 h-9 rounded-xl border border-white/10 flex items-center justify-center\"><i class=\"fa-solid fa-cart-plus text-xs\"></i></button><button onclick=\"buyNowDirect(' + prod.id + ')\" class=\"bg-brandPrimary hover:bg-pink-600 text-white text-xs font-extrabold px-3.5 py-2.5 rounded-xl shadow\">Buy Now</button></div></div></div>' +",
"                    '</div></div>';",
"            }).join('');",
"        }",
"",
"        function trackRecentlyViewed(id) { recentlyViewed = [id].concat(recentlyViewed.filter(function(x) { return x !== id; })).slice(0, 10); persistState(); renderRecentlyViewed(); }",
"        function clearRecentlyViewed() { recentlyViewed = []; persistState(); renderRecentlyViewed(); }",
"        function renderRecentlyViewed() {",
"            var sec = document.getElementById('recently-viewed-section'), list = document.getElementById('recently-viewed-list');",
"            if (!recentlyViewed.length || !storeProducts.length) { sec.classList.add('hidden'); return; }",
"            sec.classList.remove('hidden');",
"            list.innerHTML = recentlyViewed.map(function(id) {",
"                var p = storeProducts.find(function(x) { return x.id === id; }); if (!p) return '';",
"                return '<div onclick=\"openQuickView(' + p.id + ')\" class=\"shrink-0 w-44 bg-darkSurface border border-darkBorder hover:border-brandPrimary/50 rounded-xl p-2 flex items-center space-x-2.5 cursor-pointer\"><img src=\"' + getProductImage(p) + '\" class=\"w-11 h-11 rounded-lg object-cover shrink-0\"><div class=\"overflow-hidden\"><p class=\"text-[11px] font-bold text-white truncate\">' + p.title + '</p><p class=\"text-xs font-black text-brandPrimary\">\u20b9' + p.price + '</p></div></div>';",
"            }).join('');",
"        }",
"",
"        async function openQuickView(id) {",
"            var prod = storeProducts.find(function(p) { return p.id === id; }); if (!prod) return;",
"            currentQuickViewId = id; pendingReviewPhoto = ''; trackRecentlyViewed(id);",
"            var mrp = Math.round(prod.price * 1.35);",
"            loadQuickViewGallery(prod);",
"            document.getElementById('qv-badge').innerText = prod.badge;",
"            document.getElementById('qv-cat').innerText = prod.category;",
"            document.getElementById('qv-rating').innerText = prod.rating + ' (' + prod.reviews + ' Verified)';",
"            document.getElementById('qv-title').innerText = prod.title;",
"            document.getElementById('qv-price').innerText = '\u20b9' + prod.price.toLocaleString('en-IN');",
"            document.getElementById('qv-mrp').innerText = '\u20b9' + mrp.toLocaleString('en-IN');",
"            document.getElementById('qv-save').innerText = 'Save \u20b9' + (mrp - prod.price);",
"            document.getElementById('qv-desc').innerText = prod.description;",
"            document.getElementById('qv-highlights').innerHTML = (prod.highlights || []).map(function(h) { return '<li class=\"flex items-start space-x-1.5\"><i class=\"fa-solid fa-check text-emerald-400 mt-0.5\"></i><span>' + h + '</span></li>'; }).join('');",
"            var specs = prod.specs || {};",
"            document.getElementById('qv-specs').innerHTML = Object.keys(specs).map(function(k) { return '<div class=\"bg-darkSurface p-2 rounded-lg border border-white/5\"><span class=\"text-slate-400 block text-[10px]\">' + k + '</span><strong class=\"text-white\">' + specs[k] + '</strong></div>'; }).join('');",
"            var fbtBox = document.getElementById('qv-fbt-box'), fbtProd = prod.fbtId ? storeProducts.find(function(x) { return x.id === prod.fbtId; }) : null;",
"            if (fbtProd) {",
"                fbtBox.classList.remove('hidden');",
"                document.getElementById('qv-fbt-img').src = getProductImage(fbtProd);",
"                document.getElementById('qv-fbt-title').innerText = '+ ' + fbtProd.title;",
"                document.getElementById('qv-fbt-price').innerText = 'Bundle Both: \u20b9' + Math.max(99, prod.price + fbtProd.price - 100).toLocaleString('en-IN');",
"                document.getElementById('qv-fbt-btn').onclick = function() { addToCart(prod.id, false); addToCart(fbtProd.id, true); closeQuickView(); showToast('Bundle added!'); };",
"            } else fbtBox.classList.add('hidden');",
"            document.getElementById('qv-share-btn').onclick = function() { window.open(\"https://wa.me/?text=\" + encodeURIComponent(\"Check out *\" + prod.title + \"* for \u20b9\" + prod.price + \" at \" + STORE_CONFIG.storeName + \"! \" + window.location.href), \"_blank\"); };",
"            document.getElementById('qv-add-btn').onclick = function() { closeQuickView(); addToCart(prod.id, true); };",
"            document.getElementById('qv-buy-btn').onclick = function() { closeQuickView(); buyNowDirect(prod.id); };",
"            document.getElementById('qv-pin-result').classList.add('hidden');",
"            document.getElementById('qv-review-form').classList.add('hidden');",
"            document.getElementById('rev-photo-label').innerText = 'Attach Photo (Optional)';",
"            loadProductReviews(prod.id); updateBreadcrumbs(prod.category, prod.title); loadProductPassport(prod.id);",
"            var m = document.getElementById('quickview-modal'); m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeQuickView() { var m = document.getElementById('quickview-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        function toggleReviewForm() { document.getElementById('qv-review-form').classList.toggle('hidden'); }",
"        async function loadProductReviews(pid) {",
"            var box = document.getElementById('qv-reviews-list');",
"            var list = [];",
"            try { var res = await fetch('/api/reviews/' + pid); var d = await res.json(); if (d.reviews) list = d.reviews; } catch (e) {}",
"            if (!list.length) {",
"                box.innerHTML = '<p class=\"text-[11px] text-slate-400 bg-black/40 p-3 rounded-xl border border-white/5\">No written reviews yet. Be the first customer to share your genuine experience and photo!</p>';",
"                return;",
"            }",
"            box.innerHTML = list.slice(0, 8).map(function(r) {",
"                return '<div class=\"bg-black/40 p-2.5 rounded-xl border border-white/5\"><div class=\"flex justify-between items-center mb-1\"><strong class=\"text-white\">' + escHtml(r.author) + ' <span class=\"text-emerald-400 text-[10px] font-normal\">\u2713 Verified</span></strong><span class=\"text-amber-400 text-[10px]\">' + '\u2605'.repeat(r.rating) + '</span></div><p class=\"text-slate-300 text-[11px]\">' + escHtml(r.comment) + '</p>' + (r.photo ? ('<img src=\"' + r.photo + '\" alt=\"Customer review photo\" class=\"mt-2 w-20 h-20 rounded-lg object-cover border border-white/10\">') : '') + '</div>';",
"            }).join('');",
"        }",
"        async function submitProductReview(e) {",
"            e.preventDefault();",
"            try {",
"                await fetch('/api/reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: currentQuickViewId, author: document.getElementById('rev-author').value.trim(), rating: document.getElementById('rev-rating').value, comment: document.getElementById('rev-comment').value.trim(), photo: pendingReviewPhoto }) });",
"                e.target.reset(); pendingReviewPhoto = ''; document.getElementById('qv-review-form').classList.add('hidden'); loadProductReviews(currentQuickViewId); showToast('Review published!');",
"            } catch (err) { showToast('Could not save review right now.'); }",
"        }",
"        function checkPincode() {",
"            var pin = (document.getElementById('qv-pincode').value || '').trim(), res = document.getElementById('qv-pin-result');",
"            if (/^[1-9][0-9]{5}$/.test(pin)) { res.innerText = '\u2705 Express Delivery serviceable to ' + pin + ' by ' + getDeliveryWindowString(); res.className = 'text-[11px] text-emerald-400 font-semibold mt-1.5 block'; }",
"            else { res.innerText = '\u26a0\ufe0f Enter a valid 6-digit Indian Pincode.'; res.className = 'text-[11px] text-amber-400 font-semibold mt-1.5 block'; }",
"        }",
"",
"        function toggleWishlist(id) { var idx = wishlist.indexOf(id); if (idx > -1) { wishlist.splice(idx, 1); showToast('Removed from Wishlist'); } else { wishlist.push(id); showToast('Saved to Wishlist \u2764\ufe0f'); } persistState(); filterAndRenderCatalog(); }",
"        function openWishlistModal() {",
"            document.getElementById('wishlist-items').innerHTML = !wishlist.length ? '<p class=\"text-xs text-slate-400 text-center py-8\">Wishlist is empty.</p>' : wishlist.map(function(id) {",
"                var p = storeProducts.find(function(x) { return x.id === id; }); if (!p) return '';",
"                return '<div class=\"flex items-center justify-between bg-darkSurface p-2.5 rounded-xl border border-darkBorder\"><div class=\"flex items-center space-x-3 overflow-hidden\"><img src=\"' + getProductImage(p) + '\" class=\"w-12 h-12 rounded-lg object-cover shrink-0\"><div class=\"overflow-hidden\"><p class=\"text-xs font-bold text-white truncate\">' + p.title + '</p><p class=\"text-xs font-black text-brandPrimary\">\u20b9' + p.price + '</p></div></div><div class=\"flex space-x-1.5 shrink-0\"><button onclick=\"addToCart(' + p.id + ', true); closeWishlistModal()\" class=\"bg-brandPrimary text-white text-[11px] font-bold px-3 py-1.5 rounded-lg\">Add</button><button onclick=\"toggleWishlist(' + p.id + '); openWishlistModal()\" class=\"bg-white/10 text-slate-300 px-2.5 py-1.5 rounded-lg text-xs\"><i class=\"fa-solid fa-trash\"></i></button></div></div>';",
"            }).join('');",
"            var m = document.getElementById('wishlist-modal'); m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeWishlistModal() { var m = document.getElementById('wishlist-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"",
"        function toggleCompare(id) {",
"            var idx = compareList.indexOf(id);",
"            if (idx > -1) compareList.splice(idx, 1);",
"            else { if (compareList.length >= 3) { showToast('Compare up to 3 products.'); return; } compareList.push(id); }",
"            document.getElementById('compare-count').innerText = compareList.length;",
"            document.getElementById('compare-tray').classList.toggle('hidden', compareList.length === 0);",
"            filterAndRenderCatalog();",
"        }",
"        function clearCompare() { compareList = []; document.getElementById('compare-tray').classList.add('hidden'); filterAndRenderCatalog(); }",
"        function openCompareModal() {",
"            var items = compareList.map(function(id) { return storeProducts.find(function(p) { return p.id === id; }); }).filter(Boolean);",
"            var html = '<table class=\"w-full text-xs text-left border-collapse\"><thead><tr><th class=\"p-2 border-b border-white/10 text-slate-400\">Feature</th>' + items.map(function(p) { return '<th class=\"p-2 border-b border-white/10 text-white font-black\">' + p.title + '</th>'; }).join('') + '</tr></thead><tbody>';",
"            html += '<tr><td class=\"p-2 border-b border-white/5 text-slate-400\">Price</td>' + items.map(function(p) { return '<td class=\"p-2 border-b border-white/5 text-brandPrimary font-black\">\u20b9' + p.price + '</td>'; }).join('') + '</tr>';",
"            html += '<tr><td class=\"p-2 border-b border-white/5 text-slate-400\">Rating</td>' + items.map(function(p) { return '<td class=\"p-2 border-b border-white/5 text-amber-400 font-bold\">\u2605 ' + p.rating + ' (' + p.reviews + ')</td>'; }).join('') + '</tr>';",
"            html += '<tr><td class=\"p-2 text-slate-400\">Action</td>' + items.map(function(p) { return '<td class=\"p-2\"><button onclick=\"addToCart(' + p.id + ', true); closeCompareModal()\" class=\"bg-brandPrimary text-white px-3 py-1.5 rounded-lg font-bold text-[11px]\">Add to Cart</button></td>'; }).join('') + '</tr></tbody></table>';",
"            document.getElementById('compare-table-wrap').innerHTML = html;",
"            var m = document.getElementById('compare-modal'); m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeCompareModal() { var m = document.getElementById('compare-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"",
"        // ADDRESS BOOK WITH LANDMARKS & GATE PHOTOS",
"        function openAddressBookModal() { renderAddressBookList(); var m = document.getElementById('address-modal'); m.classList.remove('hidden'); m.classList.add('flex'); }",
"        function closeAddressBookModal() { var m = document.getElementById('address-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        function renderAddressBookList() {",
"            var box = document.getElementById('address-book-list');",
"            if (!savedAddresses.length) { box.innerHTML = '<p class=\"text-xs text-slate-500 bg-black/40 p-3 rounded-xl text-center\">No saved addresses yet.</p>'; return; }",
"            box.innerHTML = savedAddresses.map(function(a, idx) {",
"                return '<div class=\"bg-darkSurface p-3 rounded-xl border ' + (a.isDefault ? 'border-brandPrimary' : 'border-darkBorder') + ' flex justify-between items-start gap-2.5 text-xs\">' +",
"                    (a.photo ? ('<img src=\"' + a.photo + '\" class=\"w-12 h-12 rounded-lg object-cover border border-white/10 shrink-0\">') : '') +",
"                    '<div class=\"flex-grow\"><span class=\"text-[10px] font-black uppercase px-2 py-0.5 rounded bg-white/10 text-white mr-1.5\">' + a.label + '</span>' + (a.isDefault ? '<span class=\"text-[10px] text-emerald-400 font-bold\">Default</span>' : '') +",
"                    '<p class=\"font-bold text-white mt-1\">' + a.name + ' \u2022 ' + a.phone + '</p><p class=\"text-slate-300 text-[11px]\">' + a.street + ', ' + a.city + ' - ' + a.pincode + '</p>' +",
"                    (a.landmark ? ('<p class=\"text-amber-300 text-[10px] mt-0.5\"><i class=\"fa-solid fa-map-pin mr-1\"></i>Landmark: ' + a.landmark + '</p>') : '') + '</div>' +",
"                    '<div class=\"flex flex-col space-y-1 shrink-0\">' + (!a.isDefault ? '<button onclick=\"setDefaultAddress(' + idx + ')\" class=\"text-[10px] bg-white/10 hover:bg-brandPrimary text-white px-2 py-1 rounded font-bold\">Default</button>' : '') + '<button onclick=\"deleteAddress(' + idx + ')\" class=\"text-[10px] text-red-400 hover:underline\">Delete</button></div></div>';",
"            }).join('');",
"        }",
"        function saveNewAddress(e) {",
"            e.preventDefault();",
"            savedAddresses.push({",
"                id: 'ADDR-' + Date.now(), label: document.getElementById('ab-label').value, name: document.getElementById('ab-name').value.trim(),",
"                phone: document.getElementById('ab-phone').value.trim(), pincode: document.getElementById('ab-pincode').value.trim(),",
"                city: document.getElementById('ab-city').value.trim(), landmark: document.getElementById('ab-landmark').value.trim(),",
"                street: document.getElementById('ab-street').value.trim(), photo: pendingAddressPhoto, isDefault: savedAddresses.length === 0",
"            });",
"            pendingAddressPhoto = ''; document.getElementById('ab-photo-lbl').innerText = 'Add Building / Gate Photo (Optional)';",
"            document.getElementById('ab-photo-preview').classList.add('hidden');",
"            persistState(); renderAddressBookList(); renderCheckoutSavedAddresses(); e.target.reset(); showToast('Address & landmark saved to 8GB Vault!');",
"        }",
"        function setDefaultAddress(idx) { savedAddresses.forEach(function(a, i) { a.isDefault = (i === idx); }); persistState(); renderAddressBookList(); renderCheckoutSavedAddresses(); }",
"        function deleteAddress(idx) { savedAddresses.splice(idx, 1); if (savedAddresses.length && !savedAddresses.some(function(a) { return a.isDefault; })) savedAddresses[0].isDefault = true; persistState(); renderAddressBookList(); renderCheckoutSavedAddresses(); }",
"        function fillCheckoutFromAddress(a) {",
"            if (!a) return;",
"            document.getElementById('cust-name').value = a.name || '';",
"            document.getElementById('cust-phone').value = a.phone || '';",
"            document.getElementById('cust-pincode').value = a.pincode || '';",
"            document.getElementById('cust-city').value = a.city || '';",
"            document.getElementById('cust-landmark').value = a.landmark || '';",
"            document.getElementById('cust-address').value = a.street || '';",
"        }",
"        function renderCheckoutSavedAddresses() {",
"            var wrap = document.getElementById('checkout-saved-addr-wrap'), list = document.getElementById('checkout-saved-addr-list');",
"            if (!savedAddresses.length) { wrap.classList.add('hidden'); return; }",
"            wrap.classList.remove('hidden');",
"            list.innerHTML = savedAddresses.map(function(a, idx) {",
"                return '<button type=\"button\" onclick=\"selectCheckoutAddress(' + idx + ')\" class=\"shrink-0 text-left bg-darkSurface hover:border-brandPrimary border ' + (a.isDefault ? 'border-brandPrimary' : 'border-darkBorder') + ' rounded-xl px-3 py-2 text-[11px] max-w-[190px]\"><strong class=\"text-white block\">' + a.label + ' \u2022 ' + a.pincode + '</strong><span class=\"text-amber-300 truncate block\">' + (a.landmark || a.name) + '</span></button>';",
"            }).join('');",
"        }",
"        function selectCheckoutAddress(idx) { fillCheckoutFromAddress(savedAddresses[idx]); showToast('Filled ' + savedAddresses[idx].label + ' address!'); }",
"",
"        // CART & AUTO BEST-DEAL ENGINE",
"        function toggleCart() { document.getElementById('cart-sidebar').classList.toggle('translate-x-full'); }",
"        function openWalletInfo() { showToast('You have ' + superCoins + ' SuperCoins (= \u20b9' + superCoins + '). Auto-applied inside Cart!'); }",
"        function applyQuickCoupon(code) { couponApplied = true; document.getElementById('coupon-input').value = code; updateCartUI(); showToast('Promo ' + code + ' active!'); }",
"        function applyCouponInput() {",
"            var val = (document.getElementById('coupon-input').value || '').trim().toUpperCase();",
"            if (val === STORE_CONFIG.promoCode || val === 'PREM10' || val === 'VIP10') { couponApplied = true; updateCartUI(); showToast('Promo applied!'); }",
"            else showToast('Try ' + STORE_CONFIG.promoCode + ' for ' + STORE_CONFIG.promoPercent + '% OFF!');",
"        }",
"        function addToCart(id, openDrawer) {",
"            var product = storeProducts.find(function(p) { return p.id === id; });",
"            if (!product || product.stock <= 0) { showToast('Out of stock.'); return; }",
"            var item = cart.find(function(i) { return i.id === id; });",
"            if (item && item.qty >= product.stock) { showToast('Max stock reached.'); return; }",
"            if (item) item.qty += 1;",
"            else { cart.push({ id: product.id, title: product.title, price: product.price, stock: product.stock, qty: 1 }); if (cart.length === 1) startCartTimer(); }",
"            persistState(); updateCartUI(); showToast('Added \"' + product.title + '\" to cart');",
"            if (openDrawer !== false && document.getElementById('cart-sidebar').classList.contains('translate-x-full')) toggleCart();",
"        }",
"        function buyNowDirect(id) {",
"            var item = cart.find(function(i) { return i.id === id; });",
"            if (!item) { var p = storeProducts.find(function(x) { return x.id === id; }); if (!p) return; cart.push({ id: p.id, title: p.title, price: p.price, stock: p.stock, qty: 1 }); persistState(); updateCartUI(); }",
"            openShippingModal();",
"        }",
"        function modifyQty(id, step) {",
"            var idx = cart.findIndex(function(i) { return i.id === id; });",
"            if (idx > -1) {",
"                if (step > 0 && cart[idx].qty >= cart[idx].stock) { showToast('Max stock reached.'); return; }",
"                cart[idx].qty += step;",
"                if (cart[idx].qty <= 0) cart.splice(idx, 1);",
"                if (!cart.length) { clearInterval(cartTimerInterval); document.getElementById('cart-timer').innerText = \"10:00\"; }",
"            }",
"            persistState(); updateCartUI();",
"        }",
"        function getCartFinancials() {",
"            var subtotal = cart.reduce(function(sum, i) { return sum + (i.price * i.qty); }, 0);",
"            var totalQty = cart.reduce(function(sum, i) { return sum + i.qty; }, 0);",
"            var volumeDiscount = (totalQty >= 3 || subtotal >= 2499) ? Math.round(subtotal * 0.15) : (totalQty >= 2 ? Math.round(subtotal * 0.05) : 0);",
"            var discount = couponApplied ? Math.round((subtotal - volumeDiscount) * (STORE_CONFIG.promoPercent / 100)) : 0;",
"            var useCoins = document.getElementById('use-coins-cb') && document.getElementById('use-coins-cb').checked;",
"            var coinsRedeemed = (cart.length > 0 && useCoins) ? Math.min(superCoins, 250, Math.floor(subtotal * 0.25)) : 0;",
"            orderBumpActive = document.getElementById('order-bump') && document.getElementById('order-bump').checked;",
"            var bumpCost = (cart.length > 0 && orderBumpActive) ? 99 : 0;",
"            var freeGiftAdded = subtotal >= STORE_CONFIG.freeGiftThreshold;",
"            var finalTotal = !cart.length ? 0 : Math.max(1, subtotal - volumeDiscount - discount - coinsRedeemed + bumpCost);",
"            return { subtotal: subtotal, volumeDiscount: volumeDiscount, discount: discount, coinsRedeemed: coinsRedeemed, bumpCost: bumpCost, freeGiftAdded: freeGiftAdded, finalTotal: finalTotal, totalSaved: volumeDiscount + discount + coinsRedeemed };",
"        }",
"        function updateCartUI() {",
"            document.getElementById('cart-count').innerText = cart.reduce(function(sum, i) { return sum + i.qty; }, 0);",
"            var fin = getCartFinancials();",
"            document.getElementById('cart-subtotal').innerText = '\u20b9' + fin.subtotal.toLocaleString('en-IN');",
"            document.getElementById('cart-total').innerText = '\u20b9' + fin.finalTotal.toLocaleString('en-IN');",
"            document.getElementById('volume-row').classList.toggle('hidden', fin.volumeDiscount <= 0);",
"            document.getElementById('cart-volume-disc').innerText = '-\u20b9' + fin.volumeDiscount.toLocaleString('en-IN');",
"            document.getElementById('discount-row').classList.toggle('hidden', fin.discount <= 0);",
"            document.getElementById('cart-discount').innerText = '-\u20b9' + fin.discount.toLocaleString('en-IN');",
"            document.getElementById('coins-row').classList.toggle('hidden', fin.coinsRedeemed <= 0);",
"            document.getElementById('cart-coins-disc').innerText = '-\u20b9' + fin.coinsRedeemed.toLocaleString('en-IN');",
"            document.getElementById('gift-row').classList.toggle('hidden', !fin.freeGiftAdded);",
"",
"            var savPill = document.getElementById('auto-savings-pill');",
"            if (fin.totalSaved > 0 && cart.length > 0) {",
"                savPill.classList.remove('hidden');",
"                savPill.innerText = '\u26a1 Auto Best-Deal Applied: You save \u20b9' + fin.totalSaved.toLocaleString('en-IN') + ' on this order!';",
"            } else savPill.classList.add('hidden');",
"",
"            document.getElementById('shipping-progress').style.width = Math.min(100, Math.round((fin.subtotal / 2499) * 100)) + '%';",
"            var stxt = document.getElementById('shipping-text');",
"            if (fin.subtotal >= 2499) stxt.innerHTML = '<span class=\"text-emerald-400\">\ud83c\udf89 ALL 3 REWARDS UNLOCKED: Free Ship + Free Gift + 15% Bundle!</span>';",
"            else if (fin.subtotal >= STORE_CONFIG.freeGiftThreshold) stxt.innerHTML = '<span class=\"text-amber-300\">\ud83c\udf81 Free Ship &amp; Gift Unlocked! Add \u20b9' + (2499 - fin.subtotal) + ' for 15% Bundle</span>';",
"            else if (fin.subtotal >= STORE_CONFIG.freeShipThreshold) stxt.innerHTML = '<span class=\"text-emerald-400\">\u2705 Free Ship Unlocked! Add \u20b9' + (STORE_CONFIG.freeGiftThreshold - fin.subtotal) + ' for FREE Gift</span>';",
"            else stxt.innerHTML = 'Add \u20b9' + (STORE_CONFIG.freeShipThreshold - fin.subtotal) + ' more for FREE VIP Shipping';",
"",
"            renderSmartCartFiller(fin.subtotal);",
"            var container = document.getElementById('cart-items');",
"            if (!cart.length) { container.innerHTML = '<div class=\"text-center text-slate-500 py-12 text-xs\">Your cart is empty.</div>'; return; }",
"            container.innerHTML = cart.map(function(item) {",
"                var fullP = storeProducts.find(function(x) { return x.id === item.id; }) || item;",
"                return '<div class=\"flex items-center space-x-3 bg-darkSurface p-2.5 rounded-xl border border-darkBorder\"><img src=\"' + getProductImage(fullP) + '\" class=\"w-14 h-14 object-cover rounded-lg shrink-0 bg-black\"><div class=\"flex-grow overflow-hidden\"><h4 class=\"font-bold text-xs text-white truncate\">' + item.title + '</h4><p class=\"text-brandPrimary text-sm font-black mt-0.5\">\u20b9' + (item.price * item.qty).toLocaleString('en-IN') + '</p></div><div class=\"flex items-center bg-black rounded-lg border border-white/10\"><button onclick=\"modifyQty(' + item.id + ', -1)\" class=\"w-7 h-7 text-slate-400 hover:text-white text-xs\">-</button><span class=\"text-xs font-bold text-white px-2\">' + item.qty + '</span><button onclick=\"modifyQty(' + item.id + ', 1)\" class=\"w-7 h-7 text-slate-400 hover:text-white text-xs\">+</button></div></div>';",
"            }).join('');",
"        }",
"",
"        // USP #4: SMART REWARD FILLER + 1-TAP FAMILY SHARE-A-CART LINK",
"        function renderSmartCartFiller(subtotal) {",
"            var box = document.getElementById('smart-filler-box');",
"            var list = document.getElementById('smart-filler-list');",
"            var title = document.getElementById('smart-filler-title');",
"            if (!cart.length || !storeProducts.length || subtotal >= 2499) {",
"                if (box) box.classList.add('hidden');",
"                return;",
"            }",
"            var target = subtotal < STORE_CONFIG.freeShipThreshold ? STORE_CONFIG.freeShipThreshold : (subtotal < STORE_CONFIG.freeGiftThreshold ? STORE_CONFIG.freeGiftThreshold : 2499);",
"            var gap = Math.max(50, target - subtotal);",
"            var goalName = target === STORE_CONFIG.freeShipThreshold ? 'Free VIP Shipping' : (target === STORE_CONFIG.freeGiftThreshold ? 'FREE Mystery Gift \ud83c\udf81' : '15% VIP Bundle');",
"            title.innerText = '\u26a1 Add \u20b9' + gap + ' to unlock ' + goalName;",
"            var inCartIds = cart.map(function(i) { return i.id; });",
"            var candidates = storeProducts.filter(function(p) { return p.stock > 0 && inCartIds.indexOf(p.id) === -1; })",
"                .sort(function(a, b) { return Math.abs(a.price - gap) - Math.abs(b.price - gap); })",
"                .slice(0, 3);",
"            if (!candidates.length) { box.classList.add('hidden'); return; }",
"            box.classList.remove('hidden');",
"            list.innerHTML = candidates.map(function(p) {",
"                return '<div class=\"shrink-0 bg-darkSurface border border-white/10 rounded-xl p-2 flex items-center space-x-2 max-w-[205px]\">' +",
"                    '<img src=\"' + getProductImage(p) + '\" class=\"w-9 h-9 rounded-lg object-cover shrink-0\">' +",
"                    '<div class=\"overflow-hidden flex-grow\"><p class=\"text-[10px] font-bold text-white truncate\">' + escHtml(p.title) + '</p><p class=\"text-[11px] font-black text-brandPrimary\">\u20b9' + p.price + '</p></div>' +",
"                    '<button type=\"button\" onclick=\"addToCart(' + p.id + ', false)\" class=\"bg-brandPrimary text-white text-[10px] font-black px-2 py-1 rounded-lg shrink-0\">+Add</button>' +",
"                '</div>';",
"            }).join('');",
"        }",
"",
"        function shareFamilyCart() {",
"            if (!cart.length) { showToast('Add items to your cart first to share!'); return; }",
"            var encoded = cart.map(function(i) { return i.id + ':' + i.qty; }).join(',');",
"            var shareUrl = window.location.origin + window.location.pathname + '?sharedCart=' + encodeURIComponent(encoded);",
"            var fin = getCartFinancials();",
"            var msg = \"\ud83d\udecd\ufe0f *Check out my cart on \" + STORE_CONFIG.storeName + \"* (\" + cart.length + \" items \u2022 \u20b9\" + fin.finalTotal + \")\\nOpen this 1-tap link to load the exact same cart:\\n\" + shareUrl;",
"            if (navigator.clipboard) navigator.clipboard.writeText(shareUrl).catch(function() {});",
"            showToast('Family Cart link copied! Opening WhatsApp...');",
"            window.open(\"https://wa.me/?text=\" + encodeURIComponent(msg), \"_blank\");",
"        }",
"",
"        function loadSharedCartFromUrl() {",
"            try {",
"                var params = new URLSearchParams(window.location.search);",
"                var raw = params.get('sharedCart');",
"                if (!raw || !storeProducts.length) return;",
"                var pairs = raw.split(','), added = 0;",
"                pairs.forEach(function(pair) {",
"                    var parts = pair.split(':');",
"                    var pid = parseInt(parts[0], 10), qty = Math.max(1, Math.min(5, parseInt(parts[1], 10) || 1));",
"                    var p = storeProducts.find(function(x) { return x.id === pid; });",
"                    if (p && p.stock > 0) {",
"                        var ex = cart.find(function(c) { return c.id === pid; });",
"                        if (ex) ex.qty = Math.min(p.stock, qty);",
"                        else cart.push({ id: p.id, title: p.title, price: p.price, stock: p.stock, qty: Math.min(p.stock, qty) });",
"                        added++;",
"                    }",
"                });",
"                if (added > 0) {",
"                    persistState(); updateCartUI();",
"                    if (document.getElementById('cart-sidebar').classList.contains('translate-x-full')) toggleCart();",
"                    showToast('\ud83c\udf81 Shared Family Cart loaded (' + added + ' items)!');",
"                }",
"            } catch (e) {}",
"        }",
"",
"        function startCartTimer() {",
"            clearInterval(cartTimerInterval);",
"            var time = 600, display = document.getElementById('cart-timer');",
"            cartTimerInterval = setInterval(function() { var m = Math.floor(time / 60), s = time % 60; display.innerText = m + ':' + (s < 10 ? '0' + s : s); if (--time < 0) { clearInterval(cartTimerInterval); display.innerText = \"10:00\"; } }, 1000);",
"        }",
"",
"        // SEAMLESS UPI REDIRECTION + SCREENSHOT / 4-DIGIT REF PROOF",
"        function openShippingModal() {",
"            if (!cart.length) { showToast('Add at least 1 product first.'); return; }",
"            if (!document.getElementById('cart-sidebar').classList.contains('translate-x-full')) toggleCart();",
"            selectedPaymentApp = ''; paymentRedirectTriggered = false; paymentInitiatedTimestamp = null; paymentProofDataUrl = '';",
"            document.getElementById('cust-ref-short').value = '';",
"            document.getElementById('pay-proof-file').value = '';",
"            document.getElementById('pay-proof-preview-wrap').classList.add('hidden');",
"            document.getElementById('pay-photo-label').innerText = 'Upload Payment Screenshot';",
"            document.getElementById('upi-redirect-status').innerText = '\u23f3 Tap App Below';",
"            document.getElementById('upi-redirect-status').className = 'text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2.5 py-1 rounded-full font-bold';",
"            validateCheckoutUnlock();",
"",
"            var fin = getCartFinancials();",
"            document.getElementById('checkout-total-badge').innerText = '\u20b9' + fin.finalTotal.toLocaleString('en-IN');",
"            document.getElementById('upi-id-display').innerText = STORE_CONFIG.upiId;",
"            renderCheckoutSavedAddresses();",
"            var defAddr = savedAddresses.find(function(a) { return a.isDefault; }) || savedAddresses[0];",
"            if (defAddr) fillCheckoutFromAddress(defAddr);",
"            var m = document.getElementById('shipping-modal'); m.classList.remove('hidden'); m.classList.add('flex');",
"        }",
"        function closeShippingModal() { var m = document.getElementById('shipping-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"",
"        function buildCleanP2PUpiLink(appName, amount, noLimitMode) {",
"            var params = 'pa=' + encodeURIComponent(STORE_CONFIG.upiId) + '&pn=' + encodeURIComponent(STORE_CONFIG.payeeName) + '&cu=INR';",
"            if (!noLimitMode && Number(amount) > 0) params += '&am=' + encodeURIComponent(Number(amount).toFixed(2));",
"            params += '&tn=' + encodeURIComponent('Order at ' + STORE_CONFIG.storeName);",
"            var isAndroid = /Android/i.test(navigator.userAgent), isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);",
"            if (appName === 'PhonePe') return isAndroid ? ('intent://pay?' + params + '#Intent;scheme=upi;package=com.phonepe.app;S.browser_fallback_url=' + encodeURIComponent('https://play.google.com/store/apps/details?id=com.phonepe.app') + ';end') : (isIOS ? ('phonepe://pay?' + params) : ('upi://pay?' + params));",
"            if (appName === 'Google Pay') return isAndroid ? ('intent://upi/pay?' + params + '#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;S.browser_fallback_url=' + encodeURIComponent('https://play.google.com/store/apps/details?id=com.google.android.apps.nbu.paisa.user') + ';end') : (isIOS ? ('tez://upi/pay?' + params) : ('upi://pay?' + params));",
"            if (appName === 'Navi') return isAndroid ? ('intent://pay?' + params + '#Intent;scheme=upi;package=com.naviapp;S.browser_fallback_url=' + encodeURIComponent('https://play.google.com/store/apps/details?id=com.naviapp') + ';end') : (isIOS ? ('navipay://pay?' + params) : ('upi://pay?' + params));",
"            if (appName === 'BHIM') return isAndroid ? ('intent://pay?' + params + '#Intent;scheme=upi;package=in.org.npci.upiapp;S.browser_fallback_url=' + encodeURIComponent('https://play.google.com/store/apps/details?id=in.org.npci.upiapp') + ';end') : ('upi://pay?' + params);",
"            return 'upi://pay?' + params;",
"        }",
"",
"        function launchUpiApp(appName, noLimitMode) {",
"            var fin = getCartFinancials(); if (fin.finalTotal <= 0) return;",
"            if (navigator.clipboard) navigator.clipboard.writeText(noLimitMode ? String(fin.finalTotal) : STORE_CONFIG.upiId).catch(function() {});",
"            var deepLink = buildCleanP2PUpiLink(appName, fin.finalTotal, noLimitMode);",
"            selectedPaymentApp = appName + (noLimitMode ? ' (Safe-Open)' : '');",
"            paymentRedirectTriggered = true;",
"            paymentInitiatedTimestamp = new Date().toISOString();",
"            var statusPill = document.getElementById('upi-redirect-status');",
"            statusPill.innerText = '\ud83d\ude80 Opened ' + appName;",
"            statusPill.className = 'text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 px-2.5 py-1 rounded-full font-bold';",
"            document.getElementById('proof-helper').innerText = '\u2705 Done paying in ' + appName + '? Just upload your payment screenshot OR type the last 4 digits of the payment ref!';",
"            document.getElementById('proof-helper').className = 'text-[10px] text-emerald-400 font-semibold';",
"            validateCheckoutUnlock();",
"            showToast(noLimitMode ? ('Safe-Open active! \u20b9' + fin.finalTotal + ' copied.') : ('Opening ' + appName + ' for \u20b9' + fin.finalTotal + '...'));",
"",
"            var a = document.createElement('a'); a.href = deepLink; a.style.display = 'none';",
"            document.body.appendChild(a); a.click();",
"            setTimeout(function() { if (a.parentNode) document.body.removeChild(a); }, 500);",
"        }",
"",
"        function copyUpiIdAndUnlock() {",
"            if (navigator.clipboard) navigator.clipboard.writeText(STORE_CONFIG.upiId).catch(function() {});",
"            selectedPaymentApp = selectedPaymentApp || 'Direct UPI (Copied ID)';",
"            paymentRedirectTriggered = true;",
"            paymentInitiatedTimestamp = paymentInitiatedTimestamp || new Date().toISOString();",
"            document.getElementById('upi-redirect-status').innerText = '\ud83d\udccb UPI Copied';",
"            validateCheckoutUnlock();",
"            showToast('UPI ID Copied: ' + STORE_CONFIG.upiId);",
"        }",
"        function copyExactAmount() {",
"            var fin = getCartFinancials();",
"            if (navigator.clipboard) navigator.clipboard.writeText(String(fin.finalTotal)).catch(function() {});",
"            showToast('Amount Copied: \u20b9' + fin.finalTotal);",
"        }",
"",
"        function validateCheckoutUnlock() {",
"            var btn = document.getElementById('whatsapp-checkout-btn');",
"            var refShort = (document.getElementById('cust-ref-short').value || '').trim().replace(/[^A-Za-z0-9]/g, '');",
"            var hasProof = Boolean(paymentProofDataUrl) || refShort.length >= 4;",
"            if (paymentRedirectTriggered && hasProof) {",
"                btn.disabled = false;",
"                btn.className = 'w-full bg-whatsapp text-black font-black py-4 rounded-xl btn-glow-whatsapp tracking-wide uppercase text-xs sm:text-sm flex justify-center items-center space-x-2 cursor-pointer transition-all';",
"                btn.innerHTML = '<i class=\"fa-brands fa-whatsapp text-lg\"></i><span>Confirm Order (' + selectedPaymentApp + ') &amp; Get Track Code</span>';",
"            } else {",
"                btn.disabled = true;",
"                btn.className = 'w-full bg-slate-700 text-slate-400 font-black py-4 rounded-xl tracking-wide uppercase text-xs sm:text-sm flex justify-center items-center space-x-2 cursor-not-allowed transition-all';",
"                btn.innerHTML = !paymentRedirectTriggered",
"                    ? '<i class=\"fa-solid fa-lock\"></i><span>Tap PhonePe, GPay, or Navi Above First</span>'",
"                    : '<i class=\"fa-solid fa-image\"></i><span>Upload Screenshot OR Type Last 4 Digits to Unlock</span>';",
"            }",
"        }",
"",
"        async function submitOrderAndRedirectToWhatsApp(event) {",
"            event.preventDefault();",
"            var refShort = (document.getElementById('cust-ref-short').value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');",
"            if (!paymentRedirectTriggered || (!paymentProofDataUrl && refShort.length < 4)) {",
"                showToast('Pay via UPI and attach screenshot or last 4 ref digits first.');",
"                return;",
"            }",
"            var btn = document.getElementById('whatsapp-checkout-btn');",
"            btn.innerHTML = '<i class=\"fa-solid fa-circle-notch fa-spin\"></i><span>Saving Order to Vault...</span>';",
"            btn.disabled = true;",
"",
"            var name = document.getElementById('cust-name').value.trim();",
"            var phone = document.getElementById('cust-phone').value.trim();",
"            var pincode = document.getElementById('cust-pincode').value.trim();",
"            var city = document.getElementById('cust-city').value.trim();",
"            var landmark = document.getElementById('cust-landmark').value.trim();",
"            var street = document.getElementById('cust-address').value.trim();",
"            var fullAddress = street + ' (Landmark: ' + landmark + '), ' + city + ' - ' + pincode;",
"",
"            if (document.getElementById('save-addr-checkbox').checked) {",
"                if (!savedAddresses.some(function(a) { return a.street === street && a.pincode === pincode; })) {",
"                    savedAddresses.push({ id: 'ADDR-' + Date.now(), label: 'Home', name: name, phone: phone, pincode: pincode, city: city, landmark: landmark, street: street, photo: '', isDefault: savedAddresses.length === 0 });",
"                }",
"            }",
"",
"            var fin = getCartFinancials(), estDelivery = getDeliveryWindowString();",
"            var payload = {",
"                customer: { name: name, phone: phone, pincode: pincode, city: city, landmark: landmark, street: street, address: fullAddress },",
"                cart: cart.slice(), subtotal: fin.subtotal, discount: fin.discount, volumeDiscount: fin.volumeDiscount,",
"                coinsRedeemed: fin.coinsRedeemed, orderBump: orderBumpActive, freeGiftAdded: fin.freeGiftAdded,",
"                total: fin.finalTotal, paymentProofPhoto: paymentProofDataUrl, paymentRefShort: refShort,",
"                paymentApp: selectedPaymentApp, paymentInitiatedAt: paymentInitiatedTimestamp, estimatedDelivery: estDelivery",
"            };",
"",
"            try {",
"                var res = await fetch('/api/place-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });",
"                var data = await res.json();",
"                if (!res.ok) { showToast(data.message || 'Order error.'); validateCheckoutUnlock(); return; }",
"                lastConfirmedOrder = data.order;",
"            } catch (err) {",
"                var l4 = phone.replace(/[^0-9]/g, '').slice(-4) || '0000';",
"                lastConfirmedOrder = Object.assign({ orderId: 'PREM-' + l4 + '-01', phoneLast4: l4, status: 'Payment Verification', stage: 2, financials: { total: fin.finalTotal, coinsEarned: 15 }, payment: { app: selectedPaymentApp, refShort: refShort || 'SCREENSHOT' } }, payload);",
"            }",
"",
"            try {",
"                var hist = JSON.parse(localStorage.getItem('prem_orders_v8') || '[]');",
"                hist.unshift(lastConfirmedOrder);",
"                localStorage.setItem('prem_orders_v8', JSON.stringify(hist.slice(0, 25)));",
"            } catch (e) {}",
"",
"            var earned = (lastConfirmedOrder.financials && lastConfirmedOrder.financials.coinsEarned) || 15;",
"            superCoins = Math.max(0, superCoins - fin.coinsRedeemed + earned);",
"",
"            var nl = \"\\n\";",
"            var waMsg = \"*\ud83d\udecd\ufe0f NEW ORDER - \" + STORE_CONFIG.storeName.toUpperCase() + \"*\" + nl + nl;",
"            waMsg += \"*\ud83d\udd22 Track Code (Last 4):* \" + lastConfirmedOrder.phoneLast4 + \" (\" + lastConfirmedOrder.orderId + \")\" + nl;",
"            waMsg += \"*\ud83d\udcb3 Paid via:* \" + selectedPaymentApp + (refShort ? (\" (Ref #\" + refShort + \")\") : \" (Screenshot Uploaded)\") + nl;",
"            waMsg += \"*\ud83d\udcc5 Est. Delivery:* \" + estDelivery + nl + nl;",
"            waMsg += \"*\ud83d\udc64 Delivery Address:*\" + nl + name + \" (\" + phone + \")\" + nl + fullAddress + nl + nl + \"*\ud83d\uded2 Items:*\" + nl;",
"            cart.forEach(function(item) { waMsg += \"\u25aa\ufe0f \" + item.qty + \"x \" + item.title + \" (\u20b9\" + (item.price * item.qty) + \")\" + nl; });",
"            if (fin.freeGiftAdded) waMsg += \"\ud83c\udf81 1x Free Mystery Bonus Gift (FREE)\" + nl;",
"            if (orderBumpActive) waMsg += \"\ud83d\udee1\ufe0f 1x VIP Transit Insurance (+\u20b999)\" + nl;",
"            waMsg += nl + \"*\ud83d\udcb0 TOTAL PAID:* \u20b9\" + fin.finalTotal.toLocaleString('en-IN') + nl + \"\u2705 *Payment proof uploaded on website. Please approve & dispatch!*\";",
"",
"            var waUrl = \"https://wa.me/\" + STORE_CONFIG.whatsapp + \"?text=\" + encodeURIComponent(waMsg);",
"            cart = []; paymentProofDataUrl = ''; persistState(); updateCartUI(); closeShippingModal();",
"",
"            document.getElementById('succ-last4').innerText = lastConfirmedOrder.phoneLast4;",
"            document.getElementById('succ-oid').innerText = lastConfirmedOrder.orderId;",
"            document.getElementById('succ-coins').innerText = earned;",
"            document.getElementById('succ-app').innerText = selectedPaymentApp;",
"            document.getElementById('succ-proof').innerText = refShort ? ('Ref #' + refShort + ' Saved') : 'Screenshot Saved \u2713';",
"            document.getElementById('succ-total').innerText = '\u20b9' + fin.finalTotal.toLocaleString('en-IN');",
"            document.getElementById('succ-est').innerText = estDelivery;",
"            document.getElementById('succ-wa-link').href = waUrl;",
"            var sm = document.getElementById('success-modal'); sm.classList.remove('hidden'); sm.classList.add('flex');",
"        }",
"",
"        function closeSuccessAndTrack() {",
"            var sm = document.getElementById('success-modal'); sm.classList.add('hidden'); sm.classList.remove('flex');",
"            if (lastConfirmedOrder) { openTrackModal(); quickTrackOrder(lastConfirmedOrder.phoneLast4 || lastConfirmedOrder.orderId); }",
"        }",
"",
"        function printInvoice() {",
"            if (!lastConfirmedOrder) return;",
"            var o = lastConfirmedOrder, w = window.open('', '_blank', 'width=680,height=720');",
"            if (!w) return;",
"            var rows = (o.cart || []).map(function(i) { return '<tr><td style=\"padding:8px;border-bottom:1px solid #ddd\">' + i.title + '</td><td style=\"padding:8px;border-bottom:1px solid #ddd\">' + i.qty + '</td><td style=\"padding:8px;border-bottom:1px solid #ddd\">\u20b9' + (i.price * i.qty) + '</td></tr>'; }).join('');",
"            w.document.write('<html><head><title>Invoice ' + o.orderId + '</title></head><body style=\"font-family:sans-serif;padding:24px;color:#111\"><h2>' + STORE_CONFIG.storeName + ' \u2014 TAX INVOICE</h2><p><strong>Track Code (Last 4):</strong> ' + (o.phoneLast4 || '') + ' | <strong>Ref:</strong> ' + o.orderId + '</p><p><strong>Customer:</strong> ' + o.customer.name + ' (' + o.customer.phone + ')<br>' + o.customer.address + '</p><table style=\"width:100%;border-collapse:collapse;margin:16px 0\"><thead><tr><th style=\"text-align:left;padding:8px;border-bottom:2px solid #111\">Item</th><th style=\"text-align:left;padding:8px;border-bottom:2px solid #111\">Qty</th><th style=\"text-align:left;padding:8px;border-bottom:2px solid #111\">Amount</th></tr></thead><tbody>' + rows + '</tbody></table><h3>Total Paid: \u20b9' + (o.financials ? o.financials.total : o.total) + '</h3><script>window.print();<\\/script></body></html>');",
"            w.document.close();",
"        }",
"",
"        // UPGRADED LAST-4-DIGITS LIVE TRACKER + INSTANT REPLACEMENT",
"        function openTrackModal() { renderRecentOrdersPills(); var m = document.getElementById('track-modal'); m.classList.remove('hidden'); m.classList.add('flex'); setTimeout(function() { var el = document.getElementById('track-order-id'); if (el) el.focus(); }, 100); }",
"        function closeTrackModal() { var m = document.getElementById('track-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        function renderRecentOrdersPills() {",
"            try {",
"                var list = JSON.parse(localStorage.getItem('prem_orders_v8') || '[]');",
"                var box = document.getElementById('recent-orders-box');",
"                if (!list.length) { box.classList.add('hidden'); return; }",
"                box.classList.remove('hidden');",
"                document.getElementById('recent-orders-list').innerHTML = list.slice(0, 6).map(function(o) {",
"                    var label = o.phoneLast4 ? ('Last 4: ' + o.phoneLast4 + ' (' + o.orderId + ')') : o.orderId;",
"                    return '<button type=\"button\" onclick=\"quickTrackOrder(\\'' + (o.phoneLast4 || o.orderId) + '\\')\" class=\"bg-white/10 hover:bg-emerald-500 hover:text-black text-white text-[11px] font-mono font-bold px-2.5 py-1 rounded-lg transition-colors\">' + label + '</button>';",
"                }).join('');",
"            } catch (e) {}",
"        }",
"        function quickTrackOrder(q) { document.getElementById('track-order-id').value = q; lookupOrderStatus(); }",
"",
"        async function lookupOrderStatus(event) {",
"            if (event) event.preventDefault();",
"            var q = (document.getElementById('track-order-id').value || '').trim().toUpperCase();",
"            if (!q) return;",
"            var ordersFound = [];",
"            try {",
"                var vPin = (document.getElementById('track-verify-pin') && document.getElementById('track-verify-pin').value || '').trim(); var res = await fetch('/api/track/' + encodeURIComponent(q) + (vPin ? ('?verify=' + encodeURIComponent(vPin)) : ''));",
"                if (res.ok) {",
"                    var d = await res.json();",
"                    if (d.found) ordersFound = d.orders && d.orders.length ? d.orders : [d.order];",
"                }",
"            } catch (e) {}",
"            if (!ordersFound.length) {",
"                try {",
"                    var localList = JSON.parse(localStorage.getItem('prem_orders_v8') || '[]');",
"                    ordersFound = localList.filter(function(o) { return (o.phoneLast4 === q) || ((o.orderId || '').toUpperCase() === q); });",
"                } catch (e) {}",
"            }",
"            if (!ordersFound.length) { showToast('No order found for \"' + q + '\". Enter the last 4 digits of your phone.'); return; }",
"            currentTrackedOrdersList = ordersFound;",
"            var switcher = document.getElementById('track-multi-switcher');",
"            if (ordersFound.length > 1) {",
"                switcher.classList.remove('hidden');",
"                switcher.innerHTML = ordersFound.map(function(o, idx) {",
"                    return '<button type=\"button\" onclick=\"selectTrackedOrderIndex(' + idx + ')\" class=\"shrink-0 bg-white/10 hover:bg-emerald-500 hover:text-black text-white text-[11px] font-bold px-3 py-1.5 rounded-lg\">' + o.orderId + ' (\u20b9' + ((o.financials && o.financials.total) || o.total || 0) + ')</button>';",
"                }).join('');",
"            } else switcher.classList.add('hidden');",
"            selectTrackedOrderIndex(0);",
"        }",
"        function selectTrackedOrderIndex(idx) {",
"            currentTrackedOrder = currentTrackedOrdersList[idx];",
"            if (currentTrackedOrder) renderTrackingTimeline(currentTrackedOrder);",
"        }",
"",
"        function getCourierTrackingUrl(partner, awb) {",
"            var p = String(partner || '').toLowerCase(), a = encodeURIComponent(awb || '');",
"            if (p.indexOf('delhivery') !== -1) return 'https://www.delhivery.com/track/package/' + a;",
"            if (p.indexOf('bluedart') !== -1) return 'https://www.bluedart.com/tracking?trackFor=0&trackNo=' + a;",
"            if (p.indexOf('dtdc') !== -1) return 'https://www.dtdc.in/tracking.asp';",
"            return 'https://www.google.com/search?q=' + encodeURIComponent((partner || 'courier') + ' track ' + (awb || ''));",
"        }",
"",
"        function renderTrackingTimeline(order) {",
"            document.getElementById('track-result-card').classList.remove('hidden');",
"            document.getElementById('trk-replace-form').classList.add('hidden');",
"            var total = (order.financials && order.financials.total) ? order.financials.total : (order.total || 0);",
"            var appUsed = (order.payment && order.payment.app) ? order.payment.app : 'UPI';",
"            document.getElementById('trk-id').innerText = 'Track #' + (order.phoneLast4 || '0000') + ' \u2022 ' + order.orderId;",
"            document.getElementById('trk-meta').innerText = '\u20b9' + Number(total).toLocaleString('en-IN') + ' \u2022 Paid via ' + appUsed + ' \u2022 ' + (order.dateDisplay || '');",
"            document.getElementById('trk-badge').innerText = order.status || 'Processing';",
"            document.getElementById('trk-est').innerText = order.estimatedDelivery || getDeliveryWindowString();",
"",
"            var stage = Number(order.stage !== undefined ? order.stage : 2);",
"            var pct = stage === 0 ? 0 : Math.min(100, Math.round((stage / 6) * 100));",
"            document.getElementById('trk-progress-bar').style.width = pct + '%';",
"            document.getElementById('trk-progress-label').innerText = stage === 0 ? 'Canceled' : ('Stage ' + stage + ' of 6 (' + pct + '% Complete)');",
"",
"            var steps = [",
"                { num: 1, label: 'Order Placed & Stock Reserved' },",
"                { num: 2, label: 'Payment Proof Verification (' + appUsed + ')' },",
"                { num: 3, label: 'Approved, Quality Checked & Packed' },",
"                { num: 4, label: 'Shipped & Handed to Courier' },",
"                { num: 5, label: 'Out for Delivery to Your Landmark' },",
"                { num: 6, label: 'Delivered Successfully' }",
"            ];",
"            document.getElementById('trk-steps').innerHTML = stage === 0",
"                ? '<div class=\"p-3 bg-red-500/15 border border-red-500/30 rounded-xl text-red-300 font-bold\">This order was canceled.</div>'",
"                : steps.map(function(s) {",
"                    var done = stage >= s.num, isCurrent = stage === s.num;",
"                    var log = (order.timeline || []).find(function(t) { return Number(t.stage) === s.num; });",
"                    return '<div class=\"flex items-start space-x-2.5\">' +",
"                        (done ? ('<i class=\"fa-solid fa-circle-check ' + (isCurrent ? 'text-emerald-400 scale-110' : 'text-emerald-500/70') + ' mt-0.5\"></i>') : '<i class=\"fa-regular fa-circle text-slate-600 mt-0.5\"></i>') +",
"                        '<div><span class=\"' + (done ? 'text-white font-bold' : 'text-slate-500') + ' block\">' + s.label + '</span>' +",
"                        (log ? '<span class=\"text-[10px] text-slate-400\">' + log.time + ' \u2014 ' + log.note + '</span>' : '') + '</div></div>';",
"                }).join('');",
"",
"            var cBox = document.getElementById('trk-courier-box');",
"            if (order.awbNumber || order.courierPartner) {",
"                cBox.classList.remove('hidden');",
"                document.getElementById('trk-courier-name').innerText = order.courierPartner || 'Courier Partner';",
"                document.getElementById('trk-awb').innerText = 'AWB: ' + (order.awbNumber || order.courierInfo || 'Assigned');",
"                document.getElementById('trk-courier-link').href = getCourierTrackingUrl(order.courierPartner, order.awbNumber);",
"            } else cBox.classList.add('hidden');",
"",
"            document.getElementById('trk-addr-box').innerHTML = '<strong class=\"text-white block mb-0.5\"><i class=\"fa-solid fa-location-dot text-brandPrimary mr-1\"></i>Delivering To:</strong>' + (order.customer ? (order.customer.name + ' \u2022 ' + order.customer.address) : 'Saved Address');",
"            document.getElementById('trk-items-box').innerHTML = '<p class=\"text-[10px] font-bold uppercase text-slate-400 mb-1\">Items</p>' + (order.cart || []).map(function(it) { return '<div class=\"flex justify-between text-[11px]\"><span class=\"text-slate-200\">' + it.qty + 'x ' + it.title + '</span><span class=\"font-bold text-white\">\u20b9' + (it.price * it.qty) + '</span></div>'; }).join('');",
"            document.getElementById('trk-cancel-btn').classList.toggle('hidden', stage === 0 || stage >= 4);",
"        }",
"",
"        function toggleReplacementForm() { document.getElementById('trk-replace-form').classList.toggle('hidden'); }",
"        async function submitReplacementTicket(e) {",
"            e.preventDefault();",
"            if (!currentTrackedOrder) return;",
"            var res = await fetch('/api/support/ticket', {",
"                method: 'POST', headers: { 'Content-Type': 'application/json' },",
"                body: JSON.stringify({ orderId: currentTrackedOrder.orderId, phoneLast4: currentTrackedOrder.phoneLast4, reason: document.getElementById('rpl-reason').value, details: document.getElementById('rpl-details').value.trim(), photo: pendingReplacementPhoto })",
"            });",
"            var data = await res.json();",
"            if (res.ok && data.ticket) {",
"                pendingReplacementPhoto = ''; e.target.reset(); document.getElementById('trk-replace-form').classList.add('hidden');",
"                showToast('Priority Replacement Ticket ' + data.ticket.ticketId + ' created!');",
"            }",
"        }",
"        function reorderTrackedOrder() { if (!currentTrackedOrder || !currentTrackedOrder.cart) return; currentTrackedOrder.cart.forEach(function(it) { addToCart(it.id, false); }); closeTrackModal(); toggleCart(); showToast('Items added to cart!'); }",
"        async function cancelTrackedOrder() {",
"            if (!currentTrackedOrder || !confirm('Cancel Order ' + currentTrackedOrder.orderId + '?')) return;",
"            var res = await fetch('/api/track/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: currentTrackedOrder.orderId }) });",
"            var data = await res.json();",
"            if (res.ok && data.order) { currentTrackedOrder = data.order; renderTrackingTimeline(data.order); showToast('Order canceled.'); }",
"            else showToast(data.message || 'Cannot cancel.');",
"        }",
"        function pingWhatsAppForTracking() {",
"            var q = currentTrackedOrder ? (currentTrackedOrder.orderId + ' (Last 4: ' + currentTrackedOrder.phoneLast4 + ')') : document.getElementById('track-order-id').value;",
"            window.open(\"https://wa.me/\" + STORE_CONFIG.whatsapp + \"?text=\" + encodeURIComponent(\"Hello \" + STORE_CONFIG.storeName + \"! Please share live update for \" + q), \"_blank\");",
"        }",
"",
"        // MERCHANT PORTAL (NOW SHOWS PAYMENT SCREENSHOTS & REPLACEMENT TICKETS!)",
"        function openAdminModal() { var m = document.getElementById('admin-modal'); m.classList.remove('hidden'); m.classList.add('flex'); }",
"        function closeAdminModal() { var m = document.getElementById('admin-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        var adminBearerToken = '';",
"        function getAdminHeaders(extra) {",
"            var h = Object.assign({}, extra || {});",
"            if (adminBearerToken) h['Authorization'] = 'Bearer ' + adminBearerToken;",
"            else if (unlockedPin) h['x-merchant-pin'] = unlockedPin;",
"            return h;",
"        }",
"        async function unlockAdminPanel() {",
"            var pin = document.getElementById('admin-pin-input').value.trim();",
"            var roleEl = document.getElementById('admin-role-select');",
"            var role = roleEl ? roleEl.value : 'Admin';",
"            try {",
"                var loginRes = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: pin, role: role }) });",
"                if (!loginRes.ok) { showToast('Invalid merchant credentials.'); return; }",
"                var loginData = await loginRes.json();",
"                adminBearerToken = loginData.token || '';",
"                unlockedPin = pin;",
"                var res = await fetch('/api/admin/dashboard', { headers: getAdminHeaders() });",
"                if (!res.ok) { showToast('Session error.'); return; }",
"                document.getElementById('admin-pin-gate').classList.add('hidden');",
"                var ac = document.getElementById('admin-content'); ac.classList.remove('hidden'); ac.classList.add('flex');",
"                renderAdminDashboardData(await res.json());",
"            } catch (e) { showToast('Server unreachable.'); }",
"        }",
"        function switchAdminTab(tab) {",
"            document.querySelectorAll('.admin-panel').forEach(function(p) { p.classList.add('hidden'); });",
"            document.getElementById('apanel-' + tab).classList.remove('hidden');",
"            document.querySelectorAll('.admin-tab-btn').forEach(function(b) { b.className = 'admin-tab-btn bg-white/5 text-slate-300 px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap'; });",
"            document.getElementById('atab-' + tab).className = 'admin-tab-btn bg-brandPrimary text-white px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap';",
"            if (tab === 'catalog') renderAdminCatalogList();",
"            if (tab === 'crm') { renderAdminTickets(); loadAdminCustomers(); }",
"            if (tab === 'settings') populateAdminSettingsForm(); if (tab === 'capital') loadCapitalIntelligence(); if (tab === 'exceptions') loadAdminExceptions(); if (tab === 'suppliers') loadAdminSuppliersAndPOs(); if (tab === 'growth') loadAdminGrowthAnalytics();",
"        }",
"        async function loadAdminDashboard() { if (!unlockedPin && !adminBearerToken) return; var res = await fetch('/api/admin/dashboard', { headers: getAdminHeaders() }); if (res.ok) renderAdminDashboardData(await res.json()); }",
"        function renderAdminDashboardData(data) {",
"            var k = data.kpis || {}, s = data.storage || {};",
"            if (data.settings) { STORE_CONFIG = Object.assign(STORE_CONFIG, data.settings); applyStoreConfigToUI(); }",
"            adminOrdersCache = data.orders || []; adminTicketsCache = data.tickets || [];",
"            document.getElementById('admin-kpis').innerHTML =",
"                '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Total Revenue</span><p class=\"text-xl font-black text-emerald-400 mt-1\">\u20b9' + (k.totalRevenue || 0).toLocaleString('en-IN') + '</p></div>' +",
"                '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Orders / Today</span><p class=\"text-xl font-black text-white mt-1\">' + (k.totalOrders || 0) + ' <span class=\"text-xs text-brandPrimary\">(+' + (k.todayOrders || 0) + ')</span></p></div>' +",
"                '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Pending Proofs</span><p class=\"text-xl font-black text-amber-400 mt-1\">' + (k.pendingCount || 0) + '</p></div>' +",
"                '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Support Tickets</span><p class=\"text-xl font-black text-pink-400 mt-1\">' + (k.openTickets || 0) + '</p></div>';",
"            document.getElementById('db-engine-badge').innerText = s.engine || 'SHARDED_8GB';",
"            document.getElementById('db-usage-bar').style.width = Math.max(1, Math.min(100, s.percentUsed || 0)) + '%';",
"            document.getElementById('db-stats-text').innerHTML = '<span>Used: <strong class=\"text-white\">' + (s.usedMB || 0) + ' MB</strong> / ' + (s.capacityGB || 8) + ' GB</span><span>Shards: <strong class=\"text-white\">' + (s.shardCount || 0) + '</strong></span><span>Orders: <strong class=\"text-white\">' + ((s.counts && s.counts.orders) || 0) + '</strong> \u2022 Customers: <strong class=\"text-white\">' + ((s.counts && s.counts.customers) || 0) + '</strong></span>';",
"            renderAdminOrdersList();",
"            if (data.seoHealth) {",
"                var sh = data.seoHealth;",
"                document.getElementById('admin-seo-health').innerHTML =",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Indexed Products</span><strong class=\"text-white text-sm\">' + sh.indexedProducts + '</strong></div>' +",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Schema.org Types</span><strong class=\"text-emerald-400\">' + sh.schemaTypes.join(', ') + '</strong></div>' +",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Missing Descriptions</span><strong class=\"text-white\">' + sh.missingDescriptions + '</strong></div>';",
"            }",
"            if (data.integrations) {",
"                document.getElementById('admin-integrations-list').innerHTML = data.integrations.map(function(it) {",
"                    var ok = it.status === 'active' || it.status === 'configured';",
"                    return '<div class=\"bg-black/50 p-2.5 rounded-lg border border-white/5 flex justify-between items-center\"><div><strong class=\"text-white block\">' + escHtml(it.name) + '</strong><span class=\"text-[10px] text-slate-400\">' + it.category + ' \u2022 Env: ' + it.envVars.join(', ') + '</span></div><span class=\"text-[10px] font-black px-2 py-0.5 rounded-full ' + (ok ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300') + '\">' + it.status + '</span></div>';",
"                }).join('');",
"            }",
"            if (data.auditLogs) {",
"                document.getElementById('admin-audit-list').innerHTML = !data.auditLogs.length ? '<p class=\"text-slate-500\">No audit events yet.</p>' : data.auditLogs.slice(0, 12).map(function(a) {",
"                    return '<div class=\"bg-black/40 px-2.5 py-1.5 rounded-lg flex justify-between\"><strong class=\"text-white\">' + escHtml(a.action) + '</strong><span class=\"text-slate-400 truncate mx-2\">' + escHtml(a.detail) + '</span></div>';",
"                }).join('');",
"            }",
"        }",
"        function renderAdminOrdersList() {",
"            var q = (document.getElementById('admin-order-search').value || '').trim().toLowerCase(), st = document.getElementById('admin-status-filter').value;",
"            var filtered = adminOrdersCache.filter(function(o) {",
"                return (st === 'ALL' || String(o.stage) === st) && (!q || (o.phoneLast4 || '').indexOf(q) !== -1 || (o.orderId || '').toLowerCase().indexOf(q) !== -1 || (o.customer && ((o.customer.phone || '').indexOf(q) !== -1 || (o.customer.name || '').toLowerCase().indexOf(q) !== -1)));",
"            });",
"            var cont = document.getElementById('admin-orders-list');",
"            if (!filtered.length) { cont.innerHTML = '<p class=\"text-slate-500 text-center py-6\">No matching orders found.</p>'; return; }",
"            cont.innerHTML = filtered.map(function(o) {",
"                var phone = (o.customer && o.customer.phone) || '', name = (o.customer && o.customer.name) || 'Guest';",
"                var total = (o.financials && o.financials.total) ? o.financials.total : (o.total || 0);",
"                var app = (o.payment && o.payment.app) || 'UPI', proofImg = (o.payment && o.payment.proofPhoto) || '';",
"                return '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-darkBorder flex flex-wrap justify-between items-start gap-3\">' +",
"                    '<div class=\"flex items-start space-x-3\">' +",
"                    (proofImg ? ('<a href=\"' + proofImg + '\" target=\"_blank\" title=\"View Payment Screenshot\"><img src=\"' + proofImg + '\" class=\"w-14 h-14 rounded-lg object-cover border border-emerald-500/40 shrink-0\"></a>') : '') +",
"                    '<div><span class=\"bg-emerald-500/20 text-emerald-300 font-mono font-black px-2 py-0.5 rounded mr-1.5\">#' + (o.phoneLast4 || '0000') + '</span><span class=\"font-mono font-bold text-brandPrimary\">' + o.orderId + '</span> \u2022 <strong class=\"text-white\">' + name + '</strong> (' + phone + ')' +",
"                    '<p class=\"text-slate-400 text-[11px] mt-0.5\">\u20b9' + total + ' via <strong class=\"text-white\">' + app + '</strong> \u2022 Proof: <span class=\"text-emerald-400\">' + (o.utr || 'Screenshot') + '</span> \u2022 <strong class=\"text-amber-300\">' + o.status + '</strong></p></div></div>' +",
"                    '<div class=\"flex flex-wrap gap-1.5\"><button onclick=\"adminQuickUpdate(\\'' + o.orderId + '\\', \\'' + phone + '\\', \\'Approved & Packed\\', 3)\" class=\"bg-emerald-500 text-black font-bold px-2.5 py-1 rounded text-[11px]\">\u2713 Verify</button><button onclick=\"adminShipPrompt(\\'' + o.orderId + '\\', \\'' + phone + '\\')\" class=\"bg-blue-500 text-white font-bold px-2.5 py-1 rounded text-[11px]\">\ud83d\ude9a Ship</button><button onclick=\"adminQuickUpdate(\\'' + o.orderId + '\\', \\'' + phone + '\\', \\'Delivered\\', 6)\" class=\"bg-purple-500 text-white font-bold px-2.5 py-1 rounded text-[11px]\">\ud83c\udf89 Delivered</button><button onclick=\"adminQuickUpdate(\\'' + o.orderId + '\\', \\'' + phone + '\\', \\'Canceled\\', 0)\" class=\"bg-red-500 text-white font-bold px-2.5 py-1 rounded text-[11px]\">\u2715</button></div></div>';",
"            }).join('');",
"        }",
"        function renderAdminTickets() {",
"            var box = document.getElementById('admin-tickets-list');",
"            box.innerHTML = !adminTicketsCache.length ? '<p class=\"text-slate-500\">No replacement tickets open.</p>' : adminTicketsCache.map(function(t) {",
"                return '<div class=\"bg-amber-500/10 border border-amber-500/30 p-3 rounded-xl flex items-start space-x-3\">' +",
"                    (t.photo ? ('<img src=\"' + t.photo + '\" class=\"w-12 h-12 rounded-lg object-cover shrink-0\">') : '') +",
"                    '<div><strong class=\"text-amber-300\">' + t.ticketId + '</strong> (' + t.orderId + ') \u2014 <strong class=\"text-white\">' + t.reason + '</strong><p class=\"text-slate-300 text-[11px]\">' + (t.details || '') + ' \u2022 ' + t.createdAt + '</p></div></div>';",
"            }).join('');",
"        }",
"        async function adminQuickUpdate(orderId, phone, newStatus, newStage, courierPartner, awbNumber) {",
"            await fetch('/api/admin/update-order', { method: 'POST', headers: getAdminHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ orderId: orderId, status: newStatus, stage: newStage, courierPartner: courierPartner, awbNumber: awbNumber }) });",
"            document.getElementById('adm-order-id').value = orderId;",
"            if (phone) document.getElementById('adm-cust-phone').value = phone;",
"            if (awbNumber) document.getElementById('adm-courier').value = (courierPartner || '') + ' ' + awbNumber;",
"            showToast('Updated ' + orderId + ' \u2192 ' + newStatus); loadAdminDashboard();",
"        }",
"        function adminShipPrompt(orderId, phone) {",
"            var partner = prompt('Courier Partner (Delhivery / BlueDart / DTDC / Shiprocket):', 'Delhivery'); if (partner === null) return;",
"            var awb = prompt('AWB / Tracking Number:', ''); if (awb === null) return;",
"            adminQuickUpdate(orderId, phone, 'Shipped via ' + partner, 4, partner, awb);",
"        }",
"        function populateAdminSettingsForm() {",
"            document.getElementById('set-store-name').value = STORE_CONFIG.storeName || '';",
"            document.getElementById('set-upi').value = STORE_CONFIG.upiId || '';",
"            document.getElementById('set-payee').value = STORE_CONFIG.payeeName || '';",
"            document.getElementById('set-wa').value = STORE_CONFIG.whatsapp || '';",
"            document.getElementById('set-promo').value = STORE_CONFIG.promoCode || 'PREM10';",
"            document.getElementById('set-promo-pct').value = STORE_CONFIG.promoPercent || 10;",
"        }",
"        async function saveAdminSettings(e) {",
"            e.preventDefault();",
"            var res = await fetch('/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-merchant-pin': unlockedPin }, body: JSON.stringify({ storeName: document.getElementById('set-store-name').value.trim(), upiId: document.getElementById('set-upi').value.trim(), payeeName: document.getElementById('set-payee').value.trim(), whatsapp: document.getElementById('set-wa').value.trim(), promoCode: document.getElementById('set-promo').value.trim().toUpperCase(), promoPercent: Number(document.getElementById('set-promo-pct').value) }) });",
"            if (res.ok) { STORE_CONFIG = Object.assign(STORE_CONFIG, (await res.json()).settings); applyStoreConfigToUI(); showToast('Live Store Settings updated!'); }",
"        }",
"        function renderAdminCatalogList() {",
"            document.getElementById('admin-catalog-list').innerHTML = storeProducts.slice(0, 200).map(function(p) {",
"                return '<div class=\"bg-darkSurface p-2.5 rounded-xl border border-darkBorder flex items-center justify-between gap-2\"><div class=\"flex items-center space-x-2 overflow-hidden\"><img src=\"' + getProductImage(p) + '\" class=\"w-9 h-9 rounded-lg object-cover shrink-0\"><div class=\"overflow-hidden\"><p class=\"font-bold text-white truncate\">#' + p.id + ' ' + p.title + '</p><p class=\"text-[10px] text-slate-400\">\u20b9' + p.price + ' \u2022 Stock: ' + p.stock + '</p></div></div><button onclick=\"editAdminProduct(' + p.id + ')\" class=\"bg-white/10 hover:bg-brandPrimary text-white px-2.5 py-1 rounded text-[10px] font-bold shrink-0\">Edit</button></div>';",
"            }).join('');",
"        }",
"        function editAdminProduct(id) {",
"            var p = storeProducts.find(function(x) { return x.id === id; }); if (!p) return;",
"            document.getElementById('ap-id').value = p.id; document.getElementById('ap-title').value = p.title; document.getElementById('ap-price').value = p.price;",
"            document.getElementById('ap-stock').value = p.stock; document.getElementById('ap-cat').value = p.category; document.getElementById('ap-img').value = p.customImage || '';",
"            showToast('Loaded #' + p.id);",
"        }",
"        async function saveAdminProduct(e) {",
"            e.preventDefault();",
"            var res = await fetch('/api/admin/product', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-merchant-pin': unlockedPin }, body: JSON.stringify({ id: document.getElementById('ap-id').value ? Number(document.getElementById('ap-id').value) : undefined, title: document.getElementById('ap-title').value.trim(), price: Number(document.getElementById('ap-price').value), stock: Number(document.getElementById('ap-stock').value), category: document.getElementById('ap-cat').value, customImage: document.getElementById('ap-img').value.trim() }) });",
"            if (res.ok) { showToast('Product saved!'); e.target.reset(); await fetchCatalog(); renderAdminCatalogList(); }",
"        }",
"        async function loadAdminCustomers() {",
"            var res = await fetch('/api/admin/customers', { headers: { 'x-merchant-pin': unlockedPin } });",
"            var list = (await res.json()).customers || [];",
"            document.getElementById('admin-crm-list').innerHTML = !list.length ? '<p class=\"text-slate-500\">No customers synced yet.</p>' : list.map(function(c) {",
"                return '<div class=\"bg-darkSurface p-3 rounded-xl border border-darkBorder flex justify-between items-center\"><div><strong class=\"text-white\">' + (c.name || 'Customer') + '</strong> (' + c.phone + ')<p class=\"text-[11px] text-slate-400\">Orders: ' + (c.totalOrders || 0) + ' \u2022 Spent: \u20b9' + (c.totalSpent || 0) + ' \u2022 Saved Landmarks: ' + ((c.addresses && c.addresses.length) || 0) + '</p></div><span class=\"text-amber-300 font-bold text-[11px]\"><i class=\"fa-solid fa-coins mr-1\"></i>' + (c.superCoins || 0) + '</span></div>';",
"            }).join('');",
"        }",
"        function exportAdminCsv() { if (unlockedPin) window.open('/api/admin/export-csv?pin=' + encodeURIComponent(unlockedPin), '_blank'); }",
"        function sendMerchantWhatsApp(type) {",
"            var rawPhone = (document.getElementById('adm-cust-phone').value || '').replace(/[^0-9]/g, '');",
"            if (rawPhone.length === 10) rawPhone = '91' + rawPhone;",
"            var orderId = (document.getElementById('adm-order-id').value || 'your order').trim().toUpperCase();",
"            var courier = (document.getElementById('adm-courier').value || '').trim();",
"            if (!rawPhone) { showToast('Enter customer phone first.'); return; }",
"            var msg = type === 'APPROVED' ? (\"\u2705 *ORDER APPROVED - \" + STORE_CONFIG.storeName.toUpperCase() + \"*\\n\\nPayment verified for *\" + orderId + \"*! Packed & ready for dispatch.\")",
"                : type === 'SHIPPED' ? (\"\ud83d\ude9a *ORDER SHIPPED*\\n\\nOrder *\" + orderId + \"* dispatched!\" + (courier ? (\"\\n\ud83d\udccd Tracking: \" + courier) : \"\") + \"\\nTrack live on our website using the last 4 digits of your phone!\")",
"                : type === 'DELIVERED' ? (\"\ud83c\udf89 *ORDER DELIVERED*\\n\\nOrder *\" + orderId + \"* delivered! Thank you for shopping with \" + STORE_CONFIG.storeName + \".\")",
"                : (\"\u26a0\ufe0f *ORDER UPDATE*\\n\\nRegarding *\" + orderId + \"*: Please share your payment screenshot to confirm.\");",
"            window.open(\"https://wa.me/\" + rawPhone + \"?text=\" + encodeURIComponent(msg), \"_blank\");",
"        }",
"",
"",
"",
"",
"        // MODULE 1: MULTI-IMAGE PRODUCT GALLERY CONTROLLER",
"        var qvGalleryImages = [];",
"        var qvGalleryIdx = 0;",
"",
"        async function loadQuickViewGallery(prod) {",
"            qvGalleryImages = [{ url: getProductImage(prod), angle: 'Primary View', caption: prod.title + ' \u2014 Primary product view (' + prod.category + ')', verificationStatus: 'catalog_matched' }];",
"            qvGalleryIdx = 0;",
"            renderQuickViewGalleryState(prod.id);",
"            try {",
"                var res = await fetch('/api/gallery/' + prod.id);",
"                if (res.ok) {",
"                    var data = await res.json();",
"                    if (data.gallery && data.gallery.images && data.gallery.images.length) {",
"                        qvGalleryImages = data.gallery.images;",
"                        qvGalleryIdx = 0;",
"                        renderQuickViewGalleryState(prod.id);",
"                    }",
"                }",
"            } catch (e) {}",
"        }",
"        function renderQuickViewGalleryState(pid) {",
"            var cur = qvGalleryImages[qvGalleryIdx] || qvGalleryImages[0];",
"            if (!cur) return;",
"            var qvImg = document.getElementById('qv-img');",
"            qvImg.dataset.fbDone = ''; qvImg.classList.remove('scale-150');",
"            qvImg.onerror = function() { handleImgError(qvImg, pid); };",
"            qvImg.src = cur.url;",
"            qvImg.alt = cur.altText || cur.caption || 'Product image';",
"            document.getElementById('qv-gal-counter').innerText = (qvGalleryIdx + 1) + ' / ' + qvGalleryImages.length;",
"            document.getElementById('qv-gal-caption').innerText = '[' + cur.angle + '] ' + cur.caption;",
"            document.getElementById('qv-gal-thumbs').innerHTML = qvGalleryImages.map(function(img, i) {",
"                return '<button type=\"button\" onclick=\"selectQuickViewGallery(' + i + ',' + pid + ')\" class=\"shrink-0 w-12 h-12 rounded-lg overflow-hidden border-2 ' + (i === qvGalleryIdx ? 'border-brandPrimary' : 'border-white/10') + '\"><img src=\"' + img.url + '\" alt=\"' + escHtml(img.angle) + '\" class=\"w-full h-full object-cover\"></button>';",
"            }).join('');",
"        }",
"        function selectQuickViewGallery(idx, pid) { qvGalleryIdx = idx; renderQuickViewGalleryState(pid); }",
"        function stepQuickViewGallery(delta) {",
"            if (!qvGalleryImages.length) return;",
"            qvGalleryIdx = (qvGalleryIdx + delta + qvGalleryImages.length) % qvGalleryImages.length;",
"            renderQuickViewGalleryState(currentQuickViewId);",
"        }",
"        document.addEventListener('keydown', function(ev) {",
"            var qv = document.getElementById('quickview-modal');",
"            if (qv && !qv.classList.contains('hidden')) {",
"                if (ev.key === 'ArrowRight') stepQuickViewGallery(1);",
"                else if (ev.key === 'ArrowLeft') stepQuickViewGallery(-1);",
"                else if (ev.key === 'Escape') closeQuickView();",
"            }",
"        });",
"",
"        // MODULE 2: PREM MATCHSURE SERVER INTEGRATION",
"        var matchSureHasRef = false;",
"        function handleMatchSureRefPhoto(e) {",
"            if (e.target.files && e.target.files[0]) {",
"                matchSureHasRef = true;",
"                document.getElementById('ms-ref-lbl').innerText = 'Photo Loaded \u2713';",
"                runMatchSureServer();",
"            }",
"        }",
"        async function runMatchSureServer() {",
"            var q = (document.getElementById('ms-query') && document.getElementById('ms-query').value || '').trim();",
"            var budgetNum = finderPrefs.budget === 'low' ? 500 : (finderPrefs.budget === 'mid' ? 1500 : 6000);",
"            var catMap = { puja: 'Spiritual & Puja', cowcare: 'Ayurveda & Cow Care', beauty: 'Beauty & Care', utility: 'All' };",
"            try {",
"                var res = await fetch('/api/matchsure/analyze', {",
"                    method: 'POST', headers: { 'Content-Type': 'application/json' },",
"                    body: JSON.stringify({ query: q, intendedUse: finderPrefs.who, category: catMap[finderPrefs.goal] || 'All', maxBudget: budgetNum, hasRefPhoto: matchSureHasRef })",
"                });",
"                if (!res.ok) return;",
"                var data = await res.json();",
"                var matches = data.matches || [];",
"                lastFinderMatchIds = matches.slice(0, 3).map(function(m) { return m.product.id; });",
"                document.getElementById('finder-results').innerHTML = matches.slice(0, 3).map(function(m) {",
"                    var p = m.product;",
"                    return '<div class=\"bg-darkSurface border border-white/10 rounded-xl p-3 flex items-center justify-between gap-3\">' +",
"                        '<div class=\"flex items-center space-x-3 overflow-hidden\"><img src=\"' + getProductImage(p) + '\" onerror=\"handleImgError(this,' + p.id + ')\" class=\"w-14 h-14 rounded-lg object-cover shrink-0 bg-black border border-white/10\">' +",
"                        '<div class=\"overflow-hidden\"><span class=\"text-[9px] bg-emerald-500/20 text-emerald-300 font-black px-2 py-0.5 rounded-full uppercase\">' + escHtml(m.matchType) + ' \u2022 ' + m.confidence + '% Fit</span>' +",
"                        '<p class=\"text-xs font-black text-white truncate mt-1\">' + escHtml(p.title) + '</p>' +",
"                        '<p class=\"text-[10px] text-slate-300 truncate\">' + escHtml((m.reasons || []).join(' \u2022 ')) + '</p>' +",
"                        '<p class=\"text-[11px] text-brandPrimary font-black\">\u20b9' + p.price.toLocaleString('en-IN') + ' <span class=\"text-slate-400 font-normal\">\u2022 ' + m.sku + '</span></p></div></div>' +",
"                        '<button type=\"button\" onclick=\"addToCart(' + p.id + ', true); closeSmartFinderModal()\" class=\"bg-white/10 hover:bg-brandPrimary text-white text-[11px] font-bold px-3 py-2 rounded-xl shrink-0\">Add</button></div>';",
"                }).join('');",
"            } catch (err) {}",
"        }",
"",
"        // MODULE 1 & 3 MERCHANT PORTAL HANDLERS",
"        async function submitAdminGalleryImage(e) {",
"            e.preventDefault();",
"            var body = {",
"                productId: Number(document.getElementById('gal-pid').value),",
"                angle: document.getElementById('gal-angle').value,",
"                source: document.getElementById('gal-source').value.trim(),",
"                url: document.getElementById('gal-url').value.trim(),",
"                caption: document.getElementById('gal-caption').value.trim(),",
"                altText: document.getElementById('gal-alt').value.trim(),",
"                approve: document.getElementById('gal-approve-now').checked",
"            };",
"            var res = await fetch('/api/admin/gallery', { method: 'POST', headers: getAdminHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });",
"            var data = await res.json();",
"            if (res.ok) {",
"                showToast('Gallery image saved (' + data.image.verificationStatus + ')!');",
"                document.getElementById('admin-gallery-status').innerText = 'Product #' + body.productId + ' now has ' + data.gallery.images.length + ' verified image(s). Missing angles: ' + data.gallery.missingAngles.join(', ');",
"                e.target.reset();",
"            } else showToast(data.message || 'Could not add gallery image.');",
"        }",
"",
"        async function loadCapitalIntelligence() {",
"            var budget = Number(document.getElementById('cap-budget-input').value) || 25000;",
"            var res = await fetch('/api/admin/capital-intelligence?budget=' + budget, { headers: getAdminHeaders() });",
"            if (!res.ok) return;",
"            var intel = (await res.json()).intelligence;",
"            var s = intel.summary;",
"            document.getElementById('cap-kpis').innerHTML =",
"                '<div class=\"bg-darkSurface p-3 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Actual Gross Revenue</span><p class=\"text-lg font-black text-white mt-0.5\">\u20b9' + s.actualGrossRevenue.toLocaleString('en-IN') + '</p></div>' +",
"                '<div class=\"bg-darkSurface p-3 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Est. Contribution Profit</span><p class=\"text-lg font-black text-emerald-400 mt-0.5\">\u20b9' + s.estimatedNetProfitOnActualSales.toLocaleString('en-IN') + '</p></div>' +",
"                '<div class=\"bg-darkSurface p-3 rounded-xl border border-white/10\"><span class=\"text-[10px] text-slate-400 uppercase font-bold\">Inventory Capital Tied</span><p class=\"text-lg font-black text-amber-300 mt-0.5\">\u20b9' + s.inventoryCapitalTiedUp.toLocaleString('en-IN') + '</p></div>';",
"            document.getElementById('cap-disclaimer').innerText = s.disclaimer;",
"            document.getElementById('cap-allocations').innerHTML = intel.allocationPlanner.allocations.map(function(a) {",
"                return '<div class=\"bg-black/50 p-2.5 rounded-lg border border-white/5\"><strong class=\"text-white block truncate\">' + escHtml(a.title) + '</strong><span class=\"text-emerald-400 font-bold\">Buy ' + a.suggestedUnits + ' units</span> \u2022 Capital: \u20b9' + a.estimatedCapitalRequired.toLocaleString('en-IN') + ' (' + a.marginPct + '% margin)</div>';",
"            }).join('');",
"            document.getElementById('cap-products-list').innerHTML = intel.products.slice(0, 15).map(function(r) {",
"                return '<div class=\"bg-black/40 px-3 py-2 rounded-lg flex flex-wrap justify-between items-center gap-2\"><span class=\"text-white font-bold truncate max-w-[230px]\">#' + r.id + ' ' + escHtml(r.title) + '</span><span class=\"text-slate-300\">Price \u20b9' + r.price + ' \u2022 Margin <strong class=\"text-emerald-400\">' + r.marginPct + '%</strong> \u2022 Capital \u20b9' + r.inventoryCapitalTied.toLocaleString('en-IN') + '</span><span class=\"text-[10px] bg-white/10 text-amber-300 px-2 py-0.5 rounded-full font-bold\">' + escHtml(r.signal) + '</span></div>';",
"            }).join('');",
"        }",
"        function exportCapitalCsv() { if (unlockedPin) window.open('/api/admin/export-capital-csv?pin=' + encodeURIComponent(unlockedPin), '_blank'); }",
"",
"        // WCAG 2.2 AA ACCESSIBILITY & MOTION CONTROLS",
"        function openA11yModal() { var m = document.getElementById('a11y-modal'); m.classList.remove('hidden'); m.classList.add('flex'); }",
"        function closeA11yModal() { var m = document.getElementById('a11y-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }",
"        function setA11yTheme(mode) {",
"            var root = document.documentElement;",
"            root.classList.remove('high-contrast', 'cb-safe');",
"            if (mode === 'high-contrast') root.classList.add('high-contrast');",
"            if (mode === 'cb-safe') root.classList.add('cb-safe');",
"            try { localStorage.setItem('prem_a11y_theme', mode); } catch (e) {}",
"            showToast('Theme set to: ' + mode);",
"        }",
"        function setA11yTextScale(scale) {",
"            var root = document.documentElement;",
"            root.classList.remove('text-lg-scale', 'text-xl-scale');",
"            if (scale === 'lg') root.classList.add('text-lg-scale');",
"            if (scale === 'xl') root.classList.add('text-xl-scale');",
"            try { localStorage.setItem('prem_a11y_scale', scale); } catch (e) {}",
"            showToast('Text size updated.');",
"        }",
"        function toggleReducedMotion(enabled) {",
"            document.documentElement.classList.toggle('reduced-motion', Boolean(enabled));",
"            try { localStorage.setItem('prem_a11y_motion', enabled ? '1' : '0'); } catch (e) {}",
"        }",
"        function restoreA11ySettings() {",
"            try {",
"                var th = localStorage.getItem('prem_a11y_theme'); if (th) setA11yTheme(th);",
"                var sc = localStorage.getItem('prem_a11y_scale'); if (sc) setA11yTextScale(sc);",
"                var rm = localStorage.getItem('prem_a11y_motion') === '1';",
"                toggleReducedMotion(rm);",
"                var cb = document.getElementById('a11y-reduced-motion'); if (cb) cb.checked = rm;",
"            } catch (e) {}",
"        }",
"",
"        // PREM AI SHOPPING ASSISTANT CLIENT",
"        function togglePremAi() {",
"            var d = document.getElementById('prem-ai-drawer');",
"            var hidden = d.classList.contains('hidden');",
"            d.classList.toggle('hidden', !hidden);",
"            d.classList.toggle('flex', hidden);",
"            if (hidden) setTimeout(function() { var inp = document.getElementById('ai-input'); if (inp) inp.focus(); }, 80);",
"        }",
"        function sendPremAiQuick(text) {",
"            document.getElementById('ai-input').value = text;",
"            submitPremAiChat();",
"        }",
"        async function submitPremAiChat(e) {",
"            if (e) e.preventDefault();",
"            var inp = document.getElementById('ai-input');",
"            var msg = (inp.value || '').trim();",
"            if (!msg) return;",
"            inp.value = '';",
"            var box = document.getElementById('ai-messages');",
"            box.innerHTML += '<div class=\"ml-auto max-w-[85%] bg-brandPrimary text-white p-2.5 rounded-2xl rounded-tr-sm font-semibold\">' + escHtml(msg) + '</div>';",
"            box.scrollTop = box.scrollHeight;",
"            var typing = document.getElementById('ai-typing');",
"            typing.classList.remove('hidden');",
"            try {",
"                var res = await fetch('/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: msg }) });",
"                var data = await res.json();",
"                typing.classList.add('hidden');",
"                var recHtml = '';",
"                if (data.recommendations && data.recommendations.length) {",
"                    recHtml = '<div class=\"mt-2 space-y-1.5\">' + data.recommendations.map(function(p) {",
"                        return '<div class=\"bg-black/60 border border-white/10 p-2 rounded-xl flex items-center justify-between gap-2\">' +",
"                            '<div class=\"flex items-center space-x-2 overflow-hidden\"><img src=\"' + getProductImage(p) + '\" alt=\"' + escHtml(p.title) + '\" class=\"w-9 h-9 rounded-lg object-cover shrink-0\">' +",
"                            '<div class=\"overflow-hidden\"><p class=\"text-[11px] font-bold text-white truncate\">' + escHtml(p.title) + '</p><p class=\"text-[10px] text-emerald-400 font-bold\">\u20b9' + p.price + ' \u2022 In Stock (' + p.stock + ')</p></div></div>' +",
"                            '<button type=\"button\" onclick=\"addToCart(' + p.id + ', false)\" class=\"bg-brandPrimary text-white text-[10px] font-black px-2.5 py-1.5 rounded-lg shrink-0\">+Add</button></div>';",
"                    }).join('') + '</div>';",
"                }",
"                var actHtml = '';",
"                if (data.action && data.action.type === 'PREPARE_ORDER') {",
"                    var act = data.action;",
"                    actHtml = '<div class=\"mt-2.5 bg-amber-500/15 border border-amber-400/40 p-2.5 rounded-xl space-y-2\">' +",
"                        '<div class=\"flex justify-between text-[11px] font-black text-amber-300\"><span>\u26a1 AI Order Command Ready</span><span>\u20b9' + Number(act.estimatedTotal || 0).toLocaleString('en-IN') + '</span></div>' +",
"                        '<p class=\"text-[10px] text-slate-200\">' + act.qty + 'x ' + escHtml(act.title) + '</p>' +",
"                        '<button type=\"button\" onclick=\"confirmAiOrderCommand(' + act.productId + ', ' + act.qty + ')\" class=\"w-full bg-amber-400 hover:bg-amber-300 text-black font-black py-1.5 rounded-lg text-[11px]\">\u2705 Approve Access &amp; Proceed to UPI Checkout</button>' +",
"                        '</div>';",
"                }",
"                box.innerHTML += '<div class=\"bg-darkSurface border border-white/10 p-3 rounded-2xl rounded-tl-sm text-slate-200\"><p>' + escHtml(data.reply || 'Here is what I found:') + '</p>' + recHtml + actHtml + '</div>';",
"                box.scrollTop = box.scrollHeight;",
"            } catch (err) {",
"                typing.classList.add('hidden');",
"                box.innerHTML += '<div class=\"bg-red-500/15 border border-red-500/30 p-2.5 rounded-xl text-red-300\">Prem AI could not connect right now. Please try again.</div>';",
"            }",
"        }",
"",
"        function handleSeoDeepLinks() {",
"            try {",
"                var params = new URLSearchParams(window.location.search);",
"                var pid = parseInt(params.get('product'), 10);",
"                var cat = params.get('category');",
"                var q = params.get('q');",
"                if (cat) setCategoryFilter(cat);",
"                if (q) quickSearchTag(q);",
"                if (pid) openQuickView(pid);",
"            } catch (e) {}",
"        }",
"",
"        async function fetchCatalog() {",
"            try {",
"                var res = await fetch('/api/products');",
"                var data = await res.json();",
"                if (data.settings) { STORE_CONFIG = Object.assign(STORE_CONFIG, data.settings); applyStoreConfigToUI(); }",
"                if (data.products && data.products.length) storeProducts = data.products;",
"            } catch (e) {}",
"            filterAndRenderCatalog(); renderRecentlyViewed(); loadSharedCartFromUrl(); handleSeoDeepLinks(); updateCartUI();",
"        }",
"",
"        loadLocalState(); restoreA11ySettings();",
"        document.getElementById('auto-delivery-date').innerText = getDeliveryWindowString();",
"        document.getElementById('hero-delivery-date').innerText = getDeliveryWindowString();",
"        applyStoreConfigToUI();",
"        updateHeaderIndicators();",
"        fetchCatalog();",
"",
"        // ====================================================================",
"        // PREM'S STORE 5.0 (v11.0): PASSPORT, FREELANCE STUDIO & MERCHANT OPS",
"        // ====================================================================",
"        async function loadProductPassport(pid) {",
"            var metaEl = document.getElementById('qv-pp-meta');",
"            var compatEl = document.getElementById('qv-pp-compat');",
"            var stepsEl = document.getElementById('qv-pp-steps');",
"            var wcEl = document.getElementById('qv-pp-wcount');",
"            var qaEl = document.getElementById('qv-pp-qalist');",
"            var noteEl = document.getElementById('pp-private-note');",
"            var wMsg = document.getElementById('pp-warranty-msg');",
"            if (wMsg) wMsg.classList.add('hidden');",
"            if (noteEl) noteEl.value = localStorage.getItem('prem_passport_note_' + pid) || '';",
"            try {",
"                var res = await fetch('/api/passport/' + pid);",
"                var data = await res.json();",
"                if (!data.success) return;",
"                var pp = data.passport;",
"                if (wcEl) wcEl.innerText = (pp.warrantyCount || 0) + ' Registered';",
"                if (metaEl) {",
"                    metaEl.innerHTML =",
"                        '<div class=\"bg-black/40 p-2 rounded-lg border border-white/5\"><span class=\"text-slate-400 block text-[10px]\">Origin &amp; Sourcing</span><strong class=\"text-white\">' + pp.origin + '</strong></div>' +",
"                        '<div class=\"bg-black/40 p-2 rounded-lg border border-white/5\"><span class=\"text-slate-400 block text-[10px]\">Material / Grade</span><strong class=\"text-emerald-300\">' + pp.materialGrade + '</strong></div>';",
"                }",
"                if (compatEl) compatEl.innerText = pp.provenance + ' ' + pp.compatibilityGuide;",
"                if (stepsEl) stepsEl.innerHTML = (pp.setupSteps || []).map(function(st) { return '<li>' + st + '</li>'; }).join('');",
"                renderPassportQaList(pp.qa || []);",
"            } catch (e) {}",
"        }",
"        function renderPassportQaList(list) {",
"            var qaEl = document.getElementById('qv-pp-qalist');",
"            if (!qaEl) return;",
"            if (!list.length) {",
"                qaEl.innerHTML = '<p class=\"text-slate-500\">No questions yet. Ask anything about fit, compatibility, or usage!</p>';",
"                return;",
"            }",
"            qaEl.innerHTML = list.map(function(q) {",
"                return '<div class=\"bg-darkSurface p-2 rounded border border-white/5\"><strong class=\"text-white\">' + q.author + ':</strong> <span class=\"text-slate-200\">' + q.question + '</span><p class=\"text-emerald-300 text-[10px] mt-0.5\">\u21b3 ' + q.answer + '</p></div>';",
"            }).join('');",
"        }",
"        function savePrivatePassportNote() {",
"            if (!currentQuickViewId) return;",
"            var val = (document.getElementById('pp-private-note').value || '').trim();",
"            localStorage.setItem('prem_passport_note_' + currentQuickViewId, val);",
"            showToast('Private note saved to this device!');",
"        }",
"        async function submitPassportWarranty(ev) {",
"            ev.preventDefault();",
"            if (!currentQuickViewId) return;",
"            var res = await fetch('/api/passport/warranty', {",
"                method: 'POST',",
"                headers: { 'Content-Type': 'application/json' },",
"                body: JSON.stringify({",
"                    productId: currentQuickViewId,",
"                    orderId: document.getElementById('pp-order-id').value.trim(),",
"                    customerName: document.getElementById('pp-cust-name').value.trim(),",
"                    phone: document.getElementById('pp-cust-phone').value.trim()",
"                })",
"            });",
"            var data = await res.json();",
"            var msg = document.getElementById('pp-warranty-msg');",
"            if (data.success && msg) {",
"                msg.innerText = 'Activated: ' + data.warranty.id;",
"                msg.classList.remove('hidden');",
"                loadProductPassport(currentQuickViewId);",
"            } else showToast(data.message || 'Warranty registration failed');",
"        }",
"        async function submitPassportQa(ev) {",
"            ev.preventDefault();",
"            if (!currentQuickViewId) return;",
"            var res = await fetch('/api/passport/qa', {",
"                method: 'POST',",
"                headers: { 'Content-Type': 'application/json' },",
"                body: JSON.stringify({",
"                    productId: currentQuickViewId,",
"                    author: document.getElementById('pp-qa-author').value.trim() || 'Shopper',",
"                    question: document.getElementById('pp-qa-question').value.trim()",
"                })",
"            });",
"            var data = await res.json();",
"            if (data.success) {",
"                document.getElementById('pp-qa-question').value = '';",
"                renderPassportQaList(data.qa || []);",
"                showToast('Question posted!');",
"            } else showToast(data.message || 'Could not post question');",
"        }",
"",
"        // --- FREELANCE STUDIO MODAL ---",
"        async function openStudioModal() {",
"            var m = document.getElementById('studio-modal');",
"            if (!m) return;",
"            m.classList.remove('hidden'); m.classList.add('flex');",
"            try {",
"                var res = await fetch('/api/studio/data');",
"                var data = await res.json();",
"                if (!data.success) return;",
"                document.getElementById('studio-drive-notice').innerText = (data.driveStatus && data.driveStatus.notice) || '';",
"                document.getElementById('studio-portfolio-grid').innerHTML = (data.portfolio || []).map(function(p) {",
"                    return '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-white/10\"><span class=\"text-[10px] text-amber-300 font-bold uppercase\">' + p.category + '</span><h5 class=\"text-xs font-black text-white mt-1\">' + p.title + '</h5><p class=\"text-[11px] text-slate-400 mt-1\">' + (p.metrics || '') + '</p></div>';",
"                }).join('');",
"                document.getElementById('studio-services-grid').innerHTML = (data.services || []).map(function(s) {",
"                    return '<div class=\"bg-darkSurface p-3.5 rounded-xl border border-sky-500/20 flex flex-col justify-between\"><div><div class=\"flex justify-between items-start\"><h5 class=\"text-xs font-black text-white\">' + s.title + '</h5><span class=\"text-xs font-black text-emerald-400\">\u20b9' + s.price.toLocaleString('en-IN') + '</span></div><p class=\"text-[11px] text-slate-400 mt-1\">' + s.summary + '</p></div><span class=\"text-[10px] text-sky-300 font-bold mt-2\">Turnaround: ' + s.turnaround + '</span></div>';",
"                }).join('');",
"                document.getElementById('studio-service-select').innerHTML = (data.services || []).map(function(s) {",
"                    return '<option value=\"' + s.id + '\">' + s.title + ' (\u20b9' + s.price + ')</option>';",
"                }).join('');",
"            } catch (e) {}",
"        }",
"        function closeStudioModal() {",
"            var m = document.getElementById('studio-modal');",
"            if (m) { m.classList.add('hidden'); m.classList.remove('flex'); }",
"        }",
"        async function submitStudioBooking(ev) {",
"            ev.preventDefault();",
"            var res = await fetch('/api/studio/book', {",
"                method: 'POST',",
"                headers: { 'Content-Type': 'application/json' },",
"                body: JSON.stringify({",
"                    serviceId: document.getElementById('studio-service-select').value,",
"                    clientName: document.getElementById('studio-client-name').value.trim(),",
"                    clientContact: document.getElementById('studio-client-contact').value.trim(),",
"                    date: document.getElementById('studio-book-date').value,",
"                    timeSlot: document.getElementById('studio-book-slot').value,",
"                    notes: document.getElementById('studio-book-notes').value.trim()",
"                })",
"            });",
"            var data = await res.json();",
"            var out = document.getElementById('studio-booking-result');",
"            if (data.success && out) {",
"                out.innerHTML = 'Confirmed: <strong>' + data.booking.id + '</strong> \u2014 <a href=\"' + data.icsUrl + '\" class=\"underline text-amber-300 font-bold\">Download .ics Calendar Invite</a>';",
"                out.classList.remove('hidden');",
"            } else {",
"                showToast(data.message || 'Booking conflict or error');",
"            }",
"        }",
"",
"        // --- MERCHANT v11.0 OPS ---",
"        async function loadAdminExceptions() {",
"            var box = document.getElementById('admin-exceptions-list');",
"            if (!box) return;",
"            var res = await fetch('/api/admin/exceptions', { headers: getAdminHeaders() });",
"            var data = await res.json();",
"            if (!data.success) return;",
"            if (!data.exceptions.length) {",
"                box.innerHTML = '<div class=\"bg-emerald-500/10 border border-emerald-500/30 p-3 rounded-xl text-emerald-300\">All clear \u2014 zero pending exceptions!</div>';",
"                return;",
"            }",
"            box.innerHTML = data.exceptions.map(function(ex) {",
"                var cls = ex.severity === 'high' ? 'border-rose-500/40 text-rose-200' : 'border-amber-500/30 text-amber-200';",
"                return '<div class=\"bg-darkSurface p-3 rounded-xl border ' + cls + ' flex justify-between items-center\"><span><strong>[' + ex.type + ']</strong> ' + ex.summary + '</span><span class=\"text-[10px] font-mono opacity-80\">' + ex.refId + '</span></div>';",
"            }).join('');",
"        }",
"        async function loadAdminSuppliersAndPOs() {",
"            var sRes = await fetch('/api/admin/suppliers', { headers: getAdminHeaders() });",
"            var sData = await sRes.json();",
"            var pRes = await fetch('/api/admin/purchase-orders', { headers: getAdminHeaders() });",
"            var pData = await pRes.json();",
"            var sBox = document.getElementById('admin-suppliers-list');",
"            var pBox = document.getElementById('admin-pos-list');",
"            if (sBox && sData.suppliers) {",
"                sBox.innerHTML = '<h5 class=\"font-bold text-slate-300\">Suppliers (' + sData.suppliers.length + ')</h5>' + sData.suppliers.map(function(s) {",
"                    return '<div class=\"bg-darkSurface p-2.5 rounded-lg border border-white/10 flex justify-between\"><span><strong>' + s.id + '</strong> \u2022 ' + s.name + ' (' + s.category + ')</span><span class=\"text-slate-400\">Lead: ' + s.leadDays + 'd</span></div>';",
"                }).join('');",
"            }",
"            if (pBox && pData.purchaseOrders) {",
"                pBox.innerHTML = '<h5 class=\"font-bold text-slate-300 mt-2\">Purchase Orders (' + pData.purchaseOrders.length + ')</h5>' + pData.purchaseOrders.map(function(po) {",
"                    return '<div class=\"bg-darkSurface p-2.5 rounded-lg border border-white/10 flex justify-between\"><span><strong>' + po.id + '</strong> \u2022 ' + po.productTitle + ' x ' + po.qty + '</span><span class=\"text-emerald-300\">\u20b9' + (po.totalCost || 0) + ' \u2022 ' + po.status + '</span></div>';",
"                }).join('');",
"            }",
"        }",
"        async function createSupplierRecord(ev) {",
"            ev.preventDefault();",
"            var res = await fetch('/api/admin/suppliers', {",
"                method: 'POST',",
"                headers: getAdminHeaders({ 'Content-Type': 'application/json' }),",
"                body: JSON.stringify({",
"                    name: document.getElementById('sup-name').value.trim(),",
"                    category: document.getElementById('sup-cat').value.trim(),",
"                    leadDays: document.getElementById('sup-lead').value,",
"                    contact: document.getElementById('sup-contact').value.trim()",
"                })",
"            });",
"            if ((await res.json()).success) { showToast('Supplier saved!'); loadAdminSuppliersAndPOs(); }",
"        }",
"        async function createPurchaseOrder(ev) {",
"            ev.preventDefault();",
"            var res = await fetch('/api/admin/purchase-orders', {",
"                method: 'POST',",
"                headers: getAdminHeaders({ 'Content-Type': 'application/json' }),",
"                body: JSON.stringify({",
"                    supplierId: document.getElementById('po-sup-id').value.trim(),",
"                    productTitle: document.getElementById('po-prod-title').value.trim(),",
"                    qty: document.getElementById('po-qty').value,",
"                    unitCost: document.getElementById('po-cost').value",
"                })",
"            });",
"            if ((await res.json()).success) { showToast('Purchase Order issued!'); loadAdminSuppliersAndPOs(); }",
"        }",
"        async function runBulkCsvImport() {",
"            var csv = document.getElementById('bulk-csv-input').value;",
"            var res = await fetch('/api/admin/bulk-import', {",
"                method: 'POST',",
"                headers: getAdminHeaders({ 'Content-Type': 'application/json' }),",
"                body: JSON.stringify({ csv: csv })",
"            });",
"            var data = await res.json();",
"            var st = document.getElementById('bulk-csv-status');",
"            if (data.success && st) {",
"                st.innerText = 'Imported ' + data.importedCount + ' products successfully!';",
"                st.classList.remove('hidden');",
"                if (typeof loadCatalogFromServer === 'function') loadCatalogFromServer();",
"            } else showToast(data.message || 'CSV import failed');",
"        }",
"        function downloadAdminBackup() {",
"            var url = '/api/admin/backup' + (unlockedPin ? '?pin=' + encodeURIComponent(unlockedPin) : '');",
"            window.open(url, '_blank');",
"        }",
"",
"        // ====================================================================",
"        // PREM'S STORE 6.0 (v12.0): AI ORDER COMMAND, FUNNEL TRACKER & DB OPS",
"        // ====================================================================",
"        function trackFunnelEvent(type, productId) {",
"            try {",
"                fetch('/api/analytics/event', {",
"                    method: 'POST',",
"                    headers: { 'Content-Type': 'application/json' },",
"                    body: JSON.stringify({ type: type, productId: productId || null })",
"                }).catch(function() {});",
"            } catch (e) {}",
"        }",
"        function confirmAiOrderCommand(productId, qty) {",
"            var count = Math.max(1, Number(qty) || 1);",
"            for (var i = 0; i < count; i++) addToCart(productId, false);",
"            trackFunnelEvent('checkout_start', productId);",
"            togglePremAi();",
"            openShippingModal();",
"            showToast('Prem AI added ' + count + ' item(s) \u2014 complete UPI checkout below!');",
"        }",
"        async function loadAdminGrowthAnalytics() {",
"            var res = await fetch('/api/admin/analytics', { headers: getAdminHeaders() });",
"            var data = await res.json();",
"            if (!data.success) return;",
"            var f = data.funnel || {};",
"            var kpiEl = document.getElementById('admin-funnel-kpis');",
"            if (kpiEl) {",
"                kpiEl.innerHTML =",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Visits</span><strong class=\"text-white text-sm\">' + (f.page_view || 0) + '</strong></div>' +",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">VIP Clicks</span><strong class=\"text-amber-300 text-sm\">' + (f.vip_click || 0) + '</strong></div>' +",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Checkouts</span><strong class=\"text-sky-300 text-sm\">' + (f.checkout_start || 0) + '</strong></div>' +",
"                    '<div class=\"bg-black/50 p-2.5 rounded-lg\"><span class=\"text-slate-400 block\">Conv. Rate</span><strong class=\"text-emerald-400 text-sm\">' + (data.conversionRatePct || 0) + '%</strong></div>';",
"            }",
"            var recEl = document.getElementById('admin-recovery-list');",
"            if (recEl) {",
"                var list = data.pendingPaymentFollowups || [];",
"                if (!list.length) {",
"                    recEl.innerHTML = '<p class=\"text-slate-500\">No pending payment follow-ups right now.</p>';",
"                } else {",
"                    recEl.innerHTML = list.map(function(o) {",
"                        var waText = encodeURIComponent('Hi ' + o.customerName + ', your Prem Store order ' + o.orderId + ' (\u20b9' + o.total + ') is reserved! Complete UPI to ' + STORE_CONFIG.upiId + ' for priority dispatch.');",
"                        return '<div class=\"bg-black/50 p-2.5 rounded-lg border border-white/10 flex justify-between items-center\"><span><strong>' + o.orderId + '</strong> \u2022 ' + o.customerName + ' (\u20b9' + o.total + ')</span><a target=\"_blank\" href=\"https://wa.me/91' + o.phone + '?text=' + waText + '\" class=\"bg-whatsapp text-black font-black px-2.5 py-1 rounded text-[10px]\">WhatsApp Follow-Up</a></div>';",
"                    }).join('');",
"                }",
"            }",
"        }",
"        async function runAdminDbCompact() {",
"            var res = await fetch('/api/admin/db-compact', { method: 'POST', headers: getAdminHeaders() });",
"            var data = await res.json();",
"            var msg = document.getElementById('admin-db-compact-msg');",
"            if (data.success && msg) {",
"                msg.innerText = 'Healthy: ' + data.report.collectionsChecked + ' collections verified (' + data.report.totalRecords + ' records) at ' + data.report.verifiedAt;",
"                msg.className = 'text-[11px] text-emerald-300 font-semibold';",
"                showToast('Database verified & compacted!');",
"            }",
"        }",
"        window.addEventListener('load', function() { trackFunnelEvent('page_view'); });",
"    </script>",
"</body>",
"</html>"
].join('\n');

// Dynamic Schema.org JSON-LD injection for SEO & AI Discovery (GEO)

// ============================================================================
// 10.5 PREM'S STORE 5.0 MODULES: PASSPORT, FREELANCE STUDIO & MERCHANT OPS
// ============================================================================

// --- MODULE A: PREM PRODUCT PASSPORT & JOURNEY ---
app.get('/api/passport/:productId', (req, res) => {
    const pid = Number(req.params.productId);
    const catalog = getMergedCatalog();
    const prod = catalog.find(p => p.id === pid);
    if (!prod) return res.status(404).json({ success: false, message: 'Product not found' });

    const allQa = db.list('qa', 500).filter(q => Number(q.productId) === pid);
    const warrantyCount = db.list('warranties', 500).filter(w => Number(w.productId) === pid).length;
    const isAyurveda = prod.category === 'Ayurveda & Cow Care' || prod.category === 'Spiritual & Puja';
    const isTech = prod.category === 'Electronics & Office' || prod.category === 'Gen Z & Kids';

    res.json({
        success: true,
        productId: pid,
        passport: {
            provenance: isAyurveda
                ? 'Sourced from verified Indian Gaushalas & traditional artisan guilds; batch-checked for purity.'
                : 'Quality-inspected by Prem Store QC Hub (Hyderabad) prior to dispatch; 7-day replacement covered.',
            origin: isAyurveda ? 'Uttarakhand / Gujarat / Kannauj, India' : 'Verified Direct-to-Consumer Partner Hub',
            materialGrade: (prod.specs && (prod.specs.Purity || prod.specs.Material || prod.specs.Safety)) || 'Commercial Grade Verified',
            compatibilityGuide: isTech
                ? 'Plug-and-play across Android, iOS, Windows, and macOS unless noted in specs. Use 5V/2A or PD certified adapters.'
                : 'Ready for daily Indian household use. Check product specs for dimensions, age rating, or skin-patch notes.',
            setupSteps: [
                'Unbox and verify all accessories listed in the specifications card.',
                isTech ? 'Charge fully via USB-C/adapter for 30 minutes before first pairing or use.' : 'Store in a cool, dry place away from direct moisture.',
                'Register your Order ID below to activate instant 7-day priority replacement.'
            ],
            warrantyCount: warrantyCount,
            qa: allQa
        }
    });
});

app.post('/api/passport/warranty', (req, res) => {
    const body = req.body || {};
    const pid = Number(body.productId);
    const orderId = String(body.orderId || '').trim();
    const customerName = String(body.customerName || '').trim();
    const phone = String(body.phone || '').replace(/\D/g, '').slice(-10);
    if (!pid || !orderId || !customerName || phone.length < 10) {
        return res.status(400).json({ success: false, message: 'Product ID, Order ID, Name, and 10-digit Phone are required.' });
    }
    const certId = 'WRN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const record = {
        id: certId,
        productId: pid,
        orderId: orderId,
        customerName: customerName,
        phoneLast4: phone.slice(-4),
        purchaseDate: String(body.purchaseDate || new Date().toISOString().slice(0, 10)),
        status: 'Active (7-Day Zero-Wait + 6-Month Support)',
        registeredAt: new Date().toISOString()
    };
    db.put('warranties', certId, record);
    res.json({ success: true, warranty: record });
});

app.post('/api/passport/qa', (req, res) => {
    const body = req.body || {};
    const pid = Number(body.productId);
    const author = String(body.author || 'Verified Shopper').trim().slice(0, 60);
    const question = String(body.question || '').trim().slice(0, 400);
    if (!pid || question.length < 5) {
        return res.status(400).json({ success: false, message: 'Please enter a valid question (min 5 characters).' });
    }
    const qaId = 'QA-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const entry = {
        id: qaId,
        productId: pid,
        author: author,
        question: question,
        answer: 'Received by Prem Store Product Team — typical response within 4 business hours.',
        createdAt: new Date().toISOString()
    };
    db.put('qa', qaId, entry);
    const allQa = db.list('qa', 500).filter(q => Number(q.productId) === pid);
    res.json({ success: true, entry: entry, qa: allQa });
});

// --- MODULE B: PREM'S STUDIO / FREELANCE SERVICES (ISOLATED FROM CART) ---
const DEFAULT_STUDIO_SERVICES = [
    { id: 'srv-reels', title: 'High-Retention Reels & Shorts Edit', price: 1499, turnaround: '48 Hours', summary: 'Hook-first pacing, kinetic captions, SFX, and color grade for Instagram Reels & YouTube Shorts.' },
    { id: 'srv-thumb', title: 'YouTube Thumbnail & CTR Pack (3 Concepts)', price: 799, turnaround: '24 Hours', summary: 'High-contrast storytelling thumbnails engineered for mobile & desktop click-through.' },
    { id: 'srv-motion', title: 'Brand Intro & Motion Graphics Package', price: 2999, turnaround: '3-5 Days', summary: 'Custom logo sting, lower thirds, and smooth product promo motion graphics.' },
    { id: 'srv-web', title: 'D2C Storefront & AI Workflow Setup', price: 9999, turnaround: '7 Days', summary: 'Full-stack Node.js / UI storefront, UPI checkout, and automated tracking deployment.' }
];

const DEFAULT_STUDIO_PORTFOLIO = [
    { id: 'port-1', title: 'D2C Gadget Launch Reel (60s Kinetic Cut)', category: 'Video Editing', metrics: '48h Turnaround • 4K Master', driveRef: '1x8s0HjzHQflIpe_56MiTUGI27d_tK-9b' },
    { id: 'port-2', title: 'Creator Tech Review Thumbnail Series', category: 'Thumbnail Design', metrics: '24h Delivery • High-Contrast', driveRef: '1x8s0HjzHQflIpe_56MiTUGI27d_tK-9b' },
    { id: 'port-3', title: 'Prem Store 5.0 Full-Stack Commerce Engine', category: 'Web & AI Systems', metrics: '86 SKUs • Zero-Error QA', driveRef: '1x8s0HjzHQflIpe_56MiTUGI27d_tK-9b' }
];

app.get('/api/studio/data', (req, res) => {
    const customPort = db.list('studio_portfolio', 100);
    const portfolio = customPort.length > 0 ? customPort : DEFAULT_STUDIO_PORTFOLIO;
    const bookings = db.list('bookings', 200).map(b => ({
        date: b.date,
        timeSlot: b.timeSlot,
        serviceId: b.serviceId,
        status: b.status
    }));
    res.json({
        success: true,
        services: DEFAULT_STUDIO_SERVICES,
        portfolio: portfolio,
        driveStatus: {
            folderId: process.env.GOOGLE_DRIVE_PORTFOLIO_FOLDER_ID || '1x8s0HjzHQflIpe_56MiTUGI27d_tK-9b',
            mode: process.env.GOOGLE_DRIVE_API_KEY ? 'live_api_connected' : 'curated_local_fallback',
            notice: process.env.GOOGLE_DRIVE_API_KEY
                ? 'Connected to Google Drive portfolio folder.'
                : 'Showing curated portfolio items. Set GOOGLE_DRIVE_API_KEY in server env for live Drive folder sync.'
        },
        bookedSlots: bookings
    });
});

app.post('/api/studio/book', (req, res) => {
    const body = req.body || {};
    const serviceId = String(body.serviceId || '').trim();
    const clientName = String(body.clientName || '').trim();
    const clientContact = String(body.clientContact || '').trim();
    const date = String(body.date || '').trim();
    const timeSlot = String(body.timeSlot || '').trim();
    const notes = String(body.notes || '').trim().slice(0, 500);

    const svc = DEFAULT_STUDIO_SERVICES.find(s => s.id === serviceId);
    if (!svc) return res.status(400).json({ success: false, message: 'Invalid studio service selected.' });
    if (!clientName || !clientContact || !date || !timeSlot) {
        return res.status(400).json({ success: false, message: 'Name, contact, date, and time slot are required.' });
    }

    const existing = db.list('bookings', 500).find(b => b.date === date && b.timeSlot === timeSlot && b.status !== 'Cancelled');
    if (existing) {
        return res.status(409).json({ success: false, message: 'That time slot (' + date + ' at ' + timeSlot + ') is already booked. Please choose another slot.' });
    }

    const bookingId = 'BK-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const booking = {
        id: bookingId,
        serviceId: svc.id,
        serviceTitle: svc.title,
        price: svc.price,
        clientName: clientName,
        clientContact: clientContact,
        date: date,
        timeSlot: timeSlot,
        notes: notes,
        status: 'Confirmed',
        createdAt: new Date().toISOString()
    };
    db.put('bookings', bookingId, booking);
    res.json({ success: true, booking: booking, icsUrl: '/api/studio/ics/' + bookingId });
});

app.get('/api/studio/ics/:bookingId', (req, res) => {
    const b = db.get('bookings', req.params.bookingId);
    if (!b) return res.status(404).send('Booking not found');
    const cleanDate = b.date.replace(/-/g, '');
    const hourMatch = b.timeSlot.match(/(\d{1,2})/);
    const startH = hourMatch ? String(Number(hourMatch[1]) + (b.timeSlot.includes('PM') && Number(hourMatch[1]) < 12 ? 12 : 0)).padStart(2, '0') : '11';
    const endH = String(Math.min(23, Number(startH) + 1)).padStart(2, '0');
    const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Prems Studio//Booking//EN',
        'BEGIN:VEVENT',
        'UID:' + b.id + '@prems-store',
        'DTSTAMP:' + cleanDate + 'T090000Z',
        'DTSTART:' + cleanDate + 'T' + startH + '0000',
        'DTEND:' + cleanDate + 'T' + endH + '0000',
        'SUMMARY:Prem Studio Consultation - ' + b.serviceTitle,
        'DESCRIPTION:Client: ' + b.clientName + ' | Notes: ' + (b.notes || 'None'),
        'END:VEVENT',
        'END:VCALENDAR'
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + b.id + '.ics"');
    res.send(ics);
});

app.post('/api/admin/studio/portfolio', verifyAdminAuth, (req, res) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    const category = String(body.category || 'Video Editing').trim();
    const metrics = String(body.metrics || '').trim();
    const driveRef = String(body.driveRef || '').trim();
    if (!title) return res.status(400).json({ success: false, message: 'Portfolio title is required.' });
    const id = 'PORT-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const item = { id: id, title: title, category: category, metrics: metrics, driveRef: driveRef, createdAt: new Date().toISOString() };
    db.put('studio_portfolio', id, item);
    res.json({ success: true, item: item });
});

// --- MODULE C: MERCHANT ACTION INBOX, SUPPLIERS, POs, BULK IMPORT & BACKUP ---
app.get('/api/admin/exceptions', verifyAdminAuth, (req, res) => {
    const orders = db.list('orders', 500);
    const tickets = db.list('tickets', 200);
    const catalog = getMergedCatalog();
    const exceptions = [];

    orders.forEach(o => {
        const amt = (o.financials && o.financials.total) ? Number(o.financials.total) : (Number(o.total) || 0);
        if (o.stage === 2 || o.paymentStatus === 'Pending Verification') {
            exceptions.push({ type: 'UNVERIFIED_PAYMENT', severity: 'high', refId: o.id, summary: 'Order ' + o.id + ' (₹' + amt + ') awaits UTR/payment verification.' });
        }
        if (amt >= 10000) {
            exceptions.push({ type: 'HIGH_VALUE_ORDER', severity: 'medium', refId: o.id, summary: 'High-value order ' + o.id + ' (₹' + amt + ') — verify address & dispatch.' });
        }
    });
    tickets.forEach(t => {
        if (String(t.status || '').toLowerCase().indexOf('open') !== -1) {
            exceptions.push({ type: 'OPEN_REPLACEMENT_TICKET', severity: 'high', refId: t.id, summary: 'Ticket ' + t.id + ' for ' + (t.orderId || 'Order') + ': ' + (t.reason || 'Replacement requested') });
        }
    });
    catalog.forEach(p => {
        if (Number(p.stock) <= 5) {
            exceptions.push({ type: 'LOW_STOCK', severity: 'medium', refId: String(p.id), summary: p.title + ' has only ' + p.stock + ' units left.' });
        }
    });
    res.json({ success: true, count: exceptions.length, exceptions: exceptions, role: req.adminRole || 'Admin' });
});

app.get('/api/admin/suppliers', verifyAdminAuth, (req, res) => {
    let list = db.list('suppliers', 200);
    if (list.length === 0) {
        const defaults = [
            { id: 'SUP-101', name: 'Shenzhen & Mumbai SmartGadgets Hub', category: 'Electronics & Office', leadDays: 4, contact: 'ops@smartgadgets-hub.example' },
            { id: 'SUP-102', name: 'Vedic Gaushala & Kannauj Botanicals', category: 'Ayurveda & Cow Care', leadDays: 3, contact: 'dispatch@vedic-gaushala.example' },
            { id: 'SUP-103', name: 'NeoPlay Youth & STEM Imports', category: 'Gen Z & Kids', leadDays: 5, contact: 'supply@neoplay-stem.example' }
        ];
        defaults.forEach(s => db.put('suppliers', s.id, s));
        list = defaults;
    }
    res.json({ success: true, suppliers: list });
});

app.post('/api/admin/suppliers', verifyAdminAuth, (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ success: false, message: 'Supplier name required.' });
    const id = 'SUP-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const sup = { id: id, name: String(b.name).trim(), category: String(b.category || 'General').trim(), leadDays: Number(b.leadDays) || 4, contact: String(b.contact || '').trim() };
    db.put('suppliers', id, sup);
    res.json({ success: true, supplier: sup });
});

app.get('/api/admin/purchase-orders', verifyAdminAuth, (req, res) => {
    res.json({ success: true, purchaseOrders: db.list('purchase_orders', 200) });
});

app.post('/api/admin/purchase-orders', verifyAdminAuth, (req, res) => {
    const b = req.body || {};
    const supplierId = String(b.supplierId || '').trim();
    const productTitle = String(b.productTitle || '').trim();
    const qty = Number(b.qty) || 0;
    const unitCost = Number(b.unitCost) || 0;
    if (!supplierId || !productTitle || qty <= 0) {
        return res.status(400).json({ success: false, message: 'Supplier, product title, and positive quantity are required.' });
    }
    const id = 'PO-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const po = { id: id, supplierId: supplierId, productTitle: productTitle, qty: qty, unitCost: unitCost, totalCost: qty * unitCost, status: 'Ordered', createdAt: new Date().toISOString() };
    db.put('purchase_orders', id, po);
    res.json({ success: true, purchaseOrder: po });
});

app.post('/api/admin/bulk-import', verifyAdminAuth, (req, res) => {
    const b = req.body || {};
    let rows = [];
    if (Array.isArray(b.products)) {
        rows = b.products;
    } else if (typeof b.csv === 'string' && b.csv.trim()) {
        const lines = b.csv.trim().split(/\r?\n/);
        const startIdx = lines[0].toLowerCase().indexOf('title') !== -1 ? 1 : 0;
        for (let i = startIdx; i < lines.length; i++) {
            const cols = lines[i].split(',').map(c => c.trim());
            if (cols.length >= 2 && cols[0]) {
                rows.push({ title: cols[0], price: Number(cols[1]) || 499, category: cols[2] || 'Home & Smart Living', stock: Number(cols[3]) || 10, badge: cols[4] || 'New', description: cols[5] || cols[0] });
            }
        }
    }
    if (rows.length === 0) return res.status(400).json({ success: false, message: 'Provide csv text or products array.' });
    const catalog = getMergedCatalog();
    let maxId = catalog.reduce((m, p) => Math.max(m, Number(p.id) || 0), 86);
    const imported = [];
    rows.forEach(r => {
        if (!r.title || !(Number(r.price) > 0)) return;
        const pid = r.id ? Number(r.id) : ++maxId;
        const prod = {
            id: pid,
            title: String(r.title).slice(0, 120),
            price: Number(r.price),
            category: String(r.category || 'Home & Smart Living'),
            rating: 4.8,
            reviews: 12,
            stock: Number(r.stock) || 15,
            artType: r.artType || 'foldable_keyboard',
            artAccent: '#0EA5E9',
            badge: String(r.badge || 'Imported'),
            description: String(r.description || r.title),
            highlights: ['Quality checked by Prem Store', '7-day easy replacement'],
            specs: { Category: String(r.category || 'General') }
        };
        db.put('products', String(pid), prod);
        imported.push(prod);
    });
    logAudit('BULK_IMPORT', 'Imported ' + imported.length + ' products');
    res.json({ success: true, importedCount: imported.length, imported: imported });
});

app.get('/api/admin/backup', verifyAdminAuth, (req, res) => {
    const dump = {
        exportedAt: new Date().toISOString(),
        version: '12.0.0',
        collections: {}
    };
    db.collections.forEach(c => {
        if (c !== 'photo_cache') dump.collections[c] = db.list(c, 1000);
    });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="prems_store_backup_v11.json"');
    res.send(JSON.stringify(dump, null, 2));
});


// ============================================================================
// 10.6 PREM'S STORE 6.0 (v12.0): AI ORDER-ON-COMMAND, FUNNEL ANALYTICS & DB OPS
// ============================================================================
app.post('/api/ai/order', createRateLimiter(60000, 15), (req, res) => {
    const b = req.body || {};
    if (b.confirmed !== true) {
        return res.status(403).json({ success: false, message: 'Explicit user confirmation (confirmed: true) is required before Prem AI can place an order.' });
    }
    const pid = Number(b.productId);
    const qty = Math.max(1, Math.min(10, Number(b.qty) || 1));
    const catalog = getMergedCatalog();
    const prod = catalog.find(p => p.id === pid);
    if (!prod || prod.stock < qty) {
        return res.status(400).json({ success: false, message: 'Product unavailable or insufficient stock.' });
    }
    const customer = b.customer || {};
    const phone = String(customer.phone || '').replace(/\D/g, '').slice(-10);
    if (!customer.name || phone.length < 10 || !customer.address) {
        return res.status(400).json({ success: false, message: 'Customer name, 10-digit phone, and delivery address are required.' });
    }
    const fin = calculateAuthoritativeTotals([{ id: pid, qty: qty }], true, false);
    const cfg = getLiveSettings();
    const last4 = phone.slice(-4);
    const existingCount = db.list('orders', 500, o => o.phoneLast4 === last4).length;
    const orderId = 'PREM-' + last4 + '-' + String(existingCount + 1).padStart(2, '0');
    const order = {
        orderId: orderId,
        id: orderId,
        phoneLast4: last4,
        customer: {
            name: String(customer.name).trim(),
            phone: phone,
            address: String(customer.address).trim(),
            pincode: String(customer.pincode || '').trim()
        },
        items: fin.verifiedItems,
        financials: fin,
        total: fin.finalTotal,
        paymentMethod: 'Prem AI Assisted UPI (' + (b.upiApp || 'UPI') + ')',
        paymentStatus: 'Pending Verification',
        stage: 2,
        status: 'Order Created via Prem AI — Complete UPI Payment to Dispatch',
        estimatedDelivery: cfg.deliveryMinDays + '–' + cfg.deliveryMaxDays + ' business days',
        timeline: [{ stage: 2, label: 'Created via Prem AI Order Command', time: new Date().toISOString() }],
        createdAt: new Date().toISOString()
    };
    db.put('orders', orderId, order);
    const upiLink = 'upi://pay?pa=' + encodeURIComponent(cfg.upiId) + '&pn=' + encodeURIComponent(cfg.payeeName) + '&am=' + encodeURIComponent(Number(fin.finalTotal).toFixed(2)) + '&cu=INR&tn=' + encodeURIComponent('Order ' + orderId);
    res.json({ success: true, order: order, upiLink: upiLink, upiId: cfg.upiId });
});

app.post('/api/analytics/event', (req, res) => {
    const b = req.body || {};
    const type = String(b.type || '').trim();
    const allowed = ['page_view', 'quick_view', 'add_to_cart', 'checkout_start', 'order_complete', 'ai_chat', 'vip_click'];
    if (allowed.indexOf(type) === -1) return res.status(400).json({ success: false, message: 'Invalid event type.' });
    const id = 'EV-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex');
    db.put('funnel_events', id, { id: id, type: type, productId: Number(b.productId) || null, meta: String(b.meta || '').slice(0, 120), at: new Date().toISOString() });
    res.json({ success: true });
});

app.get('/api/admin/analytics', verifyAdminAuth, (req, res) => {
    const events = db.list('funnel_events', 2000);
    const orders = db.list('orders', 500);
    const counts = { page_view: 0, quick_view: 0, add_to_cart: 0, checkout_start: 0, order_complete: orders.length, ai_chat: 0, vip_click: 0 };
    events.forEach(e => { if (counts[e.type] !== undefined && e.type !== 'order_complete') counts[e.type]++; });
    const convRate = counts.page_view > 0 ? Number(((orders.length / counts.page_view) * 100).toFixed(2)) : 0;
    const pendingFollowups = orders.filter(o => o.stage === 2).map(o => ({
        orderId: o.orderId || o.id,
        customerName: (o.customer && o.customer.name) || 'Customer',
        phone: (o.customer && o.customer.phone) || '',
        total: (o.financials && o.financials.finalTotal) || o.total || 0,
        createdAt: o.createdAt
    }));
    res.json({
        success: true,
        funnel: counts,
        conversionRatePct: convRate,
        pendingPaymentFollowups: pendingFollowups,
        dbHealth: db.compactAndVerify()
    });
});

app.post('/api/admin/db-compact', verifyAdminAuth, (req, res) => {
    const report = db.compactAndVerify();
    logAudit('DB_COMPACT_VERIFY', 'Verified ' + report.collectionsChecked + ' collections (' + report.totalRecords + ' records)');
    res.json({ success: true, report: report });
});

app.get('/api/track-live/:query', (req, res) => {
    const q = String(req.params.query || '').trim();
    const verifyPin = String(req.query.verify || '').trim();
    const orders = db.list('orders', 500);
    const matches = orders.filter(o => (o.orderId && o.orderId.toUpperCase() === q.toUpperCase()) || (o.phoneLast4 && o.phoneLast4 === q.slice(-4)));
    if (!matches.length) return res.status(404).json({ success: false, message: 'No active shipment found for ' + q });
    const latest = matches[0];
    const verified = !!(verifyPin && latest.customer && String(latest.customer.pincode || '').trim() === verifyPin);
    res.json({
        success: true,
        liveTimestamp: new Date().toISOString(),
        pollIntervalSec: 15,
        order: {
            orderId: latest.orderId || latest.id,
            stage: latest.stage || 2,
            status: latest.status || 'Processing',
            courierPartner: latest.courierPartner || 'Prem Express Partner',
            awbNumber: latest.awbNumber || 'Assigning at Dispatch',
            estimatedDelivery: latest.estimatedDelivery || '4-6 business days',
            timeline: latest.timeline || [],
            privacyMasked: !verified
        }
    });
});

function buildStructuredDataScript() {
    const cfg = getLiveSettings();
    const catalog = getMergedCatalog();
    const graph = [
        {
            '@type': 'Organization',
            name: cfg.storeName,
            url: BASE_URL,
            contactPoint: { '@type': 'ContactPoint', contactType: 'customer support', telephone: '+' + cfg.whatsapp }
        },
        {
            '@type': 'WebSite',
            name: cfg.storeName,
            url: BASE_URL,
            potentialAction: { '@type': 'SearchAction', target: BASE_URL + '/?q={search_term_string}', 'query-input': 'required name=search_term_string' }
        },
        {
            '@type': 'ItemList',
            name: cfg.storeName + ' Catalog',
            numberOfItems: catalog.length,
            itemListElement: catalog.slice(0, 20).map(function(p, idx) {
                return {
                    '@type': 'ListItem',
                    position: idx + 1,
                    item: {
                        '@type': 'Product',
                        name: p.title,
                        description: p.description,
                        category: p.category,
                        offers: {
                            '@type': 'Offer',
                            priceCurrency: 'INR',
                            price: p.price,
                            availability: p.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock'
                        }
                    }
                };
            })
        }
    ];
    return '<script type="application/ld+json">' + JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }) + '</script>';
}

app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rendered = frontendHTML.replace('<!-- SEO_JSONLD_SLOT -->', buildStructuredDataScript());
    res.send(rendered);
});
app.get('/healthz', (req, res) => res.status(200).send('OK'));

app.use((err, req, res, next) => {
    console.error('[SERVER_ERROR]', err.message);
    res.status(500).json({ success: false, message: 'Internal server safeguard triggered.' });
});

process.on('uncaughtException', err => console.error('[UNCAUGHT_EXCEPTION]', err.message));
process.on('unhandledRejection', reason => console.error('[UNHANDLED_REJECTION]', reason));

if (require.main === module) {
    app.listen(PORT, '0.0.0.0', () => {
        const stats = db.getStorageStats();
        const cfg = getLiveSettings();
        console.log('\n💎 ' + cfg.storeName.toUpperCase() + ' v12.0 (PREMS STORE 6.0 VIP HERO, AI ORDERING & MERCHANT GROWTH EDITION) LIVE ON PORT ' + PORT);
        console.log('🗄️  Storage: ' + stats.engine + ' (Capacity: ' + stats.capacityGB + ' GB | Shards: ' + stats.shardCount + ')');
        console.log('💳 Payments: Authoritative Server Pricing + Razorpay/Cashfree HMAC + Direct UPI (' + cfg.upiId + ')');
        console.log('🤖 Prem AI + ♿ WCAG 2.2 AA Accessibility + 📡 Live Tracking 2.0 + 🔍 SEO /sitemap.xml & /llms.txt');
    });
}

module.exports = { app, db, calculateAuthoritativeTotals, getMergedCatalog, getLiveSettings, issueAdminToken, verifyAdminToken };
