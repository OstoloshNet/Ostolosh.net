// Cloudflare Worker «ostolosh-notify»: повідомлення абонентам зі сторінки ostolosh.net/admin/.
// Публікує їх у Viber-канал і віддає сайту для банера вгорі сторінки.
//
//   GET  /notices  що зараз показувати на сайті (відкрито для всіх)
//   POST /login    токен входу GitHub → власний токен сторінки: діє 90 днів і вміє лише надсилати повідомлення
//   GET  /state    канал Viber і останні повідомлення
//   POST /send     нове повідомлення; разом з ним можна закрити попереднє
//   POST /retry    ще раз надіслати у Viber те, що не дійшло
//   POST /close    закрити повідомлення, нічого не пишучи в канал
//   /viber         адреса для службових подій каналу: без неї Viber не дозволяє публікувати. Самих подій Worker не читає
//
// Settings → Bindings: DB — база D1 «ostolosh-notify» (таблиця створюється сама під час входу).
// Settings → Variables and Secrets, тип Secret:
//   VIBER_TOKEN  маркер каналу (Viber → інформація про канал → Інструменти розробника)
//   SESSION_KEY  випадковий рядок від 32 знаків; якщо його змінити, на всіх пристроях доведеться увійти знову

const SITE = "https://ostolosh.net";
const ADMINS = [47569229]; // хто може надсилати: числові id облікових записів GitHub (зараз лише ostolosh)
const DAY = 86400000;
const SESSION = 90 * DAY, RENEW = 60 * DAY; // коли лишається менше 60 днів, сторінка отримує новий токен
const FORGOTTEN = 3 * DAY; // банер про аварію, яку забули закрити, зникає сам
const STUCK = 60000; // надсилання, що триває довше за хвилину, вже не завершиться
const MAX = { text: 1500, message: 3000, body: 30000 };

const SCHEMA = `CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,     -- дає сторінка: повторний запит із тим самим id не надсилається вдруге
  kind TEXT NOT NULL,      -- outage аварія, works планові роботи, info оголошення, fixed відновлено, done роботи завершено
  villages TEXT NOT NULL,  -- JSON: назви сіл
  streets TEXT NOT NULL DEFAULT '{}', -- JSON: село → його вулиці; якщо села тут немає, то все село
  text TEXT NOT NULL,
  starts INTEGER,          -- час усюди в мілісекундах
  ends INTEGER,            -- кінець робіт або коли плануємо відновити
  sent INTEGER NOT NULL,
  site INTEGER NOT NULL,   -- 1: показувати на сайті
  hide INTEGER NOT NULL,   -- до якого часу повідомлення чинне
  closed INTEGER,          -- коли закрили раніше
  message TEXT NOT NULL,   -- текст для Viber; порожній, якщо туди не надсилали
  viber TEXT,              -- sending, ok, failed (не надіслано), unknown (Viber не відповів)
  error TEXT,
  tried INTEGER            -- остання спроба надіслати у Viber
)`;

// ---------- вхід ----------
const enc = new TextEncoder();
const toText = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const toBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function sessionKey(env) {
  if (String(env.SESSION_KEY || "").length < 32) throw new Error("SESSION_KEY не задано або він закороткий");
  return crypto.subtle.importKey("raw", enc.encode(env.SESSION_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function newSession(env, id) {
  const body = `${id}.${Date.now() + SESSION}`;
  return `${body}.${toText(await crypto.subtle.sign("HMAC", await sessionKey(env), enc.encode(body)))}`;
}
async function readSession(env, req) {
  const m = /^Bearer ((\d+)\.(\d+))\.([\w-]{43})$/.exec(req.headers.get("Authorization") || "");
  if (!m || !ADMINS.includes(+m[2]) || +m[3] < Date.now()) return null;
  return (await crypto.subtle.verify("HMAC", await sessionKey(env), toBytes(m[4]), enc.encode(m[1]))) ? { id: +m[2], until: +m[3] } : null;
}

async function login(req, env) {
  const r = await fetch("https://api.github.com/user", {
    headers: { Authorization: req.headers.get("Authorization") || "", Accept: "application/vnd.github+json", "User-Agent": "notify-worker" },
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 401) return [{ error: "signin" }, 401];
  if (!r.ok) return [{ error: "github" }, 502];
  const user = await r.json();
  // Право repo має лише вхід через адмін-панель. Без цієї перевірки сюди підійшов би й токен будь-якого стороннього сайту, куди заходили через GitHub.
  const scopes = (r.headers.get("X-OAuth-Scopes") || "").split(",").map((s) => s.trim());
  if (!ADMINS.includes(user.id) || !scopes.includes("repo")) return [{ error: "noperm", login: user.login }, 403];
  await env.DB.prepare(SCHEMA).run();
  return [{ session: await newSession(env, user.id) }, 200];
}

// ---------- Viber ----------
// Відповідь Viber; status -1 — не відповів або відповів незрозуміло, тож невідомо, чи виконав
async function viber(env, method, body, wait = 15000) {
  try {
    const r = await fetch("https://chatapi.viber.com/pa/" + method, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Viber-Auth-Token": env.VIBER_TOKEN },
      body: JSON.stringify(body || {}), signal: AbortSignal.timeout(wait),
    });
    const answer = await r.json();
    if (typeof answer.status !== "number") throw new Error("HTTP " + r.status);
    if (answer.status !== 0) console.error(JSON.stringify({ event: "viber", method, status: answer.status, message: answer.status_message }));
    return answer;
  } catch (e) {
    console.error(JSON.stringify({ event: "viber", method, error: String(e && e.message) }));
    return { status: -1 };
  }
}
const reason = (r) => (r.status === -1 ? "offline" : `${r.status} ${r.status_message || ""}`.trim());

async function channel(env) {
  if (!env.VIBER_TOKEN) return { error: "none" };
  const r = await viber(env, "get_account_info", {}, 6000);
  return r.status === 0 ? { title: r.name || "", count: r.subscribers_count || 0 } : { error: reason(r) };
}

async function post(env, text, hook) {
  if (!env.VIBER_TOKEN) return { state: "failed", error: "none" };
  const info = await viber(env, "get_account_info");
  if (info.status !== 0) return { state: "failed", error: reason(info) }; // до публікації не дійшло
  const members = info.members || [], from = members.find((m) => m.role === "superadmin") || members.find((m) => m.role === "admin");
  if (!from) return { state: "failed", error: "noadmin" };
  const send = () => viber(env, "post", { from: from.id, type: "text", text });
  let r = await send();
  if (r.status === 10) { // адресу для службових подій ще не зареєстровано
    const h = await viber(env, "set_webhook", { url: hook, event_types: ["failed"], send_name: false, send_photo: false });
    if (h.status !== 0) return { state: "failed", error: reason(h) };
    r = await send();
  }
  return r.status === 0 ? { state: "ok" } : r.status === -1 ? { state: "unknown" } : { state: "failed", error: reason(r) };
}
async function deliver(env, id, text, hook) {
  const r = await post(env, text, hook);
  await env.DB.prepare("UPDATE notices SET viber = ?, error = ? WHERE id = ?").bind(r.state, r.error || null, id).run();
}

// ---------- повідомлення ----------
class Invalid extends Error {}

function text(x, max) { const s = typeof x === "string" ? x.trim() : ""; if (s.length > max) throw new Invalid("long"); return s; }
function uuid(x) { if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x)) throw new Invalid("id"); return x; }
function places(d) {
  const names = (x, max) => (Array.isArray(x) ? x : []).map((s) => text(s, max)).filter(Boolean).slice(0, 100);
  const villages = names(d.villages, 40);
  return { villages, streets: Object.fromEntries(villages.map((v) => [v, names(d.streets?.[v], 80)]).filter(([, list]) => list.length)) };
}

function parse(d) {
  const time = (x) => (Number.isSafeInteger(x) && x > 0 ? x : null);
  const now = Date.now(), n = {
    id: uuid(d.id), kind: d.kind, ...places(d), text: text(d.text, MAX.text), message: text(d.message, MAX.message),
    starts: time(d.starts), ends: time(d.ends), site: d.site === true ? 1 : 0, sent: now,
  };
  if (!n.message && !n.site) throw new Invalid("nowhere");
  if (n.kind === "outage") n.hide = Math.max(now, n.ends || 0) + FORGOTTEN;
  else if (n.kind === "works") { if (!n.starts || n.ends <= n.starts || n.ends <= now) throw new Invalid("time"); n.hide = n.ends; }
  else if (n.kind === "info") { if (n.site && n.ends <= now) throw new Invalid("time"); n.hide = n.site ? n.ends : now; }
  else if (n.kind === "fixed" || n.kind === "done") { n.site = 0; n.hide = now; }
  else throw new Invalid("kind");
  return n;
}
// Закрити повідомлення. left: інтернет відновили не всюди, тож для решти місць воно діє далі
function end(env, id, left) {
  if (!left) return env.DB.prepare("UPDATE notices SET closed = ? WHERE id = ? AND closed IS NULL").bind(Date.now(), uuid(id));
  const rest = places(left);
  if (!rest.villages.length) throw new Invalid("left"); // порожній список означав би «усі села»
  return env.DB.prepare("UPDATE notices SET villages = ?, streets = ?, message = ? WHERE id = ? AND closed IS NULL")
    .bind(JSON.stringify(rest.villages), JSON.stringify(rest.streets), text(left.message, MAX.message), uuid(id));
}

const actions = {
  async "/send"(env, d, hook) {
    const n = parse(d);
    const [added] = await env.DB.batch([
      env.DB.prepare("INSERT INTO notices (id, kind, villages, streets, text, starts, ends, sent, site, hide, message, viber, tried) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
        .bind(n.id, n.kind, JSON.stringify(n.villages), JSON.stringify(n.streets), n.text, n.starts, n.ends, n.sent, n.site, n.hide, n.message, n.message ? "sending" : null, n.sent),
      ...(d.closes ? [end(env, d.closes, d.left)] : []),
    ]);
    if (added.meta.changes && n.message) await deliver(env, n.id, n.message, hook); // changes 0: телефон повторив запит, який уже дійшов
  },
  async "/retry"(env, d, hook) {
    const now = Date.now();
    const n = await env.DB.prepare("UPDATE notices SET viber = 'sending', error = NULL, tried = ?1 WHERE id = ?2 AND message <> '' AND (viber IN ('failed', 'unknown') OR (viber = 'sending' AND tried < ?3)) RETURNING message")
      .bind(now, uuid(d.id), now - STUCK).first();
    if (n) await deliver(env, d.id, n.message, hook);
  },
  async "/close"(env, d) {
    await end(env, d.id, d.left).run();
  },
};

const row = (n) => ({ ...n, villages: JSON.parse(n.villages), streets: JSON.parse(n.streets) });

// для сторінки надсилання: усе чинне й останні 20
async function list(env) {
  const now = Date.now();
  const { results } = await env.DB.prepare("SELECT * FROM notices WHERE (closed IS NULL AND hide > ?) OR id IN (SELECT id FROM notices ORDER BY sent DESC LIMIT 20) ORDER BY sent DESC").bind(now).all();
  return results.map((n) => ({ ...row(n), active: !n.closed && n.hide > now, viber: n.viber === "sending" && n.tried < now - STUCK ? "unknown" : n.viber }));
}
// для сайту: аварії, потім роботи, потім оголошення
async function shown(env) {
  const { results } = await env.DB.prepare("SELECT kind, villages, streets, text, starts, ends, sent FROM notices WHERE site = 1 AND closed IS NULL AND hide > ? ORDER BY CASE kind WHEN 'outage' THEN 0 WHEN 'works' THEN 1 ELSE 2 END, sent DESC LIMIT 10").bind(Date.now()).all();
  return results.map(row);
}

// ---------- запити ----------
async function handle(req, env, ctx, url, reply) {
  const path = url.pathname, get = req.method === "GET";
  if (get && path === "/notices") return Response.json({ items: await shown(env) }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=30" } });
  if (!get && path === "/login") return reply(...(await login(req, env)));
  if (!(get ? path === "/state" : Object.hasOwn(actions, path))) return reply({ error: "notfound" }, 404);

  const me = await readSession(env, req);
  if (!me) return reply({ error: "signin" }, 401);
  if (get) {
    const [notices, ch] = await Promise.all([list(env), channel(env)]);
    return reply({ notices, channel: ch, session: me.until - Date.now() < RENEW ? await newSession(env, me.id) : undefined });
  }
  if (Number(req.headers.get("Content-Length") || 0) > MAX.body) throw new Invalid("long");
  const data = await req.json().catch(() => null);
  if (!data || typeof data !== "object") throw new Invalid("json");
  const work = actions[path](env, data, url.origin + "/viber");
  ctx.waitUntil(work.catch(() => {})); // якщо телефон посеред надсилання втратить зв'язок, усе одно доводимо справу до кінця
  await work;
  return reply({ notices: await list(env) });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/viber") return new Response("ok");
    const cors = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400", Vary: "Origin" };
    const reply = (body, status = 200) => Response.json(body, { status, headers: { ...cors, "Cache-Control": "no-store" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "GET" && req.method !== "POST") return reply({ error: "method" }, 405);
    try {
      return await handle(req, env, ctx, url, reply);
    } catch (e) {
      if (e instanceof Invalid) return reply({ error: e.message }, 400);
      console.error(JSON.stringify({ event: "error", path: url.pathname, message: String(e && e.message) }));
      return reply({ error: "server" }, 500);
    }
  },
};
