import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Stripe from "stripe";

const app = express();
const port = process.env.PORT || 8000;
const CLIENT_URL = ((process.env.CLIENT_URL || "http://localhost:3000").startsWith("http")
  ? process.env.CLIENT_URL
  : `http://${process.env.CLIENT_URL}`
).replace(/\/$/, "");
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID || "price_1UmZ8gCbPBQdlhLAu3Hndnhc";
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

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// ---------- MongoDB: cached singleton client ----------
// One client per process, connect() promise shared across concurrent
// requests. A closed client (hasBeenClosed) is replaced — a closed
// MongoClient can never reconnect — and a failed connect clears the cache
// so the next request retries instead of reusing a rejected promise.
// The shared client is never closed by application code.
if (!process.env.MONGODB_URI) {
  throw new Error("MONGODB_URI environment variable is not set");
}
let client = new MongoClient(process.env.MONGODB_URI);
let dbPromise = null;
async function getDb() {
  if (client.s?.hasBeenClosed) {
    client = new MongoClient(process.env.MONGODB_URI);
    dbPromise = null;
  }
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
    }).catch((err) => {
      dbPromise = null;
      throw err;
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

// ---------- Menu items: vendor ----------
function validateItemBody(b, partial = false) {
  if (!partial || b.itemName !== undefined) if (!b.itemName?.trim()) return "Item name is required";
  if (!partial || b.category !== undefined) if (!CATEGORIES.includes(b.category)) return "Valid category is required";
  if (!partial || b.description !== undefined) if (!b.description?.trim()) return "Description is required";
  if (!partial || b.price !== undefined) if (!(Number(b.price) > 0)) return "Valid price is required";
  if (!partial || b.location !== undefined) if (!b.location?.trim()) return "Location is required";
  if (!partial || b.images !== undefined) if (!Array.isArray(b.images) || !b.images.length) return "At least one image is required";
  return null;
}
app.post("/api/menu-items", verifyToken, verifyVendor, async (req, res) => {
  try {
    const err = validateItemBody(req.body);
    if (err) return bad(res, 400, err);
    const db = await getDb();
    if (!isPremium(req.user)) {
      const count = await activeItemCount(db, req.dbUserId, ["pending"]);
      if (count >= 3) return bad(res, 403, "Free plan limit reached (3 active items). Upgrade to Premium for unlimited items.");
    }
    const doc = {
      vendorId: req.dbUserId,
      itemName: req.body.itemName.trim(),
      category: req.body.category,
      description: req.body.description.trim(),
      price: Number(req.body.price),
      location: req.body.location.trim(),
      images: req.body.images,
      businessName: req.user.businessName || req.user.name,
      status: "pending",
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { insertedId } = await db.collection("menuItems").insertOne(doc);
    const [one] = await enrichItems(db, [{ ...doc, _id: insertedId }]);
    res.status(201).json({ success: true, data: one });
  } catch (e) { console.error(e); bad(res, 500, "Failed to create menu item"); }
});

async function ownItem(req, res) {
  const db = await getDb();
  const item = await db.collection("menuItems").findOne({ _id: oid(req.params.id) || req.params.id });
  if (!item) { bad(res, 404, "Menu item not found"); return null; }
  if (String(item.vendorId) !== req.dbUserId && req.user.role !== "admin") { bad(res, 403, "Forbidden: not your item"); return null; }
  return { db, item };
}
app.patch("/api/menu-items/:id", verifyToken, verifyVendor, async (req, res) => {
  const ctx = await ownItem(req, res); if (!ctx) return;
  const { db, item } = ctx;
  const err = validateItemBody(req.body, true);
  if (err) return bad(res, 400, err);
  const set = { updatedAt: new Date() };
  for (const k of ["itemName", "category", "description", "location"]) if (req.body[k] !== undefined) set[k] = typeof req.body[k] === "string" ? req.body[k].trim() : req.body[k];
  if (req.body.price !== undefined) set.price = Number(req.body.price);
  if (req.body.images !== undefined) set.images = req.body.images;
  if (typeof req.body.isActive === "boolean") set.isActive = req.body.isActive;
  const substantive = ["itemName", "category", "description", "price", "location", "images"].some((k) => req.body[k] !== undefined);
  if (substantive && item.status === "approved") set.status = "pending";
  await db.collection("menuItems").updateOne({ _id: item._id }, { $set: set });
  const [one] = await enrichItems(db, [await db.collection("menuItems").findOne({ _id: item._id })]);
  res.json({ success: true, data: one });
});
app.delete("/api/menu-items/:id", verifyToken, verifyVendor, async (req, res) => {
  const ctx = await ownItem(req, res); if (!ctx) return;
  await ctx.db.collection("menuItems").deleteOne({ _id: ctx.item._id });
  res.json({ success: true, message: "Menu item deleted" });
});

// ---------- Menu items: admin ----------
app.get("/api/admin/menu-items", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const { search = "", category = "", status = "" } = req.query;
  const q = {};
  if (search) q.itemName = { $regex: escRe(search), $options: "i" };
  if (category) q.category = category;
  if (status) q.status = status;
  const items = await db.collection("menuItems").find(q).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ success: true, data: await enrichItems(db, items) });
});
app.patch("/api/admin/menu-items/:id", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const { status } = req.body;
  if (!["pending", "approved", "rejected", "inactive"].includes(status)) return bad(res, 400, "Invalid status");
  const item = await db.collection("menuItems").findOne({ _id: oid(req.params.id) || req.params.id });
  if (!item) return bad(res, 404, "Menu item not found");
  if (status === "approved") {
    const vendor = await findUserById(db, item.vendorId);
    if (vendor && !isPremium(normalizeUser(vendor)) && item.isActive !== false) {
      const count = await activeItemCount(db, item.vendorId);
      if (count >= 3 && item.status !== "approved") return bad(res, 403, "Vendor is on the Free plan and already has 3 active items");
    }
  }
  const set = { status, updatedAt: new Date() };
  if (typeof req.body.isActive === "boolean") set.isActive = req.body.isActive;
  await db.collection("menuItems").updateOne({ _id: item._id }, { $set: set });
  const [one] = await enrichItems(db, [await db.collection("menuItems").findOne({ _id: item._id })]);
  res.json({ success: true, data: one });
});
app.delete("/api/admin/menu-items/:id", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const r = await db.collection("menuItems").deleteOne({ _id: oid(req.params.id) || req.params.id });
  if (!r.deletedCount) return bad(res, 404, "Menu item not found");
  res.json({ success: true, message: "Menu item deleted" });
});

// ---------- Orders ----------
app.post("/api/orders", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { itemId, deliveryDate, deliveryAddress, message = "" } = req.body;
    if (!itemId || !deliveryDate || !deliveryAddress?.trim()) return bad(res, 400, "Item, delivery date and address are required");
    const date = new Date(deliveryDate);
    if (isNaN(date) || date < new Date(new Date().toDateString())) return bad(res, 400, "Delivery date cannot be in the past");
    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id: oid(itemId) || itemId });
    if (!item || !isPublicItem(item)) return bad(res, 404, "Menu item not found or unavailable");
    if (String(item.vendorId) === req.dbUserId) return bad(res, 403, "You cannot order your own item");
    const dup = await db.collection("orders").findOne({
      customerId: req.dbUserId, itemId: String(item._id),
      deliveryDate: date.toISOString().slice(0, 10), status: { $in: ["pending", "accepted"] },
    });
    if (dup) return bad(res, 409, "You already have an active order for this item on that date");
    const doc = {
      itemId: String(item._id), vendorId: String(item.vendorId), customerId: req.dbUserId,
      itemName: item.itemName, itemImage: item.images?.[0] || "", price: item.price,
      businessName: item.businessName || "", deliveryDate: date.toISOString().slice(0, 10),
      deliveryAddress: deliveryAddress.trim(), message: String(message || ""), status: "pending",
      createdAt: new Date(),
    };
    const { insertedId } = await db.collection("orders").insertOne(doc);
    const [one] = await enrichOrders(db, [{ ...doc, _id: insertedId }]);
    res.status(201).json({ success: true, data: one });
  } catch (e) { console.error(e); bad(res, 500, "Failed to place order"); }
});
app.get("/api/orders/customer/my", verifyToken, verifyCustomer, async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ customerId: req.dbUserId }).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, data: await enrichOrders(db, orders) });
});
app.get("/api/orders/vendor/my", verifyToken, verifyVendor, async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ vendorId: req.dbUserId }).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, data: await enrichOrders(db, orders) });
});
app.get("/api/admin/orders", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({}).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ success: true, data: await enrichOrders(db, orders) });
});
app.get("/api/orders/:id", verifyToken, async (req, res) => {
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: oid(req.params.id) || req.params.id });
  if (!order) return bad(res, 404, "Order not found");
  const involved = [String(order.customerId), String(order.vendorId)].includes(req.dbUserId) || req.user.role === "admin";
  if (!involved) return bad(res, 403, "Forbidden");
  const [one] = await enrichOrders(db, [order]);
  res.json({ success: true, data: one });
});
app.patch("/api/orders/customer/:id/cancel", verifyToken, verifyCustomer, async (req, res) => {
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: oid(req.params.id) || req.params.id });
  if (!order) return bad(res, 404, "Order not found");
  if (String(order.customerId) !== req.dbUserId) return bad(res, 403, "Forbidden");
  if (order.status !== "pending") return bad(res, 400, "Only pending orders can be cancelled");
  await db.collection("orders").updateOne({ _id: order._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
  const [one] = await enrichOrders(db, [await db.collection("orders").findOne({ _id: order._id })]);
  res.json({ success: true, data: one });
});
app.patch("/api/orders/vendor/:id", verifyToken, verifyVendor, async (req, res) => {
  const { status } = req.body;
  if (!["accepted", "rejected"].includes(status)) return bad(res, 400, "Invalid status");
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: oid(req.params.id) || req.params.id });
  if (!order) return bad(res, 404, "Order not found");
  if (String(order.vendorId) !== req.dbUserId) return bad(res, 403, "Forbidden");
  if (order.status !== "pending") return bad(res, 400, "Only pending orders can be accepted or rejected");
  await db.collection("orders").updateOne({ _id: order._id }, { $set: { status, updatedAt: new Date() } });
  const [one] = await enrichOrders(db, [await db.collection("orders").findOne({ _id: order._id })]);
  res.json({ success: true, data: one });
});

// ---------- Stripe (Premium only; no webhook per mentor guidance) ----------
app.post("/api/stripe/create-checkout-session", verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!stripe) return bad(res, 500, "Stripe is not configured");
    if (isPremium(req.user)) return bad(res, 400, "Premium is already active");
    const price = await stripe.prices.retrieve(STRIPE_PRICE_ID);
    const session = await stripe.checkout.sessions.create({
      mode: price.type === "recurring" ? "subscription" : "payment",
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      success_url: `${CLIENT_URL}/dashboard/vendor/subscription?session_id={CHECKOUT_SESSION_ID}&status=success`,
      cancel_url: `${CLIENT_URL}/dashboard/vendor/subscription?status=cancelled`,
      metadata: { vendorId: req.dbUserId, vendorEmail: req.user.email, plan: "premium" },
      client_reference_id: req.dbUserId,
    });
    res.json({ success: true, url: session.url, sessionId: session.id });
  } catch (e) { console.error("stripe session:", e.message); bad(res, 500, "Failed to create checkout session"); }
});
app.post("/api/stripe/verify-success", verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!stripe) return bad(res, 500, "Stripe is not configured");
    const { sessionId } = req.body;
    if (!sessionId) return bad(res, 400, "sessionId is required");
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.vendorId !== req.dbUserId)
      return bad(res, 403, "Forbidden: session does not belong to you");
    const paid = session.payment_status === "paid" || session.status === "complete";
    if (!paid) return bad(res, 402, "Payment not completed");
    const db = await getDb();
    let expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    if (session.subscription) {
      try {
        const sub = await stripe.subscriptions.retrieve(session.subscription);
        const item = sub.items?.data?.[0];
        const end = item?.current_period_end || sub.current_period_end;
        if (end) expiresAt = new Date(end * 1000);
      } catch {}
    }
    const tx = {
      vendorId: req.dbUserId, plan: "premium",
      amount: (session.amount_total ?? 0) / 100,
      currency: (session.currency || "usd").toUpperCase(),
      stripeSessionId: session.id,
      stripeSubscriptionId: session.subscription || null,
      stripePaymentIntentId: session.payment_intent || null,
      status: "succeeded", createdAt: new Date(),
    };
    await db.collection("transactions").updateOne(
      { stripeSessionId: session.id },
      { $setOnInsert: tx },
      { upsert: true }
    );
    await db.collection("user").updateOne(
      { _id: oid(req.dbUserId) },
      { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: expiresAt } }
    );
    res.json({ success: true, data: normalizeUser(await findUserById(db, req.dbUserId)), transaction: tx });
  } catch (e) { console.error("stripe verify:", e.message); bad(res, 500, "Failed to verify payment"); }
});
app.get("/api/stripe/subscription", verifyToken, verifyVendor, (req, res) =>
  res.json({ success: true, data: { plan: req.user.subscriptionPlan, isPremium: isPremium(req.user), expiresAt: req.user.subscriptionExpiresAt } }));

// ---------- Stats ----------
app.get("/api/stats/customer", verifyToken, verifyCustomer, async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ customerId: req.dbUserId }).toArray();
  const count = (s) => orders.filter((o) => o.status === s).length;
  res.json({ success: true, data: { totalOrders: orders.length, pending: count("pending"), accepted: count("accepted"), rejected: count("rejected"), cancelled: count("cancelled") } });
});
app.get("/api/stats/vendor", verifyToken, verifyVendor, async (req, res) => {
  const db = await getDb();
  const items = await db.collection("menuItems").find({ vendorId: req.dbUserId }).toArray();
  const orders = await db.collection("orders").find({ vendorId: req.dbUserId }).toArray();
  res.json({
    success: true,
    data: {
      totalItems: items.length,
      activeItems: items.filter(isPublicItem).length,
      pendingItems: items.filter((i) => i.status === "pending").length,
      pendingOrders: orders.filter((o) => o.status === "pending").length,
      acceptedOrders: orders.filter((o) => o.status === "accepted").length,
      plan: req.user.subscriptionPlan,
    },
  });
});
app.get("/api/stats/admin", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const users = await db.collection("user").find({}).toArray();
  const items = await db.collection("menuItems").find({}).toArray();
  const byCat = {};
  items.forEach((i) => { byCat[i.category] = (byCat[i.category] || 0) + 1; });
  res.json({
    success: true,
    data: {
      totalUsers: users.length,
      totalVendors: users.filter((u) => u.role === "vendor").length,
      totalCustomers: users.filter((u) => u.role === "customer").length,
      totalAdmins: users.filter((u) => u.role === "admin").length,
      totalItems: items.length,
      pendingItems: items.filter((i) => i.status === "pending").length,
      approvedItems: items.filter((i) => i.status === "approved").length,
      totalOrders: await db.collection("orders").countDocuments(),
      totalTransactions: await db.collection("transactions").countDocuments(),
      totalRevenue: (await db.collection("transactions").find({ status: "succeeded" }).toArray()).reduce((s, t) => s + (t.amount || 0), 0),
      itemsByCategory: byCat,
    },
  });
});

// ---------- Admin users & transactions ----------
app.get("/api/admin/users", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const { search = "", role = "" } = req.query;
  const q = {};
  if (role) q.role = role;
  if (search) q.$or = [{ name: { $regex: escRe(search), $options: "i" } }, { email: { $regex: escRe(search), $options: "i" } }];
  const users = await db.collection("user").find(q).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ success: true, data: users.map(normalizeUser) });
});
app.get("/api/admin/transactions", verifyToken, verifyAdmin, async (req, res) => {
  const db = await getDb();
  const txs = await db.collection("transactions").find({}).sort({ createdAt: -1 }).limit(200).toArray();
  const enriched = await Promise.all(txs.map(async (t) => {
    const v = await findUserById(db, t.vendorId);
    return { ...t, _id: String(t._id), vendor: v ? normalizeUser(v) : null };
  }));
  res.json({ success: true, data: enriched });
});

app.use((req, res) => bad(res, 404, "Route not found"));
app.use((err, req, res, next) => { console.error(err); bad(res, 500, "Server error"); });

connectToMongoDB().catch((e) => console.error("Mongo connect failed:", e.message));
if (process.env.VERCEL !== "1") {
  app.listen(port, () => console.log(`Server is running on port ${port}`));
}
export default app;

