// Security tests: authentication, authorization, session cookie, brute-force limit, headers, safe errors.
// Needs DATABASE_URL. Creates no permanent data.
process.env.SESSION_SECRET ||= "test-session-secret-0123456789abcdef0123456789";
process.env.ADMIN_PASSWORD ||= "admin-test-pass";
process.env.VIEWER_PASSWORD ||= "viewer-test-pass";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const db = require("../db");
const { start } = require("../server");

let server, base;
const JSON_HEADERS = { "Content-Type": "application/json" };

async function login(username, password, ip = "198.51.100.1", extra = {}) {
  const res = await fetch(base + "/api/login", {
    method: "POST", headers: { ...JSON_HEADERS, "X-Forwarded-For": ip, ...extra },
    body: JSON.stringify({ username, password })
  });
  const setCookie = res.headers.get("set-cookie");
  return { res, body: await res.json(), setCookie, cookie: setCookie ? setCookie.split(";")[0] : null };
}
const call = (cookie, method, path, body) =>
  fetch(base + path, { method, headers: { ...JSON_HEADERS, ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });

// Build a correctly signed token ourselves, to test expiry and tampering.
const b64 = s => Buffer.from(s).toString("base64url");
const sign = body => crypto.createHmac("sha256", process.env.SESSION_SECRET).update(body).digest("base64url");
function token(payload) { const body = b64(JSON.stringify(payload)); return body + "." + sign(body); }

test.before(async () => {
  server = await start(0); base = "http://127.0.0.1:" + server.address().port;
  await db.query("DELETE FROM products WHERE sku LIKE 'SEC-%'");     // leftovers of an earlier failed run
});
test.after(async () => {
  await db.query("DELETE FROM products WHERE sku LIKE 'SEC-%'");
  await new Promise(r => server.close(r)); await db.end();
});

test("SEC01 protected API routes refuse requests without a login (401); health stays open", async () => {
  for (const [method, path] of [["GET", "/api/products"], ["POST", "/api/products"], ["PUT", "/api/products/1"],
    ["DELETE", "/api/products/1"], ["GET", "/api/products/1/image"], ["GET", "/api/anything"]])
    assert.equal((await call(null, method, path, method === "GET" ? undefined : {})).status, 401, method + " " + path);
  assert.equal((await call(null, "GET", "/api/health")).status, 200);
});

test("SEC02 wrong password and unknown user get the same 401 and no cookie", async () => {
  const bad = await login("admin", "wrong-password", "198.51.100.2");
  const none = await login("nobody", "wrong-password", "198.51.100.3");
  assert.equal(bad.res.status, 401); assert.equal(none.res.status, 401);
  assert.deepEqual(bad.body, none.body);                 // no hint which part was wrong
  assert.equal(bad.setCookie, null);
  const inj = await login("admin' OR '1'='1", "x' OR '1'='1", "198.51.100.4");
  assert.equal(inj.res.status, 401);
});

test("SEC03 correct login sets an HttpOnly, SameSite=Strict cookie and never returns the token", async () => {
  const ok = await login("admin", process.env.ADMIN_PASSWORD, "198.51.100.5");
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.body, { username: "admin", role: "admin" });
  assert.match(ok.setCookie, /HttpOnly/i);
  assert.match(ok.setCookie, /SameSite=Strict/i);
  assert.equal(ok.cookie.split("=")[1].includes(process.env.ADMIN_PASSWORD), false);   // the cookie holds no password
  const who = await (await call(ok.cookie, "GET", "/api/session")).json();
  assert.equal(who.role, "admin");
  assert.equal((await call(ok.cookie, "GET", "/api/products")).status, 200);
});

test("SEC04 authorization: a viewer can read but every write is refused with 403", async () => {
  const v = await login("viewer", process.env.VIEWER_PASSWORD, "198.51.100.6");
  assert.equal(v.res.status, 200);
  assert.equal(v.body.role, "viewer");
  assert.equal((await call(v.cookie, "GET", "/api/products")).status, 200);
  const sample = { sku: "SEC-VIEW-1", product_name: "x", category: "Monitor", supplier: "Dell Technologies",
    unit_price: 1, stock_quantity: 1, reorder_level: 1 };
  assert.equal((await call(v.cookie, "POST", "/api/products", sample)).status, 403);
  assert.equal((await call(v.cookie, "PUT", "/api/products/1", sample)).status, 403);
  assert.equal((await call(v.cookie, "DELETE", "/api/products/1")).status, 403);
  const up = await fetch(base + "/api/products/1/image", { method: "PUT", headers: { "Content-Type": "image/png", Cookie: v.cookie }, body: "x" });
  assert.equal(up.status, 403);
  const { rows } = await db.query("SELECT 1 FROM products WHERE sku = 'SEC-VIEW-1'");
  assert.equal(rows.length, 0);                          // nothing was written
});

test("SEC05 forged, tampered, expired and garbage session cookies are rejected (401)", async () => {
  const now = Math.floor(Date.now() / 1000);
  const viewer = (await login("viewer", process.env.VIEWER_PASSWORD, "198.51.100.7")).cookie.split("=")[1];
  const [body, sig] = viewer.split(".");
  const promoted = b64(JSON.stringify({ u: "viewer", role: "admin", exp: now + 3600 })) + "." + sig;   // edit role, keep old signature
  const wrongKey = b64(JSON.stringify({ u: "admin", role: "admin", exp: now + 3600 })) + "." + "A".repeat(43);
  const expired = token({ u: "admin", role: "admin", exp: now - 10 });
  for (const t of [promoted, wrongKey, expired, "garbage", ""])
    assert.equal((await call("session=" + t, "GET", "/api/products")).status, 401, t.slice(0, 20));
  assert.equal((await call("session=" + token({ u: "admin", role: "admin", exp: now + 60 }), "GET", "/api/products")).status, 200);  // control: a valid token works
});

test("SEC06 brute force: 5 failures lock that address (429 + Retry-After); others are unaffected", async () => {
  const attacker = "203.0.113.77";
  for (let i = 0; i < 5; i++) assert.equal((await login("admin", "guess" + i, attacker)).res.status, 401);
  const locked = await login("admin", process.env.ADMIN_PASSWORD, attacker);        // even the right password is refused now
  assert.equal(locked.res.status, 429);
  assert.ok(Number(locked.res.headers.get("retry-after")) > 0);
  assert.equal((await login("admin", process.env.ADMIN_PASSWORD, "203.0.113.78")).res.status, 200);
});

test("SEC07 logout clears the cookie", async () => {
  const res = await fetch(base + "/api/logout", { method: "POST" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie"), /session=;/);
  assert.match(res.headers.get("set-cookie"), /Expires=Thu, 01 Jan 1970/);
});

test("SEC08 secure transport: Secure cookie and HSTS over HTTPS; protective headers always", async () => {
  const https = await login("admin", process.env.ADMIN_PASSWORD, "198.51.100.8", { "X-Forwarded-Proto": "https" });
  assert.match(https.setCookie, /;\s*Secure/i);
  assert.match(https.res.headers.get("strict-transport-security"), /max-age=\d+/);
  const res = await call(https.cookie, "GET", "/api/products");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-powered-by"), null);
});

test("SEC09 error responses do not leak internals or secrets", async () => {
  const ok = await login("admin", process.env.ADMIN_PASSWORD, "198.51.100.9");
  const bad = await fetch(base + "/api/products", { method: "POST", headers: { ...JSON_HEADERS, Cookie: ok.cookie }, body: "{broken" });
  const text = await bad.text();
  assert.equal(bad.status, 400);
  for (const secret of ["node_modules", " at ", "stack", process.env.DATABASE_URL || "postgres", process.env.SESSION_SECRET, process.env.ADMIN_PASSWORD])
    assert.equal(text.includes(secret), false, "response leaks: " + secret);
  const health = await (await call(null, "GET", "/api/health")).text();
  assert.equal(health.includes("postgres"), false);
});

test("SEC10 the server refuses to start without a session secret or admin password", async () => {
  const saved = { s: process.env.SESSION_SECRET, a: process.env.ADMIN_PASSWORD };
  try {
    delete process.env.SESSION_SECRET;
    await assert.rejects(start(0), /SESSION_SECRET/);
    process.env.SESSION_SECRET = saved.s; process.env.ADMIN_PASSWORD = "short";
    await assert.rejects(start(0), /ADMIN_PASSWORD/);
  } finally { process.env.SESSION_SECRET = saved.s; process.env.ADMIN_PASSWORD = saved.a; }
});
