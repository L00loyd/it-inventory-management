// Integration tests for the object-storage workflow (product photo upload and retrieval).
// Needs DATABASE_URL and S3_BUCKET (+ credentials). Without S3_BUCKET these tests are skipped.
process.env.SESSION_SECRET ||= "test-session-secret-0123456789abcdef0123456789";
process.env.ADMIN_PASSWORD ||= "admin-test-pass";
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const db = require("../db");
const storage = require("../storage");
const { start } = require("../server");

const skip = storage.enabled ? false : "S3_BUCKET is not set";
let server, base, id, cookie;

// A real, valid 8x8 PNG built in memory (no external file needed).
function makePng() {
  const crc = buf => {
    let c, crcv = 0xffffffff;
    for (const byte of buf) { c = (crcv ^ byte) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcv = (crcv >>> 8) ^ c; }
    return (crcv ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(24, 200)]);
  const raw = Buffer.concat(Array(8).fill(row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const png = makePng();

// Calls to the application carry the login cookie. Calls to the bucket (signed links) never do.
const api = (url, opts = {}) => fetch(url, { ...opts, headers: { ...(opts.headers || {}), Cookie: cookie } });
const put = (path, body, type) => api(base + path, { method: "PUT", headers: { "Content-Type": type }, body });

test.before(async () => {
  server = await start(0);
  base = "http://127.0.0.1:" + server.address().port;
  const login = await fetch(base + "/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: process.env.ADMIN_PASSWORD })
  });
  cookie = login.headers.get("set-cookie").split(";")[0];
  await db.query("DELETE FROM products WHERE sku LIKE 'TST-IMG%'");
  const { rows } = await db.query(
    `INSERT INTO products (category_id, supplier_id, sku, product_name, unit_price)
     SELECT c.category_id, s.supplier_id, 'TST-IMG-1', 'Image Test', 1
     FROM categories c, suppliers s WHERE c.category_name = 'Monitor' AND s.company_name = 'Dell Technologies'
     RETURNING product_id`);
  id = rows[0].product_id;
});

test.after(async () => {
  await db.query("DELETE FROM products WHERE sku LIKE 'TST-IMG%'");
  await new Promise(resolve => server.close(resolve));
  await db.end();
});

test("TC13 UPLOAD a valid PNG returns 200 and stores the key", { skip }, async () => {
  const res = await put(`/api/products/${id}/image`, png, "image/png");
  assert.equal(res.status, 200);
  const { rows } = await db.query("SELECT image_key FROM products WHERE product_id = $1", [id]);
  assert.match(rows[0].image_key, new RegExp(`^products/${id}/[0-9a-f-]{36}\\.png$`));
  const list = await (await api(base + "/api/products")).json();
  assert.equal(list.find(p => p.product_id === id).has_image, true);
});

test("TC14 RETRIEVE redirects to a signed link and returns the same bytes", { skip }, async () => {
  const res = await api(`${base}/api/products/${id}/image`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const location = res.headers.get("location");
  assert.match(location, /X-Amz-Signature=/);
  assert.match(location, /X-Amz-Expires=300/);
  const file = await fetch(location);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "image/png");
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(png));
});

test("TC15 the private file cannot be read without a signed link", { skip }, async () => {
  const location = (await api(`${base}/api/products/${id}/image`, { redirect: "manual" })).headers.get("location");
  const bare = location.split("?")[0];                      // same object, signature removed
  assert.equal((await fetch(bare)).status, 403);
});

// The local test server (moto) does not check the signature VALUE, only real S3 does.
// Run against a real bucket with S3_ENFORCES_SIGNATURES=1 to include this test.
test("TC15b a link with a tampered signature is refused (real S3 only)",
  { skip: skip || (process.env.S3_ENFORCES_SIGNATURES ? false : "needs a real S3 service") }, async () => {
  const location = (await api(`${base}/api/products/${id}/image`, { redirect: "manual" })).headers.get("location");
  const tampered = location.replace(/X-Amz-Signature=[0-9a-f]+/, "X-Amz-Signature=" + "0".repeat(64));
  assert.equal((await fetch(tampered)).status, 403);
});

test("TC16 a non-image type is rejected with 415", { skip }, async () => {
  assert.equal((await put(`/api/products/${id}/image`, "hello", "text/plain")).status, 415);
});

test("TC17 a text file pretending to be a PNG is rejected with 400", { skip }, async () => {
  const res = await put(`/api/products/${id}/image`, Buffer.from("<script>alert(1)</script> not an image"), "image/png");
  assert.equal(res.status, 400);
});

test("TC18 a file over 2 MB is rejected with 413", { skip }, async () => {
  const big = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 10)]);
  assert.equal((await put(`/api/products/${id}/image`, big, "image/png")).status, 413);
});

test("TC19 upload for a missing product returns 404 and leaves no file", { skip }, async () => {
  assert.equal((await put("/api/products/2147483000/image", png, "image/png")).status, 404);
  assert.equal((await api(`${base}/api/products/2147483000/image`)).status, 404);
});

test("TC20 REPLACE removes the old object; DELETE product removes the photo", { skip }, async () => {
  const first = (await api(`${base}/api/products/${id}/image`, { redirect: "manual" })).headers.get("location");
  assert.equal((await put(`/api/products/${id}/image`, png, "image/png")).status, 200);
  assert.equal((await fetch(first)).status, 404);           // old object is gone

  const current = (await api(`${base}/api/products/${id}/image`, { redirect: "manual" })).headers.get("location");
  assert.equal((await fetch(current)).status, 200);
  assert.equal((await api(`${base}/api/products/${id}`, { method: "DELETE" })).status, 200);
  assert.equal((await fetch(current)).status, 404);         // photo deleted with the product
});
