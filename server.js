
const express = require("express");
const { Pool } = require("pg");
const QRCode = require("qrcode");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const APP_USER = process.env.APP_USER || "forgetful";
const APP_PASSWORD = process.env.APP_PASSWORD;
const DATABASE_URL = process.env.DATABASE_URL;

if (!APP_PASSWORD || APP_PASSWORD.length < 14) {
  throw new Error("APP_PASSWORD must be at least 14 characters.");
}
if (!DATABASE_URL) throw new Error("DATABASE_URL is required.");

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false } : undefined
});

app.use(express.json({ limit: "2mb" }));

const categories = [
  "Candles", "Wax Melts", "Room Sprays", "Goat Milk Soap",
  "Beeswax Soap", "Lotion Bars", "Car Diffusers", "Cologne",
  "3D Prints", "Other Products"
];

const locations = ["Home", "Storage"];

app.use((req, res, next) => {
  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");

  if (scheme !== "Basic" || !encoded) {
    res.set("WWW-Authenticate", 'Basic realm="Forgetful Candles Inventory"');
    return res.status(401).send("Login required");
  }

  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const split = decoded.indexOf(":");
  const user = decoded.slice(0, split);
  const password = decoded.slice(split + 1);
  const a = Buffer.from(password);
  const b = Buffer.from(APP_PASSWORD);

  const valid = a.length === b.length &&
    crypto.timingSafeEqual(a, b);

  if (split < 0 || user !== APP_USER || !valid) {
    res.set("WWW-Authenticate", 'Basic realm="Forgetful Candles Inventory"');
    return res.status(401).send("Invalid login");
  }
  next();
});

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Other Products',
      scent TEXT DEFAULT '',
      sku TEXT UNIQUE,
      barcode TEXT UNIQUE,
      location TEXT NOT NULL DEFAULT 'Home',
      quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
      low_stock_threshold INTEGER NOT NULL DEFAULT 5,
      unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
      retail_price NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      change_qty INTEGER NOT NULL,
      old_qty INTEGER NOT NULL,
      new_qty INTEGER NOT NULL,
      reason TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

const txt = v => typeof v === "string" ? v.trim() : "";
const num = (v, fallback = 0) =>
  Number.isFinite(Number(v)) ? Number(v) : fallback;

app.get("/api/categories", (req, res) => {
  res.json(categories);
});

app.get("/api/dashboard", async (req, res, next) => {
  try {
    const r = await pool.query(`
      SELECT COUNT(*)::int AS products,
      COALESCE(SUM(quantity),0)::int AS units,
      COUNT(*) FILTER (
        WHERE quantity <= low_stock_threshold
      )::int AS low_stock,
      COALESCE(SUM(quantity * unit_cost),0)::numeric AS inventory_cost
      FROM products
    `);
    res.json(r.rows[0]);
  } catch (e) { next(e); }
});

app.get("/api/products", async (req, res, next) => {
  try {
    const q = "%" + txt(req.query.q) + "%";
    const category = txt(req.query.category);

    const r = await pool.query(`
      SELECT * FROM products
      WHERE (
        name ILIKE $1 OR COALESCE(sku,'') ILIKE $1
        OR COALESCE(barcode,'') ILIKE $1
        OR COALESCE(scent,'') ILIKE $1 OR id::text ILIKE $1
      )
      AND ($2 = '' OR category = $2)
      ORDER BY name
    `, [q, category]);

    res.json(r.rows);
  } catch (e) { next(e); }
});

app.post("/api/products", async (req, res, next) => {
  try {
    const b = req.body;
    const name = txt(b.name);

    if (!name) return res.status(400).json({
      error: "Product name is required."
    });

    const category = categories.includes(txt(b.category))
      ? txt(b.category) : "Other Products";

    const location = locations.includes(txt(b.location))
      ? txt(b.location) : "Home";

    const quantity = num(b.quantity);
    if (!Number.isInteger(quantity) || quantity < 0) {
      return res.status(400).json({
        error: "Quantity must be a non-negative whole number."
      });
    }

    const sku = txt(b.sku) ||
      "FC-" + crypto.randomBytes(4).toString("hex").toUpperCase();

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const r = await client.query(`
        INSERT INTO products
        (name,category,scent,sku,barcode,location,quantity,
         low_stock_threshold,unit_cost,retail_price,notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        RETURNING *
      `, [
        name, category, txt(b.scent), sku, txt(b.barcode) || null,
        location, quantity,
        Math.max(0, Math.floor(num(b.low_stock_threshold, 5))),
        Math.max(0, num(b.unit_cost)),
        Math.max(0, num(b.retail_price)),
        txt(b.notes)
      ]);

      if (quantity > 0) {
        await client.query(`
          INSERT INTO stock_movements
          (product_id,change_qty,old_qty,new_qty,reason,note)
          VALUES ($1,$2,0,$2,'Initial stock','Product created')
        `, [r.rows[0].id, quantity]);
      }

      await client.query("COMMIT");
      res.status(201).json(r.rows[0]);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  } catch (e) { next(e); }
});

app.patch("/api/products/:id", async (req, res, next) => {
  try {
    const b = req.body;
    const name = txt(b.name);

    if (!name) return res.status(400).json({
      error: "Product name is required."
    });

    const category = categories.includes(txt(b.category))
      ? txt(b.category) : "Other Products";

    const location = locations.includes(txt(b.location))
      ? txt(b.location) : "Home";

    const r = await pool.query(`
      UPDATE products SET
      name=$1, category=$2, scent=$3, sku=$4, barcode=$5,
      location=$6, low_stock_threshold=$7, unit_cost=$8,
      retail_price=$9, notes=$10, updated_at=NOW()
      WHERE id=$11 RETURNING *
    `, [
      name, category, txt(b.scent), txt(b.sku) || null,
      txt(b.barcode) || null, location,
      Math.max(0, Math.floor(num(b.low_stock_threshold, 5))),
      Math.max(0, num(b.unit_cost)),
      Math.max(0, num(b.retail_price)),
      txt(b.notes), req.params.id
    ]);

    if (!r.rowCount) return res.status(404).json({
      error: "Product not found."
    });

    res.json(r.rows[0]);
  } catch (e) { next(e); }
});

app.post("/api/products/:id/adjust", async (req, res, next) => {
  const client = await pool.connect();

  try {
    const change = num(req.body.change_qty);

    if (!Number.isInteger(change) || change === 0) {
      return res.status(400).json({
        error: "Enter a non-zero whole-number adjustment."
      });
    }

    await client.query("BEGIN");

    const found = await client.query(
      "SELECT * FROM products WHERE id=$1 FOR UPDATE",
      [req.params.id]
    );

    if (!found.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Product not found." });
    }

    const oldQty = found.rows[0].quantity;
    const newQty = oldQty + change;

    if (newQty < 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Stock cannot be less than zero."
      });
    }

    const updated = await client.query(
      "UPDATE products SET quantity=$1,updated_at=NOW() WHERE id=$2 RETURNING *",
      [newQty, req.params.id]
    );

    await client.query(`
      INSERT INTO stock_movements
      (product_id,change_qty,old_qty,new_qty,reason,note)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [
      req.params.id, change, oldQty, newQty,
      txt(req.body.reason) || "Manual adjustment",
      txt(req.body.note)
    ]);

    await client.query("COMMIT");
    res.json(updated.rows[0]);
  } catch (e) {
    await client.query("ROLLBACK");
    next(e);
  } finally {
    client.release();
  }
});

app.delete("/api/products/:id", async (req, res, next) => {
  try {
    const r = await pool.query(
      "DELETE FROM products WHERE id=$1 RETURNING id",
      [req.params.id]
    );

    if (!r.rowCount) return res.status(404).json({
      error: "Product not found."
    });

    res.json({ success: true });
  } catch (e) { next(e); }
});

app.get("/api/products/:id/history", async (req, res, next) => {
  try {
    const r = await pool.query(`
      SELECT * FROM stock_movements
      WHERE product_id=$1 ORDER BY created_at DESC
    `, [req.params.id]);

    res.json(r.rows);
  } catch (e) { next(e); }
});

app.get("/api/products/:id/qr", async (req, res, next) => {
  try {
    const r = await pool.query(
      "SELECT id,name,sku FROM products WHERE id=$1",
      [req.params.id]
    );

    if (!r.rowCount) return res.status(404).json({
      error: "Product not found."
    });

    const p = r.rows[0];
    const dataUrl = await QRCode.toDataURL("FCINV:" + p.id);

    res.json({ name: p.name, sku: p.sku, dataUrl });
  } catch (e) { next(e); }
});

app.get("/api/export.csv", async (req, res, next) => {
  try {
    const r = await pool.query(`
      SELECT name,category,scent,sku,barcode,location,quantity,
      low_stock_threshold,unit_cost,retail_price,notes
      FROM products ORDER BY name
    `);

    const cols = Object.keys(r.rows[0] || {
      name:"",category:"",scent:"",sku:"",barcode:"",
      location:"",quantity:"",low_stock_threshold:"",
      unit_cost:"",retail_price:"",notes:""
    });

    const escapeCsv = v =>
      '"' + String(v ?? "").replace(/"/g, '""') + '"';

    const csv = [
      cols.join(","),
      ...r.rows.map(row =>
        cols.map(k => escapeCsv(row[k])).join(",")
      )
    ].join("\r\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="forgetful-candles-inventory.csv"'
    );
    res.send("\uFEFF" + csv);
  } catch (e) { next(e); }
});

app.use(express.static(__dirname));

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use((err, req, res, next) => {
  console.error(err);

  if (err.code === "23505") {
    return res.status(409).json({
      error: "That SKU or barcode is already assigned."
    });
  }

  res.status(500).json({
    error: "Something went wrong. Please try again."
  });
});

initializeDatabase().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log("Forgetful Candles Inventory running on port " + PORT);
  });
}).catch(err => {
  console.error("Database initialization failed:", err);
  process.exit(1);
});
