require("dotenv").config({ quiet: true });

const crypto = require("crypto");

/*
 * Authentication and authorization.
 *   Authentication: who are you?   Username + password -> signed session cookie.
 *   Authorization:  what may you do?  "admin" can change data, "viewer" can only read.
 *
 * Everything secret comes from environment variables:
 *   SESSION_SECRET   at least 32 characters; signs the session cookie
 *   ADMIN_PASSWORD   password of the user "admin"   (full access)
 *   VIEWER_PASSWORD  optional password of the user "viewer" (read-only)
 */
const COOKIE = "session";
const SESSION_SECONDS = 8 * 60 * 60;         // sessions last 8 hours
const MAX_FAILURES = 5;                      // failed logins allowed ...
const LOCK_MS = 15 * 60 * 1000;              // ... per client address in 15 minutes

const b64 = s => Buffer.from(s).toString("base64url");
const hmac = body => crypto.createHmac("sha256", process.env.SESSION_SECRET).update(body).digest("base64url");

// Compare two secrets in constant time (hashing first hides their length as well).
function sameSecret(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Returns a message when the configuration is unsafe, otherwise null. The server refuses to start on a message.
function configProblem() {
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)
    return "SESSION_SECRET must be set to a random value of at least 32 characters.";
  if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 8)
    return "ADMIN_PASSWORD must be set (at least 8 characters).";
  if (process.env.VIEWER_PASSWORD && process.env.VIEWER_PASSWORD.length < 8)
    return "VIEWER_PASSWORD must be at least 8 characters when it is set.";
  return null;
}

function users() {
  const list = [{ username: "admin", role: "admin", password: process.env.ADMIN_PASSWORD }];
  if (process.env.VIEWER_PASSWORD) list.push({ username: "viewer", role: "viewer", password: process.env.VIEWER_PASSWORD });
  return list;
}

// Session token = base64url(payload) + "." + HMAC signature. Any change to the payload breaks the signature.
function createToken(user) {
  const body = b64(JSON.stringify({ u: user.username, role: user.role, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS }));
  return body + "." + hmac(body);
}

function readToken(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const expected = hmac(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > Date.now() / 1000 ? { username: p.u, role: p.role } : null;   // expired -> null
  } catch { return null; }
}

function readCookie(header) {
  const out = {};
  String(header || "").split(";").forEach(part => {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

// --- failed-login limiter (in memory, per client address) ---
const failures = new Map();
function lockedFor(ip) {
  const f = failures.get(ip);
  if (!f) return 0;
  if (f.until && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 1000);
  if (f.until || f.resetAt < Date.now()) failures.delete(ip);
  return 0;
}
function recordFailure(ip) {
  const now = Date.now();
  const f = failures.get(ip) || { count: 0, resetAt: now + LOCK_MS };
  f.count += 1;
  if (f.count >= MAX_FAILURES) f.until = now + LOCK_MS;
  failures.set(ip, f);
}

const cookieOptions = req => ({
  httpOnly: true,            // JavaScript in the page cannot read the cookie
  sameSite: "strict",        // the browser does not send it on cross-site requests (CSRF defence)
  secure: req.secure,        // HTTPS only whenever the request came over HTTPS
  path: "/"
});

// Checks a username and password. Always does the same amount of work, whether or not the user exists.
function login(username, password) {
  let found = null;
  for (const u of users()) if (sameSecret(u.username, username)) found = u;
  const ok = sameSecret(found ? found.password : crypto.randomBytes(16).toString("hex"), password);
  return found && ok ? found : null;
}

// Middleware for every protected /api route.
function requireLogin(req, res, next) {
  const session = readToken(readCookie(req.headers.cookie)[COOKIE]);
  if (!session) return res.status(401).json({ error: "Please log in." });
  req.user = session;
  // Reading is allowed for every logged-in user. Changing data needs the admin role.
  if (!["GET", "HEAD"].includes(req.method) && session.role !== "admin")
    return res.status(403).json({ error: "Your account is read-only." });
  next();
}

const handlers = {
  login(req, res) {
    const ip = req.ip;
    const wait = lockedFor(ip);
    if (wait) return res.set("Retry-After", String(wait)).status(429).json({ error: "Too many failed attempts. Try again later." });

    const { username, password } = req.body || {};
    const user = typeof username === "string" && typeof password === "string" ? login(username, password) : null;
    if (!user) {
      recordFailure(ip);
      return res.status(401).json({ error: "Invalid username or password." });   // same message for both cases
    }
    failures.delete(ip);
    res.cookie(COOKIE, createToken(user), { ...cookieOptions(req), maxAge: SESSION_SECONDS * 1000 });
    res.json({ username: user.username, role: user.role });
  },

  logout(req, res) {
    res.clearCookie(COOKIE, cookieOptions(req));
    res.json({ message: "Logged out." });
  },

  session(req, res) {
    const session = readToken(readCookie(req.headers.cookie)[COOKIE]);
    if (!session) return res.status(401).json({ error: "Please log in." });
    res.json(session);
  }
};

module.exports = { configProblem, requireLogin, handlers, COOKIE };
