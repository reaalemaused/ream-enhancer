// Ream Enhancer premium check (Supabase Edge Function).
// Codes live only in the private `ream` schema; the website never sees them.
//   POST {action:"verify", code}  -> {ok, token, expires, plan}   (rate limited per IP)
//   POST {action:"check",  token} -> {plan, expires}
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });
const ORIGINS = (Deno.env.get("REAM_ALLOWED_ORIGINS") ??
  "https://reaalemaused.github.io,http://localhost:8790,http://localhost:8765").split(",").map((s) => s.trim());
const TOKEN_DAYS = 30, MAX_ATTEMPTS = 8, WINDOW_MIN = 10;
const enc = new TextEncoder();

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "3600",
    "Vary": "Origin",
  };
}
const reply = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

let keyP: Promise<CryptoKey> | null = null;
function signingKey() {
  keyP ??= (async () => {
    const [row] = await sql`select value from ream.app_config where key = 'token_secret'`;
    return crypto.subtle.importKey("raw", enc.encode(row.value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  })().catch((e) => { keyP = null; throw e; });
  return keyP;
}
async function issue() {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_DAYS * 86400;
  const body = b64url(enc.encode(JSON.stringify({ plan: "premium", exp })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(), enc.encode(body)));
  return { token: `${body}.${b64url(sig)}`, exp };
}
async function check(token: string) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await signingKey(), fromB64url(sig), enc.encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return p.plan === "premium" && p.exp > Date.now() / 1000 ? p : null;
  } catch { return null; }
}
async function sha(s: string) { return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
function same(a: Uint8Array, b: Uint8Array) { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return reply(req, 405, { detail: "Method not allowed." });
  let data: { action?: string; code?: string; token?: string };
  try { data = await req.json(); } catch { return reply(req, 400, { detail: "Bad request." }); }
  try {
    if (data.action === "check") {
      const p = await check(data.token ?? "");
      return reply(req, 200, p ? { plan: "premium", expires: p.exp } : { plan: "free" });
    }
    if (data.action !== "verify") return reply(req, 400, { detail: "Unknown action." });

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    const [{ n }] = await sql`select count(*)::int as n from ream.premium_attempts
      where ip = ${ip} and not ok and created_at > now() - make_interval(mins => ${WINDOW_MIN})`;
    if (n >= MAX_ATTEMPTS) return reply(req, 429, { detail: "Too many attempts. Please wait a few minutes and try again." });
    await new Promise((r) => setTimeout(r, 350));                     // slow down guessing

    const code = String(data.code ?? "").trim().toUpperCase();
    let ok = false;
    if (code.length >= 4 && code.length <= 64) {
      const want = await sha(code);
      const rows = await sql`select code from ream.premium_codes where active`;
      for (const r of rows) if (same(await sha(r.code), want)) ok = true;   // compare every row, constant time
    }
    await sql`insert into ream.premium_attempts (ip, ok) values (${ip}, ${ok})`;
    if (Math.random() < 0.05) await sql`delete from ream.premium_attempts where created_at < now() - interval '1 day'`;
    if (!ok) return reply(req, 403, { detail: "That code isn't valid." });
    const t = await issue();
    return reply(req, 200, { ok: true, token: t.token, expires: t.exp, plan: "premium" });
  } catch (e) {
    console.error(e);
    return reply(req, 500, { detail: "Premium check is unavailable right now. Please try again shortly." });
  }
});
