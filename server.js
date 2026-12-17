const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Carga simple de .env
try {
  for (const l of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split("\n")) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch {}
const { PORT = 3000, ADMIN_PASSWORD, STAFF_PASSWORD, SESSION_SECRET, DB_FILE = "./data/giftcards.db" } = process.env;
if (!ADMIN_PASSWORD || !STAFF_PASSWORD || !SESSION_SECRET || SESSION_SECRET.length < 20) {
  console.error("Falta configurar ADMIN_PASSWORD, STAFF_PASSWORD y SESSION_SECRET (20+ caracteres) en .env");
  process.exit(1);
}

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS cards(
  id TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL, balance INTEGER NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, voided INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS redemptions(
  n INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, amount INTEGER NOT NULL, place TEXT NOT NULL, at TEXT NOT NULL);
`);

// ---- códigos (mismo algoritmo que el panel)
const AL = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const check = s => { let t = 0; for (let i = 0; i < s.length; i++) t += AL.indexOf(s[i]) * (i + 3); return AL[t % 32]; };
const norm = v => { let s = String(v).toUpperCase().replace(/[^A-Z0-9]/g, ""); if (s.startsWith("HT")) s = s.slice(2); return s; };
const valid = v => { const s = norm(v); return s.length === 8 && [...s].every(c => AL.includes(c)) && check(s.slice(0, 7)) === s[7]; };

// ---- sesiones firmadas
const sign = d => crypto.createHmac("sha256", SESSION_SECRET).update(d).digest("base64url");
const mkToken = role => { const d = role + "." + (Date.now() + 12 * 3600e3); return d + "." + sign(d); };
function readRole(req) {
  const m = (req.headers.cookie || "").match(/(?:^|; )ht=([^;]+)/);
  if (!m) return null;
  const [role, exp, sig] = m[1].split(".");
  const good = sig && crypto.timingSafeEqual(Buffer.from(sign(role + "." + exp)), Buffer.from(sig.padEnd(43, "_").slice(0, 43)) );
  return good && Date.now() < +exp && ["admin", "staff"].includes(role) ? role : null;
}
const need = (...roles) => (req, res, next) => {
  const r = readRole(req);
  if (!r) return res.status(401).json({ error: "Sesión requerida" });
  if (!roles.includes(r)) return res.status(403).json({ error: "Sin permiso" });
  req.role = r; next();
};
const safeEq = (a, b) => { const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest(); return crypto.timingSafeEqual(x, y); };

// limitador simple de intentos de login
const tries = new Map();
function limited(ip) { const now = Date.now(), t = (tries.get(ip) || []).filter(x => now - x < 15 * 60e3); tries.set(ip, t); return t.length >= 8; }

const view = (c, hist) => ({
  code: c.code, amount: c.amount, balance: c.balance, createdAt: c.created_at, expiresAt: c.expires_at, voided: !!c.voided,
  ...(hist ? { history: db.prepare("SELECT at, amount, place AS 'where' FROM redemptions WHERE card_id=? ORDER BY n").all(c.id) } : {}),
});

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/login", (req, res) => {
  const ip = req.ip;
  if (limited(ip)) return res.status(429).json({ error: "Demasiados intentos. Esperá unos minutos." });
  const p = String(req.body.password || "");
  const role = safeEq(p, ADMIN_PASSWORD) ? "admin" : safeEq(p, STAFF_PASSWORD) ? "staff" : null;
  if (!role) { tries.get(ip).push(Date.now()); return res.status(401).json({ error: "Clave incorrecta" }); }
  res.setHeader("Set-Cookie", `ht=${mkToken(role)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
  res.json({ role });
});
app.post("/api/logout", (req, res) => { res.setHeader("Set-Cookie", "ht=; HttpOnly; Path=/; Max-Age=0"); res.json({}); });
app.get("/api/me", need("admin", "staff"), (req, res) => res.json({ role: req.role }));

// Alta (solo admin)
app.post("/api/cards", need("admin"), (req, res) => {
  const { code, amount, expiresAt } = req.body;
  if (!valid(code)) return res.status(400).json({ error: "Código inválido" });
  if (!Number.isInteger(amount) || amount <= 0 || isNaN(Date.parse(expiresAt))) return res.status(400).json({ error: "Datos inválidos" });
  const id = norm(code), pretty = "HT-" + id.slice(0, 4) + "-" + id.slice(4);
  try {
    db.prepare("INSERT INTO cards(id,code,amount,balance,created_at,expires_at) VALUES(?,?,?,?,?,?)")
      .run(id, pretty, amount, amount, new Date().toISOString(), new Date(expiresAt).toISOString());
  } catch { return res.status(409).json({ error: "El código ya existe" }); }
  res.json({ ok: true });
});
// Listado (solo admin)
app.get("/api/cards", need("admin"), (req, res) =>
  res.json(db.prepare("SELECT * FROM cards ORDER BY created_at DESC LIMIT 500").all().map(c => view(c))));
// Consulta (admin y local)
app.get("/api/cards/:id", need("admin", "staff"), (req, res) => {
  const c = valid(req.params.id) ? db.prepare("SELECT * FROM cards WHERE id=?").get(norm(req.params.id)) : null;
  res.json(c ? { exists: true, card: view(c, true) } : { exists: false });
});
// Canje: atómico, no permite pasarse del saldo ni usar tarjetas vencidas/anuladas
app.post("/api/cards/:id/redeem", need("admin", "staff"), (req, res) => {
  const amount = req.body.amount, place = String(req.body.where || "").slice(0, 40);
  if (!Number.isInteger(amount) || amount <= 0) return res.status(400).json({ error: "Monto inválido" });
  const tx = db.transaction(() => {
    const c = db.prepare("SELECT * FROM cards WHERE id=?").get(norm(req.params.id));
    if (!c) return [404, "No existe"];
    if (c.voided) return [409, "Tarjeta anulada"];
    if (new Date(c.expires_at) < new Date()) return [409, "Tarjeta vencida"];
    if (amount > c.balance) return [409, "Saldo insuficiente (" + c.balance + ")"];
    db.prepare("UPDATE cards SET balance=balance-? WHERE id=?").run(amount, c.id);
    db.prepare("INSERT INTO redemptions(card_id,amount,place,at) VALUES(?,?,?,?)").run(c.id, amount, place, new Date().toISOString());
    return [200, null];
  });
  const [code, err] = tx();
  res.status(code).json(err ? { error: err } : { ok: true });
});
app.post("/api/cards/:id/void", need("admin"), (req, res) => {
  db.prepare("UPDATE cards SET voided=1 WHERE id=?").run(norm(req.params.id));
  res.json({ ok: true });
});

app.listen(PORT, () => console.log("Gift cards escuchando en el puerto " + PORT));
