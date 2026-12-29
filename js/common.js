// Shared by both pages. No build step: edit and push.
const cfg = window.STOCKROOM_CONFIG || {};
export const configured = Boolean(cfg.supabaseUrl && cfg.supabaseKey);

export const makeClient = (keepSignedIn) => window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
  auth: { persistSession: keepSignedIn, autoRefreshToken: keepSignedIn, detectSessionInUrl: keepSignedIn, storageKey: "es2-stock-admin" },
});

// Calls a database function. Every failure becomes a message a person can act on.
export async function rpc(db, name, args = {}) {
  let res;
  try { res = await db.rpc(name, args); } catch (e) { res = { error: e }; }
  if (!res.error) return res.data;
  const { code, message = "" } = res.error;
  // A 5-character database code means the change was refused and nothing saved.
  // Anything else (timeout, gateway error, no signal) may have saved, so callers
  // must retry with the same checkout number.
  const refused = /^[0-9A-Z]{5}$/.test(code || "") && !/^08/.test(code);
  const offline = !refused && !/^PGRST/.test(code || "");
  const friendly = code === "P0001" || code === "28000" || (code === "42501" && /^Admin/.test(message));
  const err = new Error(offline ? "No connection to the stock room database. Check your signal and try again."
    : /^PGRST30[1-3]$/.test(code) ? "Your sign-in has expired. Reload the page and sign in again." : friendly ? message : code === "23514" ? "One of those values is too long or not allowed."
    : `Something went wrong. Try again. (${code || message || "unknown"})`);
  err.code = code; err.offline = offline; err.refused = refused;
  throw err;
}

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
export const $ = (sel, root = document) => root.querySelector(sel);
export const fmt = (n) => Number(n).toLocaleString("en-US");
export const when = (t) => t ? new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";
export const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;
export const matches = (text, q) => q.toLowerCase().split(/\s+/).every((w) => text.toLowerCase().includes(w));
export const stockTag = (i) => i.qty <= 0 ? '<span class="tag out">Out</span>'
  : i.min_qty > 0 && i.qty <= i.min_qty ? '<span class="tag low">Low</span>' : "";

export const store = {
  get(k) { try { return JSON.parse(localStorage.getItem("es2-stock-" + k)); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem("es2-stock-" + k) : localStorage.setItem("es2-stock-" + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

export function toast(msg, ms = 3500) {
  let t = $("#toast");
  if (!t) { t = document.createElement("div"); t.id = "toast"; t.setAttribute("role", "status"); }
  // A modal dialog covers the page, so the message goes inside it.
  ($("dialog[open]") || document.body).append(t);
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

export const setupNeeded = `<div class="brandband"></div><main class="gate stack"><img class="logo" src="assets/logo.svg" alt="ES2">
  <h1>Setup needed</h1><p>This app is not connected to its database yet. Add the Supabase URL and key to <b>config.js</b>, following the README.</p></main>`;
