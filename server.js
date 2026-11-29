const express = require("express");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const storage = require("./storage");
const auth = require("./auth");

const app = express();
const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");   // do not advertise the framework
app.set("trust proxy", 1);     // Render sits in front: use its forwarded address and protocol

// Basic security headers on every response.
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",            // the browser must not guess file types
    "X-Frame-Options": "DENY",                      // the app cannot be placed inside another site's frame
    "Referrer-Policy": "no-referrer"
  });
  if (req.secure) res.set("Strict-Transport-Security", "max-age=15552000");   // HTTPS only (180 days)
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");     // never cache API data
  next();
});

app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Products are stored with category_id / supplier_id (Task 1 data model), but the
// API keeps using names so the front end and the Task 3 examples do not change.
const PRODUCT_SELECT = `
  SELECT p.product_id, p.sku, p.product_name,
         c.category_name AS category,
         s.company_name  AS supplier,
         p.unit_price::float8 AS unit_price,
         p.stock_quantity, p.reorder_level,
         (p.image_key IS NOT NULL) AS has_image
  FROM products p
  JOIN categories c ON c.category_id = p.category_id
  JOIN suppliers  s ON s.supplier_id = p.supplier_id`;

function withStatus(p) {
  const stock_status =
    p.stock_quantity <= 0 ? "Out of Stock" :
    p.stock_quantity <= p.reorder_level ? "Low Stock" : "In Stock";
  return { ...p, stock_status };
}

// Wrap async handlers so a rejected promise reaches the error handler.
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

// Validate the request body; used by both POST (create) and PUT (update).
function readProduct(body) {
  const b = body || {};
  const v = {
    sku: String(b.sku ?? "").trim(),
    name: String(b.product_name ?? "").trim(),
    category: String(b.category ?? "").trim(),
    supplier: String(b.supplier ?? "").trim(),
    price: Number(b.unit_price),
    qty: Number(b.stock_quantity),
    reorder: Number(b.reorder_level)
  };

  const errors = [];
  if (!/^[A-Za-z0-9-]{3,20}$/.test(v.sku)) errors.push("SKU must be 3-20 letters, numbers or hyphens.");
  if (!v.name || v.name.length > 100) errors.push("Product name is required (max 100 characters).");
  if (!v.category) errors.push("Category is required.");
  if (!v.supplier) errors.push("Supplier is required.");
  if (b.unit_price === "" || b.unit_price == null || !Number.isFinite(v.price) || v.price < 0 || v.price > 99999999.99)
    errors.push("Unit price must be 0 or more.");
  if (b.stock_quantity === "" || b.stock_quantity == null || !Number.isInteger(v.qty) || v.qty < 0 || v.qty > 1000000000)
    errors.push("Stock quantity must be a whole number >= 0.");
  if (b.reorder_level === "" || b.reorder_level == null || !Number.isInteger(v.reorder) || v.reorder < 0 || v.reorder > 1000000000)
    errors.push("Reorder level must be a whole number >= 0.");
  return { v, errors };
}

// Parse :id. Returns null when it is not a usable PostgreSQL INT.
function readId(param) {
  if (!/^\d{1,10}$/.test(param)) return null;
  const id = Number(param);
  return id >= 1 && id <= 2147483647 ? id : null;
}

// Look up category_id and supplier_id from their names (inside a transaction).
async function lookupIds(client, v) {
  const [cat, sup] = await Promise.all([
    client.query("SELECT category_id FROM categories WHERE category_name = $1", [v.category]),
    client.query("SELECT supplier_id FROM suppliers WHERE company_name = $1", [v.supplier])
  ]);
  const errors = [];
  if (!cat.rowCount) errors.push("Unknown category.");
  if (!sup.rowCount) errors.push("Unknown supplier.");
  return { errors, categoryId: cat.rows[0]?.category_id, supplierId: sup.rows[0]?.supplier_id };
}

async function logStock(client, productId, type, quantity) {
  await client.query(
    "INSERT INTO stock_transactions (product_id, transaction_type, quantity_changed) VALUES ($1, $2, $3)",
    [productId, type, quantity]
  );
}

// Run fn inside BEGIN / COMMIT, rolling back on any error.
async function inTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const UNIQUE_VIOLATION = "23505";
const duplicateSku = res => res.status(409).json({ error: "This SKU already exists." });

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Health check: proves the app can reach the cloud database.
app.get("/api/health", wrap(async (req, res) => {
  await db.query("SELECT 1");
  res.json({ status: "ok", database: "connected", storage: storage.enabled ? "configured" : "off" });
}));

// Login, logout and "who am I" are open. Everything below this line needs a valid session;
// changing data (POST, PUT, DELETE) also needs the admin role.
app.post("/api/login", auth.handlers.login);
app.post("/api/logout", auth.handlers.logout);
app.get("/api/session", auth.handlers.session);
app.use("/api", auth.requireLogin);

// READ (all): GET /api/products
app.get("/api/products", wrap(async (req, res) => {
  const { rows } = await db.query(PRODUCT_SELECT + " ORDER BY p.product_id DESC");
  res.json(rows.map(withStatus));
}));

// READ (one): GET /api/products/:id
app.get("/api/products/:id", wrap(async (req, res) => {
  const id = readId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid product id." });

  const { rows } = await db.query(PRODUCT_SELECT + " WHERE p.product_id = $1", [id]);
  if (!rows.length) return res.status(404).json({ error: "Product not found." });
  res.json(withStatus(rows[0]));
}));

// CREATE: POST /api/products
app.post("/api/products", wrap(async (req, res) => {
  const { v, errors } = readProduct(req.body);
  if (errors.length) return res.status(400).json({ error: "Validation failed.", details: errors });

  const result = await inTransaction(async client => {
    const ids = await lookupIds(client, v);
    if (ids.errors.length) return { invalid: ids.errors };

    const { rows } = await client.query(
      `INSERT INTO products (category_id, supplier_id, sku, product_name, unit_price, stock_quantity, reorder_level)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING product_id`,
      [ids.categoryId, ids.supplierId, v.sku, v.name, v.price, v.qty, v.reorder]
    );
    const productId = rows[0].product_id;
    if (v.qty > 0) await logStock(client, productId, "IN", v.qty);

    const created = await client.query(PRODUCT_SELECT + " WHERE p.product_id = $1", [productId]);
    return { product: created.rows[0] };
  }).catch(err => (err.code === UNIQUE_VIOLATION ? { duplicate: true } : Promise.reject(err)));

  if (result.duplicate) return duplicateSku(res);
  if (result.invalid) return res.status(400).json({ error: "Validation failed.", details: result.invalid });
  res.status(201).json({ message: "Product created.", product: withStatus(result.product) });
}));

// UPDATE: PUT /api/products/:id (replaces all editable fields of one product)
app.put("/api/products/:id", wrap(async (req, res) => {
  const id = readId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid product id." });

  const { v, errors } = readProduct(req.body);
  if (errors.length) return res.status(400).json({ error: "Validation failed.", details: errors });

  const result = await inTransaction(async client => {
    // Lock the row so two edits cannot overwrite each other's stock change.
    const current = await client.query("SELECT stock_quantity FROM products WHERE product_id = $1 FOR UPDATE", [id]);
    if (!current.rowCount) return { notFound: true };

    const ids = await lookupIds(client, v);
    if (ids.errors.length) return { invalid: ids.errors };

    await client.query(
      `UPDATE products
       SET category_id = $1, supplier_id = $2, sku = $3, product_name = $4,
           unit_price = $5, stock_quantity = $6, reorder_level = $7
       WHERE product_id = $8`,
      [ids.categoryId, ids.supplierId, v.sku, v.name, v.price, v.qty, v.reorder, id]
    );

    // A change in stock quantity is recorded as an IN or OUT movement.
    const change = v.qty - current.rows[0].stock_quantity;
    if (change !== 0) await logStock(client, id, change > 0 ? "IN" : "OUT", Math.abs(change));

    const updated = await client.query(PRODUCT_SELECT + " WHERE p.product_id = $1", [id]);
    return { product: updated.rows[0] };
  }).catch(err => (err.code === UNIQUE_VIOLATION ? { duplicate: true } : Promise.reject(err)));

  if (result.notFound) return res.status(404).json({ error: "Product not found." });
  if (result.duplicate) return duplicateSku(res);
  if (result.invalid) return res.status(400).json({ error: "Validation failed.", details: result.invalid });
  res.json({ message: "Product updated.", product: withStatus(result.product) });
}));

// DELETE: DELETE /api/products/:id (its stock history is deleted with it)
app.delete("/api/products/:id", wrap(async (req, res) => {
  const id = readId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid product id." });

  const { rows } = await db.query(
    "DELETE FROM products WHERE product_id = $1 RETURNING product_id, sku, product_name, image_key", [id]
  );
  if (!rows.length) return res.status(404).json({ error: "Product not found." });

  // Remove the photo from object storage too (best effort: the record is already gone).
  const { image_key, ...product } = rows[0];
  if (image_key && storage.enabled) await storage.remove(image_key).catch(err => console.error("Image cleanup failed:", err.message));
  res.json({ message: "Product deleted.", product });
}));

// ---------------------------------------------------------------------------
// Object storage workflow (Task 4 iii): product photo upload and retrieval.
// The file goes to a private bucket; PostgreSQL keeps only the object key.
// ---------------------------------------------------------------------------
const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;   // 2 MB

// Look at the first bytes ("magic numbers"), because the Content-Type header can be faked.
function detectImageType(b) {
  if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}
const storageOff = res => res.status(503).json({ error: "File storage is not configured." });

// UPLOAD: PUT /api/products/:id/image   (raw image bytes in the body)
app.put("/api/products/:id/image",
  express.raw({ type: Object.keys(IMAGE_TYPES), limit: MAX_IMAGE_BYTES }),
  wrap(async (req, res) => {
    const id = readId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid product id." });
    if (!storage.enabled) return storageOff(res);

    const declared = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!IMAGE_TYPES[declared]) return res.status(415).json({ error: "Only JPEG, PNG or WebP images are accepted." });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "The file is empty." });
    if (detectImageType(req.body) !== declared) return res.status(400).json({ error: "The file content does not match its image type." });

    const current = await db.query("SELECT image_key FROM products WHERE product_id = $1", [id]);
    if (!current.rowCount) return res.status(404).json({ error: "Product not found." });

    // The key is generated by the server; the original file name is never used.
    const key = "products/" + id + "/" + crypto.randomUUID() + "." + IMAGE_TYPES[declared];
    await storage.put(key, req.body, declared);

    let saved;
    try {
      saved = await db.query("UPDATE products SET image_key = $1 WHERE product_id = $2", [key, id]);
    } catch (err) {
      await storage.remove(key).catch(() => {});   // do not leave an orphan file behind
      throw err;
    }
    if (!saved.rowCount) {                          // product was deleted while uploading
      await storage.remove(key).catch(() => {});
      return res.status(404).json({ error: "Product not found." });
    }

    const old = current.rows[0].image_key;          // replace: remove the previous photo
    if (old) await storage.remove(old).catch(err => console.error("Old image cleanup failed:", err.message));

    res.json({ message: "Image uploaded.", product_id: id, content_type: declared, size_bytes: req.body.length });
  }));

// RETRIEVE: GET /api/products/:id/image  -> 302 redirect to a signed link valid for 5 minutes
app.get("/api/products/:id/image", wrap(async (req, res) => {
  const id = readId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid product id." });
  if (!storage.enabled) return storageOff(res);

  const { rows } = await db.query("SELECT image_key FROM products WHERE product_id = $1", [id]);
  if (!rows.length || !rows[0].image_key) return res.status(404).json({ error: "No image for this product." });

  res.set("Cache-Control", "no-store");
  res.redirect(302, await storage.signedUrl(rows[0].image_key));
}));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));

// ---------------------------------------------------------------------------
// Error handling: never send stack traces or SQL details to the client.
// ---------------------------------------------------------------------------
const DB_DOWN = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "57P01", "57P03"]);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Request body is not valid JSON." });
  if (err.type === "entity.too.large") return res.status(413).json({ error: "Request body is too large." });

  if (err.code === "STORAGE_OFF") return storageOff(res);
  if (err.$metadata) {                 // an error returned by the object-storage service
    console.error(req.method, req.originalUrl, "- storage:", err.name, err.message);
    return res.status(502).json({ error: "File storage is temporarily unavailable." });
  }

  console.error(req.method, req.originalUrl, "-", err.code || "", err.message);
  if (DB_DOWN.has(err.code) || /timeout|terminated/i.test(err.message))
    return res.status(503).json({ error: "Database is temporarily unavailable." });
  res.status(500).json({ error: "Internal server error." });
});

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------
async function start(port = PORT) {
  const problem = auth.configProblem();     // refuse to run without login protection
  if (problem) throw new Error(problem);
  const { firstRun } = await db.initDatabase();
  console.log(firstRun ? "Database created and seeded." : "Database ready.");
  return new Promise(resolve => {
    const server = app.listen(port, () => {
      console.log("Running on http://localhost:" + server.address().port);
      resolve(server);
    });
  });
}

if (require.main === module) {
  start().catch(err => {
    console.error("Could not start:", err.message);
    process.exit(1);
  });
}

module.exports = { app, start };
