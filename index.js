import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";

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

// ---------- Health ----------
app.get("/", (req, res) => res.json({ success: true, message: "PizzaHub API running" }));


connectToMongoDB().catch((e) => console.error("Mongo connect failed:", e.message));
if (process.env.VERCEL !== "1") {
  app.listen(port, () => console.log(`Server is running on port ${port}`));
}
export default app;

