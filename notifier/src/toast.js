/**
 * Minimal Toast API client - only what the safety-net poll needs.
 *
 * Toast's own advice for every webhook: "All Toast webhooks have a fallback
 * API. Your integration should periodically query the fallback API in case you
 * miss a webhook." Three shifts of silence is what happens without one.
 *
 * Kept deliberately small. This worker reads orders and nothing else; it never
 * writes to Toast.
 */

const TOKEN_KEY = "toast_token";
const TOKEN_EXP = "toast_token_expires";

/**
 * A machine-client access token, cached in D1 until shortly before it expires.
 * Toast tokens last a day, so this is one login per day rather than one per
 * minute.
 */
export async function token(env) {
  const now = Date.now();
  try {
    const { results } = await env.DB.prepare(
      "SELECT k, v FROM meta WHERE k IN (?1, ?2)").bind(TOKEN_KEY, TOKEN_EXP).all();
    const m = Object.fromEntries((results ?? []).map((r) => [r.k, r.v]));
    if (m[TOKEN_KEY] && Number(m[TOKEN_EXP] ?? 0) > now + 60_000) return m[TOKEN_KEY];
  } catch (e) {
    console.error("token cache read failed:", e.message);
  }

  const r = await fetch(
    `https://${env.TOAST_HOST}/authentication/v1/authentication/login`,
    { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: env.TOAST_CLIENT_ID,
                             clientSecret: env.TOAST_CLIENT_SECRET,
                             userAccessType: "TOAST_MACHINE_CLIENT" }) });
  if (!r.ok) throw new Error(`Toast login ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const access = j?.token?.accessToken;
  if (!access) throw new Error("Toast login returned no accessToken");

  // expiresIn is seconds; refresh a minute early rather than racing it.
  const expires = now + (Number(j?.token?.expiresIn ?? 3600) - 60) * 1000;
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) " +
                     "DO UPDATE SET v = excluded.v").bind(TOKEN_KEY, access),
      env.DB.prepare("INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) " +
                     "DO UPDATE SET v = excluded.v").bind(TOKEN_EXP, String(expires)),
    ]);
  } catch (e) {
    console.error("token cache write failed (ignored):", e.message);
  }
  return access;
}

/**
 * Orders modified in the given window. One page is plenty for a one-minute
 * poll, but follow pages anyway so a long gap (a redeploy, an outage) still
 * catches up rather than silently truncating.
 */
export async function ordersModifiedSince(env, startISO, endISO) {
  const t = await token(env);
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const qs = new URLSearchParams({ modifiedStartDate: startISO,
                                     modifiedEndDate: endISO,
                                     page: String(page), pageSize: "100" });
    const r = await fetch(`https://${env.TOAST_HOST}/orders/v2/ordersBulk?${qs}`,
      { headers: { Authorization: `Bearer ${t}`,
                   "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID } });
    if (r.status === 429) {
      // Back off rather than hammer; the next cron is only a minute away.
      console.warn("Toast rate limited the poll; leaving it for the next run");
      break;
    }
    if (!r.ok) throw new Error(`ordersBulk ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const batch = await r.json();
    if (!Array.isArray(batch) || !batch.length) break;
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}
