// Data-backend switch, mounted at /functions/v1/app-settings (see src/app.js).
// GET  -> { data_backend: "supabase" | "server" } for everyone (public, read-only).
// PUT  -> sets data_backend. Needs "Authorization: Bearer <access token>" of a user whose user_roles row
//         has role = 'admin'. The token may be a server-issued token (checked with JWT_SECRET) or a
//         Supabase token (checked with Supabase Auth via SUPABASE_URL + SUPABASE_PUBLISHABLE_KEY).
// The value is stored in public.app_settings on this server's database only; live Supabase is not changed.
import express from "express";
import jwt from "jsonwebtoken";
import { query } from "../_shared/db.js";

export const router = express.Router();
router.use(express.json());
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const KEY = "data_backend";
const ALLOWED = new Set(["supabase", "server"]);

async function currentValue() {
  const { rows } = await query("SELECT value FROM public.app_settings WHERE key = $1", [KEY]);
  const v = rows[0]?.value;
  return ALLOWED.has(v) ? v : "supabase";
}

// Returns the user id for a token issued by this server (same check as the REST layer), or null.
export function userIdFromServerToken(token) {
  if (!token || !process.env.JWT_SECRET) return null;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (!payload.sub || payload.role === "anon") return null;
    return String(payload.sub).toLowerCase();
  } catch {
    return null;
  }
}

// Returns the Supabase user id for a valid access token, or null.
export async function userIdFromSupabaseToken(token, fetchImpl = fetch) {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const apikey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !apikey || !token) return null;
  const r = await fetchImpl(`${url}/auth/v1/user`, {
    headers: { apikey, Authorization: `Bearer ${token}` },
  });
  if (!r.ok) return null;
  const body = await r.json().catch(() => null);
  return body?.id || null;
}

export async function isAdmin(userId) {
  const { rows } = await query(
    "SELECT 1 FROM public.user_roles WHERE user_id = $1 AND role = 'admin' LIMIT 1",
    [userId]
  );
  return rows.length > 0;
}

router.get("/", async (_req, res) => {
  try {
    res.json({ data_backend: await currentValue() });
  } catch (e) {
    res.status(500).json({ error: "read failed" });
  }
});

router.put("/", async (req, res) => {
  const want = req.body?.data_backend;
  if (!ALLOWED.has(want)) return res.status(400).json({ error: "data_backend must be supabase or server" });

  const token = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  try {
    // A token from this server (server sign-in) or from Supabase (Supabase sign-in) both count.
    const userId = userIdFromServerToken(token) || (await userIdFromSupabaseToken(token));
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admin only" });

    await query(
      `INSERT INTO public.app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [KEY, JSON.stringify(want)]
    );
    res.json({ data_backend: want });
  } catch (e) {
    res.status(500).json({ error: "update failed" });
  }
});
