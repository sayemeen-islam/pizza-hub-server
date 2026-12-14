import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const app = express();
const port = process.env.PORT || 8000;
const CLIENT_URL = ((process.env.CLIENT_URL || "http://localhost:3000").startsWith("http")
  ? process.env.CLIENT_URL
  : `http://${process.env.CLIENT_URL}`
).replace(/\/$/, "");
const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

app.use(cors({ origin: CLIENT_URL, credentials: true }));
app.use(express.json());


// ---------- MongoDB: cached singleton client ----------
const client = new MongoClient(process.env.MONGODB_URI);
let dbPromise = null;
async function getDb() {
  if (!dbPromise) {
    dbPromise = client.connect().then(async (c) => {
      const db = c.db("PizzaHub");
      await Promise.all([
        db.collection("menuItems").createIndex({ vendorId: 1, createdAt: -1 }),
        db.collection("menuItems").createIndex({ status: 1, category: 1 }),
        db.collection("menuItems").createIndex({ itemName: "text", description: "text", location: 1 }),
        db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ vendorId: 1, status: 1 }),
        db.collection("orders").createIndex({ itemId: 1, deliveryDate: 1 }),
        db.collection("transactions").createIndex({ stripeSessionId: 1 }, { unique: true }),
        db.collection("transactions").createIndex({ vendorId: 1, createdAt: -1 }),
      ]).catch((e) => console.error("index creation:", e.message));
      return db;
    });
  }
  return dbPromise;
}
export async function connectToMongoDB() {
  await getDb();
  console.log("Connected to MongoDB (PizzaHub)");
  return client;
}

// ---------- Helpers ----------
const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(id) : null);
const uidStr = (u) => String(u?._id ?? u?.id ?? "");
function normalizeUser(u) {
  if (!u) return null;
  const now = new Date();
  const expired = u.subscriptionPlan === "premium" && u.subscriptionExpiresAt && new Date(u.subscriptionExpiresAt) < now;
  return {
    id: uidStr(u),
    _id: uidStr(u),
    name: u.name || "",
    email: u.email || "",
    image: u.image || "",
    role: u.role || "customer",
    isBlocked: Boolean(u.isBlocked),
    businessName: u.businessName || "",
    subscriptionPlan: expired ? "free" : u.subscriptionPlan || "free",
    subscriptionExpiresAt: u.subscriptionExpiresAt || null,
    createdAt: u.createdAt || null,
  };
}
const isPremium = (u) => u?.subscriptionPlan === "premium" && (!u.subscriptionExpiresAt || new Date(u.subscriptionExpiresAt) > new Date());
const isPublicItem = (i) => i.status === "approved" && i.isActive !== false;

async function findUserById(db, id) {
  const o = oid(id);
  if (o) { const u = await db.collection("user").findOne({ _id: o }); if (u) return u; }
  return db.collection("user").findOne({ _id: id });
}
async function enrichItems(db, items) {
  const vendorIds = [...new Set(items.map((i) => String(i.vendorId)))];
  const vendors = await db.collection("user").find({ _id: { $in: vendorIds.flatMap((v) => [oid(v), v].filter(Boolean)) } }).toArray();
  const map = new Map(vendors.map((v) => [uidStr(v), v]));
  return items.map((i) => {
    const v = map.get(String(i.vendorId));
    const vu = v ? normalizeUser(v) : null;
    return {
      ...i,
      _id: String(i._id),
      vendorId: String(i.vendorId),
      vendorName: vu?.name || "",
      businessName: i.businessName || vu?.businessName || vu?.name || "",
      vendorImage: vu?.image || "",
      vendorSubscriptionPlan: vu?.subscriptionPlan || "free",
    };
  });
}
async function enrichOrders(db, orders) {
  const [custIds, itemIds] = [[...new Set(orders.map((o) => String(o.customerId)))], [...new Set(orders.map((o) => String(o.itemId)))]];
  const custs = await db.collection("user").find({ _id: { $in: custIds.flatMap((v) => [oid(v), v].filter(Boolean)) } }).toArray();
  const items = await db.collection("menuItems").find({ _id: { $in: itemIds.flatMap((v) => [oid(v), v].filter(Boolean)) } }).toArray();
  const cm = new Map(custs.map((c) => [uidStr(c), normalizeUser(c)]));
  const im = new Map(items.map((i) => [String(i._id), i]));
  return orders.map((o) => ({
    ...o, _id: String(o._id), itemId: String(o.itemId), vendorId: String(o.vendorId), customerId: String(o.customerId),
    customer: cm.get(String(o.customerId)) || null,
    item: im.get(String(o.itemId)) ? { ...im.get(String(o.itemId)), _id: String(im.get(String(o.itemId))._id) } : null,
  }));
}
const bad = (res, code, msg) => res.status(code).json({ success: false, message: msg });
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------- Auth middleware ----------
const JWKS = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`));
async function verifyToken(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return bad(res, 401, "Unauthorized: token missing");
  let payload;
  try {
    ({ payload } = await jwtVerify(token, JWKS, { issuer: CLIENT_URL, audience: CLIENT_URL }));
  } catch {
    return bad(res, 401, "Unauthorized: invalid or expired token");
  }
  try {
    const db = await getDb();
    const user = await findUserById(db, payload.sub);
    if (!user) return bad(res, 401, "Unauthorized: user not found");
    if (user.isBlocked) return bad(res, 403, "Forbidden: account is blocked");
    req.user = normalizeUser(user);
    req.dbUserId = uidStr(user);
    next();
  } catch (e) {
    console.error(e);
    bad(res, 500, "Server error during authentication");
  }
}
const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : bad(res, 403, "Forbidden: insufficient role");
const verifyCustomer = requireRole("customer");
const verifyVendor = requireRole("vendor");
const verifyAdmin = requireRole("admin");

async function activeItemCount(db, vendorId, extraStatuses = []) {
  return db.collection("menuItems").countDocuments({
    vendorId: String(vendorId),
    isActive: { $ne: false },
    status: { $in: ["approved", ...extraStatuses] },
  });
}

// ---------- Health ----------
app.get("/", (req, res) => res.json({ success: true, message: "PizzaHub API running" }));

// ---------- Users ----------
app.get("/api/users/me", verifyToken, (req, res) => res.json({ success: true, data: req.user }));
app.patch("/api/users/me", verifyToken, async (req, res) => {
  const allowed = {};
  if (typeof req.body.name === "string" && req.body.name.trim()) allowed.name = req.body.name.trim();
  if (typeof req.body.image === "string") allowed.image = req.body.image;
  if (req.user.role === "vendor" && typeof req.body.businessName === "string") allowed.businessName = req.body.businessName.trim();
  if (!Object.keys(allowed).length) return bad(res, 400, "Nothing to update");
  const db = await getDb();
  await db.collection("user").updateOne({ _id: oid(req.dbUserId) }, { $set: allowed });
  res.json({ success: true, data: normalizeUser(await findUserById(db, req.dbUserId)) });
});

// ---------- Menu items: public ----------
app.get("/api/menu-items", async (req, res) => {
  try {
    const db = await getDb();
    const { search = "", category = "", location = "", sortBy = "newest", order, page = 1, limit = 12, featured } = req.query;
    const q = { status: "approved", isActive: { $ne: false } };
    if (search) q.itemName = { $regex: escRe(search), $options: "i" };
    if (category) q.category = category;
    if (location) q.location = { $regex: escRe(location), $options: "i" };
    if (req.query.minPrice !== undefined || req.query.maxPrice !== undefined) {
      q.price = {};
      if (req.query.minPrice) q.price.$gte = Number(req.query.minPrice);
      if (req.query.maxPrice) q.price.$lte = Number(req.query.maxPrice);
    }
    let sort = { createdAt: -1 };
    if (sortBy === "price") sort = { price: order === "desc" ? -1 : 1 };
    else if (sortBy === "name") sort = { itemName: 1 };
    if (featured) sort = { vendorSubscriptionPlan: -1, ...sort };
    const p = Math.max(1, Number(page) || 1), l = Math.min(48, Math.max(1, Number(limit) || 12));
    const total = await db.collection("menuItems").countDocuments(q);
    let items = await db.collection("menuItems").find(q).sort(sort).skip((p - 1) * l).limit(l).toArray();
    items = await enrichItems(db, items);
    if (featured) items.sort((a, b) => (b.vendorSubscriptionPlan === "premium") - (a.vendorSubscriptionPlan === "premium"));
    res.json({ success: true, data: items, pagination: { page: p, limit: l, total, totalPages: Math.ceil(total / l) } });
  } catch (e) { console.error(e); bad(res, 500, "Failed to load menu items"); }
});

app.get("/api/menu-items/my", verifyToken, verifyVendor, async (req, res) => {
  const db = await getDb();
  const items = await db.collection("menuItems").find({ vendorId: req.dbUserId }).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, data: await enrichItems(db, items) });
});

app.get("/api/menu-items/:id", async (req, res) => {
  try {
    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id: oid(req.params.id) || req.params.id });
    if (!item) return bad(res, 404, "Menu item not found");
    if (!isPublicItem(item)) {
      // non-public: only owner/admin, and they must present a valid token
      const token = (req.headers.authorization || "").replace("Bearer ", "");
      if (!token) return bad(res, 404, "Menu item not found");
      try {
        const { payload } = await jwtVerify(token, JWKS, { issuer: CLIENT_URL, audience: CLIENT_URL });
        if (String(payload.sub) !== String(item.vendorId)) {
          const u = await findUserById(db, payload.sub);
          if (u?.role !== "admin") return bad(res, 404, "Menu item not found");
        }
      } catch { return bad(res, 404, "Menu item not found"); }
    }
    const [one] = await enrichItems(db, [item]);
    res.json({ success: true, data: one });
  } catch (e) { console.error(e); bad(res, 500, "Failed to load menu item"); }
});

app.use((req, res) => bad(res, 404, "Route not found"));
app.use((err, req, res, next) => { console.error(err); bad(res, 500, "Server error"); });

connectToMongoDB().catch((e) => console.error("Mongo connect failed:", e.message));
if (process.env.VERCEL !== "1") {
  app.listen(port, () => console.log(`Server is running on port ${port}`));
}
export default app;

