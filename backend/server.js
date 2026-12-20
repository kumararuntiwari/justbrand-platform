
// dotenv is an existing dependency; loading it makes JWT_SECRET and other
// production environment variables actually available on the server.
import "dotenv/config";

import express from "express";
import cors from "cors";
import db from "./db.js";
import businessRouter, {
  initBusiness,
  mapPublicProduct,
  approveProductGstClassification,
  applyProductSellerTax,
  filterSellableProducts,
  isProductSellable,
} from "./business.js";
import deliveryRouter, {
  initDelivery,
} from "./delivery.js";
import courierRouter, {
  initCourier,
} from "./courier.js";
import paymentAdminRouter from "./payment-admin.js";
import chatRouter from "./chat.js";
import sellerImportsRouter, {
  initSellerImports,
  supplierCheckoutStockGuard,
} from "./seller-imports.js";
import marketplacesRouter, {
  initMarketplaces,
  marketplaceCheckoutStockGuard,
} from "./marketplaces.js";
import supplierIntegrationsRouter, {
  initSupplierIntegrations,
} from "./supplier-orders.js";
import {
  hashPassword,
  comparePassword,
  createToken,
  requireAuth,
  requireRole,
  requireType,
} from "./auth.js";

const app = express();

// CORS: wide-open by default (preserves current multi-domain setup).
// In production, set CORS_ORIGINS="https://justbrand.in,https://seller.justbrand.in"
// to restrict origins to the real JustBrand domains.
const ALLOWED_ORIGINS = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  : null;

app.use(
  cors(
    ALLOWED_ORIGINS
      ? { origin: ALLOWED_ORIGINS }
      : {}
  )
);

// Seller bulk-import uploads arrive as a raw file body (CSV/XLSX) on
// this one path only. Mounted BEFORE the JSON parser because base64 /
// JSON wrapping would inflate a multi-thousand-row workbook past the
// global 10 MB JSON limit. All other requests are untouched.
app.use(
  "/api/sellers/imports/preview",
  express.raw({ type: "application/octet-stream", limit: "15mb" })
);

// GST rate CSV/XLSX uploads (admin GST Manager) use the same raw-body
// contract, with a smaller ceiling because a rate sheet is tiny.
app.use(
  "/api/admin/gst/import",
  express.raw({ type: "application/octet-stream", limit: "5mb" })
);

app.use(
  express.json({
    limit: "10mb",
    // Preserve the exact bytes for supplier webhook HMAC verification.
    // The buffer is request-scoped and never logged or persisted.
    verify: (req, res, buffer) => {
      req.rawBody = Buffer.from(buffer);
    },
  })
);

// =====================================
// PRODUCTION SAFETY LIMITS (additive)
// =====================================
// Soft guards against accidental runaway requests. These do not
// change any API contract — they only bound work per request.
// Tuned for the single Node process used on Hostinger.

const RUNTIME_LIMITS = {
  maxProducts: Number(process.env.JB_MAX_PRODUCTS) || 5000,
  searchTimeoutMs: Number(process.env.JB_SEARCH_TIMEOUT_MS) || 5000,
};

// Bound LIKE search payload so a huge crafted query cannot make a
// single request scan for many seconds on the event loop.
const MAX_SEARCH_LENGTH = 120;

// Express 5 routes thrown errors to the error middleware, so a
// simple setTimeout guard gives every read handler a hard ceiling.
function withTimeout(handler, ms = RUNTIME_LIMITS.searchTimeoutMs) {
  return (req, res, next) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        const err = new Error("Request timed out.");
        err.status = 503;
        next(err);
      }
    }, ms);

    res.on("finish", () => clearTimeout(timer));

    handler(req, res, next);
  };
}

// NOTE: An earlier version added a short-TTL cache for the approved
// product list/search. It was removed on purpose: product edits and
// status changes made elsewhere in the backend must be visible to
// buyers immediately, and with proper indexes SQLite serves these
// reads in well under a millisecond, so caching added staleness
// risk for negligible gain.

// =====================================================
// PERFORMANCE INDEXES (additive — created after all tables exist)
// =====================================================
// Non-destructive: CREATE INDEX IF NOT EXISTS only ADDS lookup
// structures. No table is altered and no existing row changes.
// Called from startServer() so every table is guaranteed to
// exist first (staff/products here, business tables in initBusiness).

function ensurePerformanceIndexes() {
  db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_products_status_id
   ON products (status, id DESC)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_products_status_name
   ON products (status, name COLLATE NOCASE)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_products_seller_id
   ON products (sellerId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_order_items_order
   ON order_items (orderId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_order_items_seller
   ON order_items (sellerId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_orders_customer
   ON orders (customerId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_orders_status
   ON orders (status)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_sellers_status
   ON sellers (status)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_seller_kyc_seller
   ON seller_kyc (sellerId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_seller_bank_seller
   ON seller_bank (sellerId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_mlm_members_parent
   ON mlm_members (parentId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_mlm_commissions_member
   ON mlm_commissions (memberId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_mlm_commissions_order
   ON mlm_commissions (orderId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_mlm_commissions_status
   ON mlm_commissions (status)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_payout_requests_member
   ON payout_requests (memberId)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_customers_mobile
   ON customers (mobile)`
).run();
db.prepare(
  `CREATE INDEX IF NOT EXISTS idx_customers_status
   ON customers (status)`
).run();
db.pragma("busy_timeout = 3000");
}

// =====================================
// DATABASE
// =====================================
// Shared connection lives in db.js (WAL mode). The staff and
// products table definitions remain here so the original
// startup sequence is preserved.

db.pragma("journal_mode = WAL");

console.log("JustBrand database connected.");

// =====================================
// STAFF TABLE
// =====================================

db.prepare(`
  CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    passwordHash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'staff',
    status TEXT NOT NULL DEFAULT 'active',
    permissions TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL,
    lastLoginAt TEXT
  )
`).run();

console.log("Staff tables ready.");

// =====================================
// PRODUCTS TABLE
// =====================================

db.prepare(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sellerId TEXT,
    sellerName TEXT,
    name TEXT NOT NULL,
    category TEXT,
    price TEXT,
    comparePrice TEXT,
    image TEXT,
    description TEXT,
    shortDetails TEXT,
    status TEXT DEFAULT 'Pending',
    createdAt TEXT
  )
`).run();

console.log("Product table ready.");

// =====================================
// ADDITIVE PRODUCT MULTI-IMAGE FIELD
// =====================================
// Purely additive: adds an `images` TEXT column (JSON array, up to 6
// entries; first entry is the primary/main image) without touching
// the legacy `image` column or any existing row. Existing single-
// image products keep working unchanged.
function ensureProductImagesColumn() {
  const columns = db.prepare("PRAGMA table_info(products)").all();
  const hasImagesColumn = columns.some((column) => column.name === "images");
  if (!hasImagesColumn) {
    db.prepare("ALTER TABLE products ADD COLUMN images TEXT").run();
  }
}

ensureProductImagesColumn();

// =====================================
// ADDITIVE PRODUCT PRICING FIELDS
// =====================================
function ensureProductPricingColumns() {
  const columns = db.prepare("PRAGMA table_info(products)").all();
  const existing = new Set(columns.map((column) => column.name));
  const additions = [
    ["hsnCode", "TEXT"],
    ["subCategory", "TEXT DEFAULT ''"],
    ["gstRate", "REAL DEFAULT 0"],
    ["gstSource", "TEXT"],
    ["gstType", "TEXT"],
    // 1 = admin explicitly approved the product-level rate; seller-entered
    // rates stay 0 until an admin approves the classification.
    ["gstApproved", "INTEGER DEFAULT 0"],
    ["deliveryCharge", "REAL DEFAULT 0"],
    ["platformCharge", "REAL DEFAULT 0"],
    ["mlmCommission", "REAL DEFAULT 0"],
    ["customerPrice", "REAL DEFAULT 0"],
    ["pricingUpdatedAt", "TEXT"],
    // Admin's rejection note, shown back to the seller. Cleared when the
    // product is approved or resubmitted after an edit.
    ["rejectionReason", "TEXT"],
    // PAN/GST seller tax treatment snapshot (null = legacy product).
    ["taxTreatment", "TEXT"],
    ["gstInvoiceAllowed", "INTEGER"],
    ["sellerTaxSnapshot", "TEXT"],
    ["taxTreatmentReason", "TEXT"],
  ];

  for (const [name, type] of additions) {
    if (!existing.has(name)) {
      db.prepare(`ALTER TABLE products ADD COLUMN ${name} ${type}`).run();
    }
  }
}

ensureProductPricingColumns();

// Grandfather existing approved product-level rates: they were reviewed
// with the product before this flag existed. Nothing else is changed.
db.prepare(`
  UPDATE products
  SET gstApproved = 1
  WHERE status = 'Approved' AND gstSource = 'product' AND COALESCE(gstApproved, 0) = 0
`).run();

// ======================================
// ADDITIVE PRODUCT STOCK FIELD
// ======================================
// Limited stock tracking (business rule): `stock` is NULL by default
// = NOT tracked (unlimited, exactly today's behaviour — no existing
// product silently becomes unbuyable). A seller-entered non-negative
// INTEGER enables tracking; 0 means out of stock and blocks checkout.
function ensureProductStockColumn() {
  const columns = db.prepare("PRAGMA table_info(products)").all();
  const hasStockColumn = columns.some((column) => column.name === "stock");
  if (!hasStockColumn) {
    db.prepare("ALTER TABLE products ADD COLUMN stock INTEGER").run();
  }
}

ensureProductStockColumn();

// Additive product variants: existing products remain unchanged.
function ensureProductVariantColumns() {
  const existing = new Set(db.prepare("PRAGMA table_info(products)").all().map(c => c.name));
  if (!existing.has("sizes")) db.prepare("ALTER TABLE products ADD COLUMN sizes TEXT").run();
  if (!existing.has("colors")) db.prepare("ALTER TABLE products ADD COLUMN colors TEXT").run();
}
ensureProductVariantColumns();


// =====================================
// SITE CONTENT TABLES (additive)
// =====================================
// Admin-managed Buyer-app content: About/Contact/branding/homepage
// text live in a key/value table, homepage banners in their own
// table. Purely additive — no existing table is touched.

db.prepare(`
  CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updatedAt TEXT
  )
`).run();

console.log("Site settings table ready.");

db.prepare(`
  CREATE TABLE IF NOT EXISTS site_banners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    subtitle TEXT,
    ctaText TEXT,
    ctaLink TEXT,
    imageUrl TEXT,
    mobileImageUrl TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    sortOrder INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL,
    updatedAt TEXT
  )
`).run();

console.log("Site banners table ready.");

// JustBrand Family level gifts (admin-configurable).
db.prepare(`
  CREATE TABLE IF NOT EXISTS family_gifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    eligibility TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    createdAt TEXT NOT NULL,
    updatedAt TEXT
  )
`).run();

console.log("Family gifts table ready.");

// Additive migration: preserve existing gifts and require admin configuration.
const familyGiftColumns = db.prepare("PRAGMA table_info(family_gifts)").all().map(c => c.name);
if (!familyGiftColumns.includes("requiredMembers")) {
  db.prepare("ALTER TABLE family_gifts ADD COLUMN requiredMembers INTEGER NOT NULL DEFAULT 0").run();
}

// =====================================
// CATEGORIES TABLE (Phase 1 — additive)
// =====================================
// Admin-managed category / sub-category foundation for the Buyer
// and Seller apps. parentId = NULL means top-level category;
// parentId = <id> means sub-category. Purely additive: products.category
// remains free text and existing products are NEVER touched — this
// table only feeds pickers/display, so no migration or seeding is done.
db.prepare(`
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    icon TEXT,
    sortOrder INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    parentId INTEGER,
    createdAt TEXT NOT NULL,
    updatedAt TEXT
  )
`).run();

console.log("Categories table ready.");

// =====================================
// HELPER
// =====================================

function publicStaff(staff) {
  if (!staff) return null;

  return {
    id: staff.id,
    name: staff.name,
    username: staff.username,
    role: staff.role,
    status: staff.status,
    createdAt: staff.createdAt,
    lastLoginAt: staff.lastLoginAt,
    permissions:
      typeof staff.permissions === "string"
        ? JSON.parse(staff.permissions || "{}")
        : staff.permissions || {},
  };
}

// =====================================
// HEALTH CHECK
// =====================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "JustBrand Backend is running.",
  });
});

// Deep health endpoint for load balancers / uptime monitors.
// Read-only: verifies the process is up AND the database answers.
// Kept dependency-free and allocation-light so monitors can poll it
// at high frequency without affecting normal traffic.
// =====================================
// SITE CONTENT (PUBLIC READ / ADMIN WRITE)
// =====================================
// Backs the Admin → Buyer content connection:
//   About Us / Contact Us text, logo & branding, homepage banners,
//   homepage promo content. All reads are public so the Buyer app
//   renders saved content; writes are staff-only.

// Buyer-side settings that must exist even before an admin saves
// anything — the Buyer app falls back to the current live behaviour
// when these are absent (never a blank screen).
const SITE_SETTING_DEFAULTS = {
  site_about: null,
  site_contact: null,
  site_branding: null,
  site_homepage: null,
  // Phase 1 (additive): admin-editable Buyer-facing static content.
  // null = "not configured yet" → the Buyer app keeps its existing
  // hardcoded defaults (never a blank screen).
  site_footer: null,
  site_policies: null,
  site_delivery_info: null,
  site_family_info: null,
  site_reward_info: null,
  // Header Appearance (additive): logo / JustBrand name / cart /
  // header button geometry for the Buyer header. null = not
  // configured → the Buyer header keeps its built-in CSS values.
  site_header: null,
  // Image display preferences (additive): e.g. how the Buyer
  // homepage banner strip fits its images. null = built-in
  // behaviour (cover) so nothing changes until an admin sets it.
  site_display: null,
};

function getSiteSetting(key) {
  const row = db
    .prepare(`SELECT value FROM site_settings WHERE key = ?`)
    .get(key);

  if (!row || !row.value) return SITE_SETTING_DEFAULTS[key] ?? null;

  try {
    return JSON.parse(row.value);
  } catch {
    return SITE_SETTING_DEFAULTS[key] ?? null;
  }
}

function setSiteSetting(key, value) {
  db.prepare(`
    INSERT INTO site_settings (key, value, updatedAt)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
  `).run(key, JSON.stringify(value), new Date().toISOString());
}

function publicBanners(rows) {
  return rows
    .filter((b) => b.active === 1)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
    .map((b) => ({
      id: b.id,
      title: b.title,
      subtitle: b.subtitle,
      ctaText: b.ctaText,
      ctaLink: b.ctaLink,
      imageUrl: b.imageUrl,
      mobileImageUrl: b.mobileImageUrl,
      active: b.active === 1,
      sortOrder: b.sortOrder,
    }));
}

// ---- PUBLIC: Buyer app content feed (one call, cache-friendly) ----

app.get("/api/site/content", (req, res) => {
  try {
    const banners = publicBanners(
      db.prepare(`SELECT * FROM site_banners`).all()
    );

    res.json({
      success: true,
      content: {
        about: getSiteSetting("site_about"),
        contact: getSiteSetting("site_contact"),
        branding: getSiteSetting("site_branding"),
        homepage: getSiteSetting("site_homepage"),
        footer: getSiteSetting("site_footer"),
        policies: getSiteSetting("site_policies"),
        deliveryInfo: getSiteSetting("site_delivery_info"),
        familyInfo: getSiteSetting("site_family_info"),
        rewardInfo: getSiteSetting("site_reward_info"),
        header: getSiteSetting("site_header"),
        display: getSiteSetting("site_display"),
        banners,
      },
    });
  } catch (error) {
    console.error("site content read failed:", error.message);

    // Fallback safety: an empty-but-valid payload so the Buyer app
    // keeps its built-in defaults instead of a blank screen.
    res.json({
      success: true,
      content: {
        about: null,
        contact: null,
        branding: null,
        homepage: null,
        footer: null,
        policies: null,
        deliveryInfo: null,
        familyInfo: null,
        rewardInfo: null,
        header: null,
        display: null,
        banners: [],
      },
    });
  }
});

// ---- ADMIN: list ALL settings (including inactive banners) ----

app.get(
  "/api/admin/site/settings",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    try {
      const banners = db
        .prepare(`SELECT * FROM site_banners ORDER BY sortOrder ASC, id ASC`)
        .all()
        .map((b) => ({ ...b, active: b.active === 1 }));

      res.json({
        success: true,
        settings: {
          about: getSiteSetting("site_about"),
          contact: getSiteSetting("site_contact"),
          homepage: getSiteSetting("site_homepage"),
          branding: getSiteSetting("site_branding"),
          footer: getSiteSetting("site_footer"),
          policies: getSiteSetting("site_policies"),
          delivery: getSiteSetting("site_delivery_info"),
          family: getSiteSetting("site_family_info"),
          reward: getSiteSetting("site_reward_info"),
          header: getSiteSetting("site_header"),
          display: getSiteSetting("site_display"),
        },
        banners,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// Deep health endpoint for load balancers / uptime monitors.
// Read-only: verifies the process is up AND the database answers.
// Kept dependency-free and allocation-light so monitors can poll it
// at high frequency without affecting normal traffic.
app.get("/api/health", (req, res) => {
  try {
    db.prepare("SELECT 1").get();

    res.json({
      success: true,
      status: "ok",
      database: "ok",
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        rssMb: Math.round(
          process.memoryUsage().rss / (1024 * 1024)
        ),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Health check DB failure:", error.message);

    res.status(503).json({
      success: false,
      status: "degraded",
      database: "error",
    });
  }
});

// =====================================
// STAFF LOGIN RATE LIMIT
// Additive, self-contained brute-force guard for the staff
// login endpoint. Mirrors the per-IP sliding-window limiter
// used by business.js auth routes (kept separate so the
// business module remains untouched).
// =====================================

const staffLoginAttempts = new Map();

function staffLoginLimiter(req, res, next) {
  const key = req.ip || "unknown";
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const maxAttempts = 20;

  if (staffLoginAttempts.size > 5000) {
    for (const [k, stamps] of staffLoginAttempts) {
      const alive = stamps.filter((t) => now - t < windowMs);

      if (alive.length === 0) {
        staffLoginAttempts.delete(k);
      } else {
        staffLoginAttempts.set(k, alive);
      }
    }
  }

  const attempts = (staffLoginAttempts.get(key) || []).filter(
    (t) => now - t < windowMs
  );

  if (attempts.length >= maxAttempts) {
    return res.status(429).json({
      success: false,
      message: "Too many login attempts. Please try again later.",
    });
  }

  attempts.push(now);
  staffLoginAttempts.set(key, attempts);

  next();
}

// =====================================================
// STAFF LOGIN
// =====================================================

// ---- ADMIN: save About/Contact/Homepage/Branding content ----

const SITE_SETTING_KEYS = {
  about: "site_about",
  contact: "site_contact",
  homepage: "site_homepage",
  branding: "site_branding",
  // Phase 1 (additive) — new admin-editable sections. Existing keys
  // above are untouched; these only ADD new site_settings rows.
  footer: "site_footer",
  policies: "site_policies",
  delivery: "site_delivery_info",
  family: "site_family_info",
  reward: "site_reward_info",
  // Header Appearance (additive) — new admin-editable section.
  header: "site_header",
  // Image display preferences (additive).
  display: "site_display",
};

app.put(
  "/api/admin/site/settings/:section",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const key = SITE_SETTING_KEYS[req.params.section];

    if (!key) {
      return res
        .status(404)
        .json({ success: false, message: "Unknown content section." });
    }

    if (
      !req.body ||
      typeof req.body.content !== "object" ||
      req.body.content === null
    ) {
      return res.status(400).json({
        success: false,
        message: "Request body must include a content object.",
      });
    }

    try {
      setSiteSetting(key, req.body.content);

      res.json({
        success: true,
        message: "Content saved successfully.",
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// ---- ADMIN: homepage banner CRUD (additive) ----

function validateBannerPayload(body, { partial = false } = {}) {
  const errors = [];
  const out = {};

  const str = (v) =>
    typeof v === "string" ? v.trim() : v === undefined ? undefined : "";

  if (!partial || body.title !== undefined) {
    const title = str(body.title);
    if (!title) errors.push("Banner title is required.");
    else if (title.length > 120) errors.push("Title must be 120 characters or fewer.");
    else out.title = title;
  }

  if (body.subtitle !== undefined) {
    const subtitle = str(body.subtitle);
    if (subtitle.length > 200) errors.push("Subtitle must be 200 characters or fewer.");
    else out.subtitle = subtitle;
  }

  if (body.ctaText !== undefined) {
    const ctaText = str(body.ctaText);
    if (ctaText.length > 60) errors.push("CTA text must be 60 characters or fewer.");
    else out.ctaText = ctaText;
  }

  if (body.ctaLink !== undefined) {
    const ctaLink = str(body.ctaLink);
    if (ctaLink.length > 500) errors.push("CTA link is too long.");
    else out.ctaLink = ctaLink;
  }

  // Images must be data URLs or https URLs — never javascript:/http:.
  const safeImage = (v) => {
    const s = str(v);
    if (s === "") return "";
    if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s)) return s;
    if (/^https:\/\//i.test(s)) return s;
    return null; // unsafe
  };

  if (body.imageUrl !== undefined) {
    const imageUrl = safeImage(body.imageUrl);
    if (imageUrl === null) errors.push("Image must be an https URL or an uploaded image.");
    else out.imageUrl = imageUrl;
  }

  if (body.mobileImageUrl !== undefined) {
    const mobileImageUrl = safeImage(body.mobileImageUrl);
    if (mobileImageUrl === null)
      errors.push("Mobile image must be an https URL or an uploaded image.");
    else out.mobileImageUrl = mobileImageUrl;
  }

  if (body.active !== undefined) {
    out.active = body.active ? 1 : 0;
  }

  if (body.sortOrder !== undefined) {
    const n = Number(body.sortOrder);
    if (!Number.isFinite(n) || n < 0 || n > 10000)
      errors.push("Display order must be a number between 0 and 10000.");
    else out.sortOrder = Math.round(n);
  }

  return { errors, out };
}

app.post(
  "/api/admin/site/banners",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const { errors, out } = validateBannerPayload(req.body || {});

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    try {
      const info = db
        .prepare(`
          INSERT INTO site_banners (title, subtitle, ctaText, ctaLink, imageUrl, mobileImageUrl, active, sortOrder, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          out.title,
          out.subtitle || "",
          out.ctaText || "",
          out.ctaLink || "",
          out.imageUrl || "",
          out.mobileImageUrl || "",
          out.active === undefined ? 1 : out.active,
          out.sortOrder === undefined ? 0 : out.sortOrder,
          new Date().toISOString(),
          new Date().toISOString()
        );

      res.status(201).json({
        success: true,
        message: "Banner added successfully.",
        id: info.lastInsertRowid,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

app.put(
  "/api/admin/site/banners/:id",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid banner id." });
    }

    const existing = db.prepare(`SELECT * FROM site_banners WHERE id = ?`).get(id);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Banner not found." });
    }

    const { errors, out } = validateBannerPayload(req.body || {}, { partial: true });

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    if (Object.keys(out).length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Nothing to update." });
    }

    try {
      const merged = { ...existing, ...out };

      db.prepare(`
        UPDATE site_banners
        SET title = ?, subtitle = ?, ctaText = ?, ctaLink = ?, imageUrl = ?, mobileImageUrl = ?, active = ?, sortOrder = ?, updatedAt = ?
        WHERE id = ?
      `).run(
        merged.title,
        merged.subtitle,
        merged.ctaText,
        merged.ctaLink,
        merged.imageUrl,
        merged.mobileImageUrl,
        merged.active === 1 || merged.active === true ? 1 : 0,
        merged.sortOrder,
        new Date().toISOString(),
        id
      );

      res.json({ success: true, message: "Banner updated successfully." });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

app.delete(
  "/api/admin/site/banners/:id",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid banner id." });
    }

    try {
      const info = db.prepare(`DELETE FROM site_banners WHERE id = ?`).run(id);

      if (info.changes === 0) {
        return res.status(404).json({ success: false, message: "Banner not found." });
      }

      res.json({ success: true, message: "Banner deleted." });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// =====================================
// CATEGORIES (Phase 1 — additive, NON-DESTRUCTIVE)
// =====================================
// Public read for Buyer/Seller pickers + admin CRUD.
// Deliberately NO delete endpoint: categories that are already used
// by products must never orphan them — admins deactivate instead.

function validateCategoryPayload(body, { partial = false } = {}) {
  const errors = [];
  const out = {};

  if (!partial || body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) errors.push("Category name is required.");
    else if (name.length > 100) errors.push("Name must be 100 characters or fewer.");
    else out.name = name;
  }

  if (body.icon !== undefined) {
    const icon = typeof body.icon === "string" ? body.icon.trim() : "";
    if (icon.length > 10) errors.push("Icon must be 10 characters or fewer.");
    else out.icon = icon;
  }

  if (body.sortOrder !== undefined) {
    const n = Number(body.sortOrder);
    if (!Number.isFinite(n) || n < 0 || n > 10000)
      errors.push("Sort order must be a number between 0 and 10000.");
    else out.sortOrder = Math.round(n);
  }

  if (body.active !== undefined) {
    out.active = body.active ? 1 : 0;
  }

  if (body.parentId !== undefined) {
    if (body.parentId === null || body.parentId === "") {
      out.parentId = null;
    } else {
      const parentId = Number(body.parentId);
      if (!Number.isInteger(parentId) || parentId <= 0) {
        errors.push("Invalid parent category.");
      } else {
        const parent = db.prepare(`SELECT id, parentId FROM categories WHERE id = ?`).get(parentId);
        if (!parent) errors.push("Parent category not found.");
        else if (parent.parentId !== null) errors.push("Sub-categories cannot have sub-categories (2 levels max).");
        else out.parentId = parentId;
      }
    }
  }

  return { errors, out };
}

// ---- PUBLIC: active categories for Buyer/Seller pickers ----
// Top-level categories with their active sub-categories nested
// under `children`. Empty list (not an error) when nothing is
// configured — clients keep their hardcoded fallback.
app.get("/api/categories", (req, res) => {
  try {
    const rows = db
      .prepare(`
        SELECT id, name, icon, sortOrder, parentId
        FROM categories
        WHERE active = 1
        ORDER BY sortOrder ASC, id ASC
      `)
      .all();

    const mapChild = (c) => ({
      id: c.id,
      name: c.name,
      icon: c.icon || "",
      sortOrder: c.sortOrder,
      parentId: c.parentId,
    });

    const categories = rows
      .filter((c) => c.parentId === null)
      .map((c) => ({
        ...mapChild(c),
        children: rows.filter((ch) => ch.parentId === c.id).map(mapChild),
      }));

    res.json({ success: true, categories });
  } catch (error) {
    console.error("categories read failed:", error.message);
    // Fallback safety: valid empty payload, never a broken response.
    res.json({ success: true, categories: [] });
  }
});

// ---- ADMIN: full list (including inactive) with usage hints ----
app.get(
  "/api/admin/categories",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    try {
      const rows = db
        .prepare(`SELECT * FROM categories ORDER BY sortOrder ASC, id ASC`)
        .all()
        .map((c) => ({ ...c, active: c.active === 1 }));

      // Read-only usage hint so admins prefer deactivate over delete
      // for categories that products already reference (free-text match).
      const countProducts = db.prepare(
        `SELECT COUNT(*) AS n FROM products WHERE category = ?`
      );

      const categories = rows.map((c) => ({
        ...c,
        productCount: countProducts.get(c.name)?.n || 0,
        subCategoryCount: rows.filter((r) => r.parentId === c.id).length,
      }));

      res.json({ success: true, categories });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// ---- ADMIN: create category / sub-category ----
app.post(
  "/api/admin/categories",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const { errors, out } = validateCategoryPayload(req.body || {});

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    try {
      const now = new Date().toISOString();
      const info = db
        .prepare(`
          INSERT INTO categories (name, icon, sortOrder, active, parentId, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          out.name,
          out.icon || "",
          out.sortOrder === undefined ? 0 : out.sortOrder,
          out.active === undefined ? 1 : out.active,
          out.parentId === undefined ? null : out.parentId,
          now,
          now
        );

      res.status(201).json({
        success: true,
        message: "Category added successfully.",
        id: info.lastInsertRowid,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// ---- ADMIN: update category / sub-category (partial) ----
app.put(
  "/api/admin/categories/:id",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid category id." });
    }

    const existing = db.prepare(`SELECT * FROM categories WHERE id = ?`).get(id);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Category not found." });
    }

    const { errors, out } = validateCategoryPayload(req.body || {}, { partial: true });

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    if (out.parentId === id) {
      return res.status(400).json({ success: false, message: "A category cannot be its own parent." });
    }

    if (out.parentId !== undefined && out.parentId !== null) {
      const hasChildren = db
        .prepare(`SELECT id FROM categories WHERE parentId = ? LIMIT 1`)
        .get(id);
      if (hasChildren) {
        return res.status(400).json({
          success: false,
          message: "A category with sub-categories cannot become a sub-category.",
        });
      }
    }

    if (Object.keys(out).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }

    try {
      const merged = { ...existing, ...out };

      db.prepare(`
        UPDATE categories
        SET name = ?, icon = ?, sortOrder = ?, active = ?, parentId = ?, updatedAt = ?
        WHERE id = ?
      `).run(
        merged.name,
        merged.icon || "",
        merged.sortOrder,
        merged.active === 1 || merged.active === true ? 1 : 0,
        merged.parentId === undefined ? null : merged.parentId,
        new Date().toISOString(),
        id
      );

      res.json({ success: true, message: "Category updated successfully." });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// NOTE: no DELETE /api/admin/categories/:id on purpose — categories
// referenced by products must be deactivated, never removed.

// =====================================
// JUSTBRAND FAMILY: LEVEL COMMISSION + GIFTS (additive)
// =====================================
// Level-wise commission overrides live in mlm_settings (same
// key/value store the existing rules engine uses) under the key
// 'level_commissions'. The existing commission calculation in
// business.js falls back to the flat rules value when a level has
// no override — behaviour for existing data is unchanged.

const LEVEL_COMMISSIONS_KEY = "level_commissions";

function getLevelCommissions() {
  const row = db
    .prepare(`SELECT value FROM mlm_settings WHERE key = ?`)
    .get(LEVEL_COMMISSIONS_KEY);

  if (!row) return {};

  try {
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// Public read so the member-facing rules page can show current rates.
app.get("/api/mlm/level-commissions", (req, res) => {
  try {
    res.json({ success: true, levels: getLevelCommissions() });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.put(
  "/api/admin/mlm/level-commissions",
  requireAuth,
  requireRole("super_admin"),
  (req, res) => {
    const body = req.body || {};
    const out = {};
    const errors = [];

    for (const level of [1, 2, 3]) {
      const key = `level${level}`;

      if (body[key] === undefined) continue;

      const n = Number(body[key]);

      if (!Number.isFinite(n) || n < 0 || n > 100) {
        errors.push(`Level ${level} commission must be between 0 and 100.`);
      } else {
        out[key] = Math.round(n * 100) / 100;
      }
    }

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    if (Object.keys(out).length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Provide at least one level value (level1..level3)." });
    }

    try {
      const merged = { ...getLevelCommissions(), ...out };

      db.prepare(`
        INSERT INTO mlm_settings (key, value, updatedAt)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
      `).run(
        LEVEL_COMMISSIONS_KEY,
        JSON.stringify(merged),
        new Date().toISOString()
      );

      res.json({
        success: true,
        message: "Level-wise commissions saved.",
        levels: merged,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// ---- Family gifts: admin CRUD + member-visible list ----

app.get("/api/family/gifts", (req, res) => {
  try {
    const gifts = db
      .prepare(`SELECT * FROM family_gifts WHERE active = 1 ORDER BY level ASC, id ASC`)
      .all();

    res.json({ success: true, gifts });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get(
  "/api/admin/family/gifts",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    try {
      const gifts = db
        .prepare(`SELECT * FROM family_gifts ORDER BY level ASC, id ASC`)
        .all()
        .map((g) => ({ ...g, active: g.active === 1 }));

      res.json({ success: true, gifts });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

function validateGiftPayload(body, { partial = false } = {}) {
  const errors = [];
  const out = {};

  if (!partial || body.level !== undefined) {
    const level = Number(body.level);
    if (!Number.isInteger(level) || level < 1)
      errors.push("Level must be a whole number greater than 0.");
    else out.level = level;
  }

  if (!partial || body.requiredMembers !== undefined) {
    const requiredMembers = Number(body.requiredMembers);
    if (!Number.isInteger(requiredMembers) || requiredMembers < 1)
      errors.push("Required Members must be a whole number greater than 0.");
    else out.requiredMembers = requiredMembers;
  }

  if (!partial || body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) errors.push("Gift name is required.");
    else if (name.length > 120) errors.push("Gift name must be 120 characters or fewer.");
    else out.name = name;
  }

  if (body.description !== undefined) {
    const description =
      typeof body.description === "string" ? body.description.trim() : "";
    if (description.length > 500)
      errors.push("Description must be 500 characters or fewer.");
    else out.description = description;
  }

  if (body.eligibility !== undefined) {
    const eligibility =
      typeof body.eligibility === "string" ? body.eligibility.trim() : "";
    if (eligibility.length > 200)
      errors.push("Eligibility must be 200 characters or fewer.");
    else out.eligibility = eligibility;
  }

  if (body.active !== undefined) {
    out.active = body.active ? 1 : 0;
  }

  return { errors, out };
}

app.post(
  "/api/admin/family/gifts",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const { errors, out } = validateGiftPayload(req.body || {});

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    try {
      const info = db
        .prepare(`
          INSERT INTO family_gifts (level, requiredMembers, name, description, eligibility, active, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          out.level,
          out.requiredMembers,
          out.name,
          out.description || "",
          out.eligibility || "",
          out.active === undefined ? 1 : out.active,
          new Date().toISOString(),
          new Date().toISOString()
        );

      res.status(201).json({
        success: true,
        message: "Gift added successfully.",
        id: info.lastInsertRowid,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

app.put(
  "/api/admin/family/gifts/:id",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid gift id." });
    }

    const existing = db.prepare(`SELECT * FROM family_gifts WHERE id = ?`).get(id);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Gift not found." });
    }

    const { errors, out } = validateGiftPayload(req.body || {}, { partial: true });

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    if (Object.keys(out).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }

    try {
      const merged = { ...existing, ...out };

      db.prepare(`
        UPDATE family_gifts
        SET level = ?, requiredMembers = ?, name = ?, description = ?, eligibility = ?, active = ?, updatedAt = ?
        WHERE id = ?
      `).run(
        merged.level,
        merged.requiredMembers,
        merged.name,
        merged.description,
        merged.eligibility,
        merged.active === 1 || merged.active === true ? 1 : 0,
        new Date().toISOString(),
        id
      );

      res.json({ success: true, message: "Gift updated successfully." });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

app.delete(
  "/api/admin/family/gifts/:id",
  requireAuth,
  requireRole("super_admin", "manager"),
  (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid gift id." });
    }

    try {
      const info = db.prepare(`DELETE FROM family_gifts WHERE id = ?`).run(id);

      if (info.changes === 0) {
        return res.status(404).json({ success: false, message: "Gift not found." });
      }

      res.json({ success: true, message: "Gift deleted." });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

app.post("/api/staff/login", staffLoginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: "Username and password are required.",
      });
    }

    const staff = db.prepare(`
      SELECT *
      FROM staff
      WHERE LOWER(username) = LOWER(?)
    `).get(username);

    if (!staff) {
      return res.status(401).json({
        success: false,
        message: "Invalid username or password.",
      });
    }

    if (staff.status !== "active") {
      return res.status(403).json({
        success: false,
        message: "This staff account is inactive.",
      });
    }

    const validPassword = await comparePassword(
      password,
      staff.passwordHash
    );

    if (!validPassword) {
      return res.status(401).json({
        success: false,
        message: "Invalid username or password.",
      });
    }

    const lastLoginAt = new Date().toISOString();

    db.prepare(`
      UPDATE staff
      SET lastLoginAt = ?
      WHERE id = ?
    `).run(lastLoginAt, staff.id);

    const token = createToken({
      id: staff.id,
      staffId: staff.id,
      username: staff.username,
      role: staff.role,
    });

    const updatedStaff = db.prepare(`
      SELECT *
      FROM staff
      WHERE id = ?
    `).get(staff.id);

    res.json({
      success: true,
      message: "Login successful.",
      token,
      staff: publicStaff(updatedStaff),
    });
  } catch (error) {
    console.error("STAFF LOGIN ERROR:", error);

    res.status(500).json({
      success: false,
      message: "Staff login failed.",
    });
  }
});

// =====================================================
// CURRENT STAFF
// =====================================================

app.get(
  "/api/staff/me",
  requireAuth,
  async (req, res) => {
    try {
      const staff = db.prepare(`
        SELECT *
        FROM staff
        WHERE id = ?
      `).get(req.user.staffId || req.user.id);

      if (!staff) {
        return res.status(404).json({
          success: false,
          message: "Staff account not found.",
        });
      }

      if (staff.status !== "active") {
        return res.status(403).json({
          success: false,
          message: "Staff account is inactive.",
        });
      }

      res.json({
        success: true,
        staff: publicStaff(staff),
      });
    } catch (error) {
      console.error("STAFF ME ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to load staff account.",
      });
    }
  }
);

// =====================================================
// GET ALL STAFF
// SUPER ADMIN ONLY
// =====================================================

app.get(
  "/api/admin/staff",
  requireAuth,
  requireRole("super_admin"),
  (req, res) => {
    try {
      const staff = db.prepare(`
        SELECT
          id,
          name,
          username,
          role,
          status,
          permissions,
          createdAt,
          lastLoginAt
        FROM staff
        ORDER BY id DESC
      `).all();

      res.json({
        success: true,
        staff: staff.map(publicStaff),
      });
    } catch (error) {
      console.error("GET STAFF ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to load staff.",
      });
    }
  }
);

// =====================================================
// CREATE STAFF
// SUPER ADMIN ONLY
// =====================================================

app.post(
  "/api/admin/staff",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    try {
      const {
        name = "",
        username = "",
        password = "",
        role = "staff",
        status = "active",
        permissions = {},
      } = req.body;

      const cleanName = String(name).trim();
      const cleanUsername = String(username).trim();

      const allowedRoles = [
        "manager",
        "accountant",
        "staff",
      ];

      if (!cleanName) {
        return res.status(400).json({
          success: false,
          message: "Staff name is required.",
        });
      }

      if (!cleanUsername) {
        return res.status(400).json({
          success: false,
          message: "Username is required.",
        });
      }

      if (!password || String(password).length < 6) {
        return res.status(400).json({
          success: false,
          message: "Password must be at least 6 characters.",
        });
      }

      if (!allowedRoles.includes(role)) {
        return res.status(400).json({
          success: false,
          message: "Invalid staff role.",
        });
      }

      const existing = db.prepare(`
        SELECT id
        FROM staff
        WHERE LOWER(username) = LOWER(?)
      `).get(cleanUsername);

      if (existing) {
        return res.status(409).json({
          success: false,
          message: "Username already exists.",
        });
      }

      const passwordHash =
        await hashPassword(String(password));

      const defaultPermissions = {
        productApproval: role === "manager",
        finance: role === "accountant",
        customerQueries: true,
        staffManagement: false,
        payments: false,
      };

      const finalPermissions = {
        ...defaultPermissions,
        ...(permissions || {}),
      };

      const result = db.prepare(`
        INSERT INTO staff (
          name,
          username,
          passwordHash,
          role,
          status,
          permissions,
          createdAt
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanName,
        cleanUsername,
        passwordHash,
        role,
        status === "inactive"
          ? "inactive"
          : "active",
        JSON.stringify(finalPermissions),
        new Date().toISOString()
      );

      const newStaff = db.prepare(`
        SELECT *
        FROM staff
        WHERE id = ?
      `).get(result.lastInsertRowid);

      res.status(201).json({
        success: true,
        message: "Staff account created successfully.",
        staff: publicStaff(newStaff),
      });
    } catch (error) {
      console.error("CREATE STAFF ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to create staff account.",
      });
    }
  }
);

// =====================================================
// UPDATE STAFF
// SUPER ADMIN ONLY
// =====================================================

app.put(
  "/api/admin/staff/:id",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid staff ID.",
        });
      }

      const staff = db.prepare(`
        SELECT *
        FROM staff
        WHERE id = ?
      `).get(id);

      if (!staff) {
        return res.status(404).json({
          success: false,
          message: "Staff account not found.",
        });
      }

      if (
        staff.role === "super_admin" &&
        req.body.role &&
        req.body.role !== "super_admin"
      ) {
        return res.status(403).json({
          success: false,
          message: "Super Admin role cannot be changed.",
        });
      }

      const name =
        req.body.name !== undefined
          ? String(req.body.name).trim()
          : staff.name;

      const role =
        req.body.role !== undefined
          ? String(req.body.role)
          : staff.role;

      const status =
        req.body.status === "inactive"
          ? "inactive"
          : "active";

      const allowedRoles = [
        "super_admin",
        "manager",
        "accountant",
        "staff",
      ];

      if (!allowedRoles.includes(role)) {
        return res.status(400).json({
          success: false,
          message: "Invalid role.",
        });
      }

      if (!name) {
        return res.status(400).json({
          success: false,
          message: "Staff name is required.",
        });
      }

      let permissions =
        req.body.permissions !== undefined
          ? req.body.permissions
          : JSON.parse(staff.permissions || "{}");

      if (role === "super_admin") {
        permissions = {
          all: true,
          staffManagement: true,
          productApproval: true,
          finance: true,
          payments: true,
        };
      }

      db.prepare(`
        UPDATE staff
        SET
          name = ?,
          role = ?,
          status = ?,
          permissions = ?
        WHERE id = ?
      `).run(
        name,
        role,
        status,
        JSON.stringify(permissions),
        id
      );

      const updatedStaff = db.prepare(`
        SELECT *
        FROM staff
        WHERE id = ?
      `).get(id);

      res.json({
        success: true,
        message: "Staff account updated successfully.",
        staff: publicStaff(updatedStaff),
      });
    } catch (error) {
      console.error("UPDATE STAFF ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to update staff account.",
      });
    }
  }
);

// =====================================================
// CHANGE STAFF PASSWORD
// SUPER ADMIN ONLY
// =====================================================

app.put(
  "/api/admin/staff/:id/password",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const password = String(req.body.password || "");

      if (!password || password.length < 6) {
        return res.status(400).json({
          success: false,
          message: "Password must be at least 6 characters.",
        });
      }

      const staff = db.prepare(`
        SELECT id
        FROM staff
        WHERE id = ?
      `).get(id);

      if (!staff) {
        return res.status(404).json({
          success: false,
          message: "Staff account not found.",
        });
      }

      const passwordHash =
        await hashPassword(password);

      db.prepare(`
        UPDATE staff
        SET passwordHash = ?
        WHERE id = ?
      `).run(passwordHash, id);

      res.json({
        success: true,
        message: "Staff password changed successfully.",
      });
    } catch (error) {
      console.error(
        "CHANGE PASSWORD ERROR:",
        error
      );

      res.status(500).json({
        success: false,
        message: "Failed to change password.",
      });
    }
  }
);

// =====================================================
// DELETE STAFF
// SUPER ADMIN ONLY
// =====================================================

app.delete(
  "/api/admin/staff/:id",
  requireAuth,
  requireRole("super_admin"),
  (req, res) => {
    try {
      const id = Number(req.params.id);

      if (id === Number(req.user.staffId || req.user.id)) {
        return res.status(400).json({
          success: false,
          message:
            "You cannot delete your own Super Admin account.",
        });
      }

      const staff = db.prepare(`
        SELECT *
        FROM staff
        WHERE id = ?
      `).get(id);

      if (!staff) {
        return res.status(404).json({
          success: false,
          message: "Staff account not found.",
        });
      }

      if (staff.role === "super_admin") {
        return res.status(403).json({
          success: false,
          message:
            "Super Admin account cannot be deleted.",
        });
      }

      db.prepare(`
        DELETE FROM staff
        WHERE id = ?
      `).run(id);

      res.json({
        success: true,
        message: "Staff account deleted successfully.",
      });
    } catch (error) {
      console.error(
        "DELETE STAFF ERROR:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to delete staff account.",
      });
    }
  }
);

// =====================================================
// GET APPROVED PRODUCTS
// BUYER APP
// =====================================================

app.get("/api/products", withTimeout((req, res) => {
  try {
    const products = filterSellableProducts(
      db.prepare(`
        SELECT *
        FROM products
        WHERE status = 'Approved'
        ORDER BY id DESC
        LIMIT ?
      `).all(RUNTIME_LIMITS.maxProducts)
    );

    // mapPublicProduct keeps every existing field, syncs the legacy
    // `image` field to the primary image, and adds the ordered
    // `images` array for the buyer gallery. filterSellableProducts
    // enforces live KYC + PAN + Admin GST approval without rewriting rows.
    res.json(products.map((product) => mapPublicProduct(product)));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: "Failed to load products.",
    });
  }
}));

// =====================================================
// GET ALL PRODUCTS
// ADMIN
// =====================================================

app.get(
  "/api/admin/products",
  requireAuth,
  requireRole(
    "super_admin",
    "manager"
  ),
  (req, res) => {
    try {
    const products = db.prepare(`
      SELECT *
      FROM products
      ORDER BY id DESC
    `).all();

    res.json({
      success: true,
      products: products.map((product) => ({
        ...mapPublicProduct(product),
        // ADMIN-ONLY commercial split. Buyer / seller payloads never
        // include these fields (mapPublicProduct strips them).
        supplierPrice: product.supplierPrice ?? null,
        markupType: product.markupType ?? null,
        markupValue: product.markupValue ?? null,
        markupAmount: product.markupAmount ?? null,
        priceSource: product.priceSource ?? null,
      })),
    });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message:
          "Failed to load products.",
      });
    }
  }
);

// =====================================================
// ADD PRODUCT
// SELLER APP
// =====================================================

// =====================================================
// ADD PRODUCT (LEGACY ENDPOINT — NOW AUTHENTICATED)
// =====================================================
// Previously anonymous; kept for backward compatibility with the
// legacy seller bundle. Now requires a seller or staff token so
// anonymous users cannot inject pending products. For seller tokens
// the product identity comes from the token itself (body values are
// ignored), so one seller cannot create products under another
// seller's name. The current seller app uses POST
// /api/sellers/products, which has the same behavior.

app.post("/api/products", requireAuth, (req, res) => {

  const isSeller = req.user.type === "seller";
  const isStaff = Boolean(req.user.role);

  if (!isSeller && !isStaff) {
    return res.status(403).json({
      success: false,
      message: "Only seller or staff accounts can submit products."
    });
  }

  const sellerId = isSeller
    ? req.user.sellerCode
    : String(req.body.sellerId || "").trim();

  const sellerName = isSeller
    ? req.user.name
    : String(req.body.sellerName || "").trim();

  try {
    const {
      name = "",
      category = "",
      price = "",
      comparePrice = "",
      image = "",
      description = "",
      shortDetails = "",
      createdAt,
    } = req.body;

    if (!String(name).trim()) {
      return res.status(400).json({
        success: false,
        message:
          "Product name is required.",
      });
    }

    // Multi-image (additive): accepts `images` arrays from newer
    // clients while the legacy `image` field keeps working. The
    // images column mirrors the resolved list; image = images[0].
    const imageList = Array.isArray(req.body.images)
      ? req.body.images.map((entry) => String(entry || "").trim()).filter(Boolean).slice(0, 6)
      : [];
    const resolvedImages =
      imageList.length > 0
        ? imageList
        : [String(image || "").trim()].filter(Boolean);

    const result = db.prepare(`
      INSERT INTO products (
        sellerId,
        sellerName,
        name,
        category,
        price,
        comparePrice,
        image,
        images,
        description,
        shortDetails,
        status,
        createdAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?)
    `).run(
      sellerId,
      sellerName,
      name,
      category,
      price,
      comparePrice,
      resolvedImages[0] || "",
      JSON.stringify(resolvedImages),
      description,
      shortDetails,
      createdAt ||
        new Date().toISOString()
    );

    const product = db.prepare(`
      SELECT *
      FROM products
      WHERE id = ?
    `).get(result.lastInsertRowid);

    console.log(
      "NEW SELLER PRODUCT:",
      product
    );

    res.json({
      success: true,
      message:
        "Product submitted for admin approval.",
      product,
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: "Failed to add product.",
    });
  }
});

// =====================================================
// APPROVE PRODUCT
// SUPER ADMIN / MANAGER
// =====================================================

app.put(
  "/api/admin/products/:id/approve",
  requireAuth,
  requireRole(
    "super_admin",
    "manager"
  ),
  (req, res) => {
    try {
      const id = Number(req.params.id);
      const existingProduct = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);

      if (!existingProduct) {
        return res.status(404).json({ success: false, message: "Product not found." });
      }

      if (existingProduct.sellerId) {
        const seller = db.prepare(`
          SELECT s.id, k.kycStatus
          FROM sellers s
          LEFT JOIN seller_kyc k ON k.sellerId = s.id
          WHERE s.sellerCode = ? OR CAST(s.id AS TEXT) = ?
          LIMIT 1
        `).get(String(existingProduct.sellerId), String(existingProduct.sellerId));

        if (!seller || seller.kycStatus !== "Approved") {
          return res.status(403).json({
            success: false,
            code: "SELLER_KYC_REQUIRED",
            message: "Product cannot be approved until the seller KYC is approved.",
            kycStatus: seller?.kycStatus || "Pending",
          });
        }
      }

      // PAN/GST gate: a product cannot be approved while its seller's
      // tax eligibility is pending/blocked. This is what prevents a
      // non-GST seller from silently going live.
      const taxCheck = applyProductSellerTax(id);
      if (!taxCheck.ok) {
        return res.status(taxCheck.code === "NOT_FOUND" ? 404 : 409).json({
          success: false,
          code: taxCheck.code,
          message: taxCheck.message,
          blockers: taxCheck.blockers || [],
          taxProfile: taxCheck.taxProfile || null,
        });
      }

      const result = db.prepare(`
        UPDATE products
        SET status = 'Approved', rejectionReason = NULL
        WHERE id = ?
      `).run(id);

      if (result.changes === 0) {
        return res.status(404).json({
          success: false,
          message:
            "Product not found.",
        });
      }

      // Seller-entered GST rate becomes binding only here, and only when
      // no approved mapping covers the product (mapping always wins).
      approveProductGstClassification(id);

      // Re-apply the seller's tax treatment after classification approval
      // so a non-GST seller can never inherit a GST rate from a mapping.
      const finalTax = applyProductSellerTax(id);

      const product = db.prepare(`
        SELECT *
        FROM products
        WHERE id = ?
      `).get(id);

      res.json({
        success: true,
        message:
          "Product approved successfully.",
        product,
        taxProfile: finalTax.ok ? finalTax.taxProfile : taxCheck.taxProfile,
      });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message:
          "Failed to approve product.",
      });
    }
  }
);

// =====================================================
// REJECT PRODUCT
// SUPER ADMIN / MANAGER
// =====================================================

app.put(
  "/api/admin/products/:id/reject",
  requireAuth,
  requireRole(
    "super_admin",
    "manager"
  ),
  (req, res) => {
    try {
      const id = Number(req.params.id);

      const reason = String(req.body?.reason || req.body?.rejectionReason || "")
        .trim()
        .slice(0, 500);

      const result = db.prepare(`
        UPDATE products
        SET status = 'Rejected', rejectionReason = ?
        WHERE id = ?
      `).run(reason || "Rejected by admin.", id);

      if (result.changes === 0) {
        return res.status(404).json({
          success: false,
          message:
            "Product not found.",
        });
      }

      const product = db.prepare(`
        SELECT *
        FROM products
        WHERE id = ?
      `).get(id);

      res.json({
        success: true,
        message:
          "Product rejected.",
        product,
      });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message:
          "Failed to reject product.",
      });
    }
  }
);

// =====================================================
// DELETE PRODUCT
// SUPER ADMIN ONLY
// =====================================================

app.delete(
  "/api/products/:id",
  requireAuth,
  requireRole("super_admin"),
  (req, res) => {
    try {
      const id = Number(req.params.id);

      const result = db.prepare(`
        DELETE FROM products
        WHERE id = ?
      `).run(id);

      if (result.changes === 0) {
        return res.status(404).json({
          success: false,
          message:
            "Product not found.",
        });
      }

      res.json({
        success: true,
        message:
          "Product deleted.",
      });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message:
          "Failed to delete product.",
      });
    }
  }
);

// =====================================================
// SEARCH APPROVED PRODUCTS
// =====================================================

app.get(
  "/api/products/search",
  withTimeout((req, res) => {
    try {
      const search = String(
        req.query.q || ""
      )
        .toLowerCase()
        .slice(0, MAX_SEARCH_LENGTH);

      const products = filterSellableProducts(
        db.prepare(`
          SELECT *
          FROM products
          WHERE status = 'Approved'
          AND (
            LOWER(name) LIKE ?
            OR LOWER(category) LIKE ?
            OR LOWER(description) LIKE ?
            OR LOWER(shortDetails) LIKE ?
          )
          ORDER BY id DESC
        `).all(
          `%${search}%`,
          `%${search}%`,
          `%${search}%`,
          `%${search}%`
        )
      );

      res.json({
        success: true,
        products,
      });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message: "Search failed.",
      });
    }
  })
);

// =====================================================
// GET APPROVED PRODUCT BY ID
// BUYER APP (Product Detail Page — ADDITIVE)
// =====================================================
// Registered AFTER /api/products/search so the literal search path
// is never shadowed by this :id pattern. Only Approved products are
// visible — the same marketplace rule the list/search feeds apply.
// Unapproved, deleted and malformed ids all return 404 so the Buyer
// PDP can render a useful "not found / no longer available" state.

app.get(
  "/api/products/:id",
  withTimeout((req, res) => {
    const idParam = String(req.params.id || "");

    if (!/^\d+$/.test(idParam)) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    try {
      const product = db
        .prepare(`SELECT * FROM products WHERE id = ?`)
        .get(Number(idParam));

      if (!product || !isProductSellable(product)) {
        return res.status(404).json({
          success: false,
          message: "Product not found or no longer available.",
        });
      }

      // Same public mapping as the list feed: keeps every existing
      // field and syncs the ordered `images` array + primary image.
      res.json(mapPublicProduct(product));
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message: "Failed to load product.",
      });
    }
  })
);

// =====================================================
// COMPARE PRICE
// =====================================================

app.get(
  "/api/compare",
  (req, res) => {
    try {
      const search = String(
        req.query.q || ""
      ).trim();

      if (!search) {
        return res.json({
          success: false,
          message:
            "Please enter product name.",
          results: [],
        });
      }

      let product = db.prepare(`
        SELECT *
        FROM products
        WHERE status = 'Approved'
        AND LOWER(name) LIKE ?
        ORDER BY id DESC
        LIMIT 1
      `).get(
        `%${search.toLowerCase()}%`
      );

      if (product && !isProductSellable(product)) product = null;

      const productName =
        product?.name || search;

      const justBrandPrice =
        product?.price || "999";

      const compareResults = [
        {
          platform: "JustBrand",
          productName,
          image:
            product?.image ||
            "/images/product1.png",
          price: justBrandPrice,
          rating: "4.5",
          delivery:
            "Fast Delivery",
          link: "#",
          isBestPrice: false,
        },
        {
          platform: "Amazon",
          productName,
          image:
            product?.image ||
            "/images/product1.png",
          price: "949",
          rating: "4.4",
          delivery:
            "Prime Delivery",
          link: "#",
          isBestPrice: false,
        },
        {
          platform: "Flipkart",
          productName,
          image:
            product?.image ||
            "/images/product1.png",
          price: "929",
          rating: "4.3",
          delivery:
            "Free Delivery",
          link: "#",
          isBestPrice: false,
        },
        {
          platform: "Meesho",
          productName,
          image:
            product?.image ||
            "/images/product1.png",
          price: "899",
          rating: "4.2",
          delivery:
            "Standard Delivery",
          link: "#",
          isBestPrice: false,
        },
      ];

      const prices =
        compareResults.map(
          (item) =>
            Number(
              String(item.price)
                .replace("₹", "")
                .replace("Γé╣", "")
                .replace(",", "")
                .trim()
            )
        );

      const lowestPrice =
        Math.min(...prices);

      compareResults.forEach(
        (item) => {
          const price =
            Number(
              String(item.price)
                .replace("₹", "")
                .replace("Γé╣", "")
                .replace(",", "")
                .trim()
            );

          if (
            price === lowestPrice
          ) {
            item.isBestPrice = true;
          }
        }
      );

      res.json({
        success: true,
        search,
        product:
          product || null,
        results:
          compareResults,
      });
    } catch (error) {
      console.error(error);

      res.status(500).json({
        success: false,
        message:
          "Compare failed.",
      });
    }
  }
);

// =====================================================
// BUSINESS ROUTER (sellers, customers, orders, MLM)
// =====================================================
// All new business functionality is additive and mounted here.
// initBusiness() performs the additive table initialization.

initBusiness();
initDelivery();
// Seller bulk import + supplier sync tables (additive) and the
// scheduled-sync timer. Runs after initBusiness() so the products /
// sellers tables already exist.
initSellerImports();
// Supplier / manufacturer order sync, webhooks and launch status.
// Runs after initSellerImports() so the integration columns exist.
initSupplierIntegrations();
// Amazon / Flipkart / Meesho / GlowRoad connectors (additive tables) and
// their scheduled sync timer — same admin schedule as supplier sync.
initMarketplaces();
// Courier order columns migrate AFTER initBusiness() creates the
// orders table (business.js imports courier.js at module level).
initCourier();

// Supplier-linked cart items are refreshed against LIVE supplier stock
// before an order is created (fails closed when the supplier cannot
// confirm). Mounted before the order routes; all other requests pass
// straight through.
app.use(supplierCheckoutStockGuard);
// Marketplace-linked cart items are re-checked live against Amazon /
// Flipkart / GlowRoad before the order is created (fails closed).
app.use(marketplaceCheckoutStockGuard);

app.use(businessRouter);
// Delivery module (partners, assignment, OTP delivery, earnings) —
// mounted additively; all of its routes live under distinct paths.
app.use(deliveryRouter);
// Courier/logistics COMPANY partners (India Post, Ekart, Shiprocket,
// DTDC) — admin-configurable + per-order AWB/label/status. Additive,
// distinct paths; the person-based delivery workflow above is untouched.
app.use(courierRouter);
// Admin-configurable payment settings (COD/UPI/BankTransfer display
// data; DB-backed with env fallback). Additive, distinct paths.
app.use(paymentAdminRouter);
// Protected product chat (buyer ↔ seller) — additive, distinct paths.
app.use(chatRouter);
app.use(sellerImportsRouter);
app.use(supplierIntegrationsRouter);
app.use(marketplacesRouter);

async function startServer() {
  // Safe now: staff/products tables were created at module level
  // and initBusiness() has created all business tables.
  ensurePerformanceIndexes();
  // =====================================
  // CREATE DEFAULT SUPER ADMIN
  // =====================================

  const existingSuperAdmin = db.prepare(`
    SELECT id
    FROM staff
    WHERE username = ?
  `).get("superadmin");

  if (!existingSuperAdmin) {
    const passwordHash =
      await hashPassword(
        "JustBrand@2026"
      );

    db.prepare(`
      INSERT INTO staff (
        name,
        username,
        passwordHash,
        role,
        status,
        permissions,
        createdAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "JustBrand Super Admin",
      "superadmin",
      passwordHash,
      "super_admin",
      "active",
      JSON.stringify({
        all: true,
        staffManagement: true,
        productApproval: true,
        finance: true,
        payments: true,
      }),
      new Date().toISOString()
    );

    console.log(
      "Default Super Admin created."
    );
  }

  // =====================================
  // HOSTINGER PORT
  // =====================================

  const PORT =
    Number(process.env.PORT) || 5000;

  app.listen(
    PORT,
    process.env.JB_TEST_LOCAL === "1" ? "127.0.0.1" : "0.0.0.0",
    () => {
      console.log(
        "====================================="
      );
      console.log(
        "JustBrand Backend running"
      );
      console.log(
        `Port: ${PORT}`
      );
      console.log(
        "====================================="
      );
    }
  );
}

// =====================================
// START APPLICATION
// =====================================

startServer().catch((error) => {
  console.error(
    "SERVER START ERROR:",
    error
  );

  process.exit(1);
});

