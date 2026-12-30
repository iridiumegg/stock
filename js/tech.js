import { configured, makeClient, rpc, h, $, fmt, when, matches, stockTag, store, toast, setupNeeded } from "./common.js?v=7";

const app = $("#app");
const db = configured ? makeClient(false) : null;
let state = null;                       // parts and jobs from the database
let query = "", category = "", jobQuery = "", busy = false, lastDone = null;
const CART_HOURS = 2;                   // a forgotten list should not greet you tomorrow

const newCart = (kind = "take") => ({ kind, lines: {}, job: null, batch: null, at: Date.now() });
let cart = store.get("cart");
if (!cart || Date.now() - cart.at > CART_HOURS * 36e5) cart = newCart();

const saveCart = () => { cart.at = Date.now(); store.set("cart", cart); };
const token = () => store.get("token");
const item = (id) => state.items.find((i) => i.id === id);
// A list entry is keyed by part, or "part:job" when the parts belong to a job.
const held = (key) => { const [id, job] = key.split(":"); return job ? item(id)?.held.find((x) => x.job_id === job) : null; };
const known = (key) => item(key.split(":")[0]) && (!key.includes(":") || held(key));
// While a try is unconfirmed, cart.sent remembers what was sent: it may have saved,
// in which case the parts are rightly gone from the list but must still show here.
const lines = () => Object.entries(cart.lines).map(([key, qty]) => {
  const sent = cart.sent?.find((l) => l.key === key);
  return known(key) ? { ...item(key.split(":")[0]), key, take: qty, from: held(key) } : sent && { ...sent, take: qty };
}).filter(Boolean);
const uuid = () => crypto.randomUUID();
const go = (step) => { if (location.hash === "#" + step) render(); else location.hash = step; };
const replace = (step) => { history.replaceState(null, "", "#" + step); render(); };

// --- Sign-in ----------------------------------------------------------------
const gate = (body) => { app.innerHTML = `<div class="brandband"></div><main class="gate stack"><img class="logo" src="assets/logo.svg" alt="ES2">${body}</main>`; };

function showTap(message = "") {
  gate(`<h1>Tap the chip in the stock room</h1>${message ? `<p class="alert" role="alert">${h(message)}</p>` : ""}
    <p>Hold your phone near the NFC chip, then open the link that appears.</p>
    <p><a href="admin.html">Admin sign-in</a></p>`);
}

async function showNames() {
  const key = store.get("room");
  if (!key) return showTap();
  gate("<p>Loading names…</p>");
  try {
    const techs = await rpc(db, "room_techs", { p_key: key });
    const last = store.get("lastTech");
    techs.sort((a, b) => (b.id === last) - (a.id === last));
    if (!techs.length) return gate("<h1>No technicians yet</h1><p>The admin needs to add your name and PIN first.</p>");
    gate(`<h1>Who are you?</h1><div class="names">${techs.map((t) => `<button data-id="${t.id}">${h(t.name)}</button>`).join("")}</div>`);
    $(".names").onclick = (e) => { const b = e.target.closest("button"); if (b) showPin(techs.find((t) => t.id === b.dataset.id)); };
  } catch (e) {
    if (e.code === "28000") { store.set("room", null); return showTap(e.message); }
    gate(`<p class="alert" role="alert">${h(e.message)}</p><button class="btn" id="again">Try again</button>`);
    $("#again").onclick = showNames;
  }
}

function showPin(tech) {
  gate(`<h1>Hi, ${h(tech.name)}</h1><form class="stack"><label class="field">PIN
    <input class="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="6" required></label>
    <p class="alert" role="alert" hidden></p><button class="btn wide">Sign in</button>
    <button type="button" class="link">Not you? Pick another name</button></form>`);
  const input = $(".pin"), alert = $(".alert"), btn = $(".btn");
  input.focus();
  $(".link").onclick = showNames;
  $("form").onsubmit = async (e) => {
    e.preventDefault(); btn.disabled = true; alert.hidden = true;
    let msg = "";
    try {
      const r = await rpc(db, "tech_login", { p_key: store.get("room"), p_tech: tech.id, p_pin: input.value });
      if (r.ok) {
        if (store.get("cartOwner") !== tech.id) { cart = newCart(); store.set("cart", null); }
        store.set("cartOwner", tech.id); store.set("lastTech", tech.id); store.set("token", r.token);
        return start();
      }
      msg = r.reason === "locked" ? `Too many wrong tries. Try again after ${when(r.until)}, or ask the admin to reset your PIN.`
        : r.reason === "pin" ? `That PIN is not right. ${r.left} ${r.left === 1 ? "try" : "tries"} left.`
        : "That name was removed. Pick another.";
    } catch (err) { msg = err.message; }
    alert.textContent = msg; alert.hidden = false; btn.disabled = false; input.value = ""; input.focus();
  };
}

async function signOut() {
  if (lines().length && !confirm("Sign out? The parts you picked have not been saved.")) return;
  const t = token();
  store.set("token", null); store.set("cart", null); cart = newCart(); state = null;
  rpc(db, "tech_logout", { p_token: t }).catch(() => {});
  history.replaceState(null, "", location.pathname);
  showNames();
}

// --- Data -------------------------------------------------------------------
let notice = "";                        // shown once, at the top of the next screen drawn
const noticeBox = () => notice ? `<p class="alert" role="alert">${h(notice)}</p>` : "";

// Someone else may have taken parts on this list. Fix the list and say what changed,
// so nobody walks off with parts that will not be logged.
const jobNow = () => state.jobs.find((j) => j.id === cart.job) ?? (cart.batch ? cart.sentJob : undefined);
async function sync() {
  await load();
  if (cart.batch) return "";
  const said = [];
  for (const [key, qty] of Object.entries(cart.lines)) {
    const max = known(key) ? limit(key) : 0, name = cart.names?.[key] || "A part";
    if (max >= qty) continue;
    if (max > 0) { cart.lines[key] = max; said.push(`${name}: only ${fmt(max)} left, so your list now says ${fmt(max)}.`); }
    else { delete cart.lines[key]; said.push(`${name}: ${item(key.split(":")[0]) ? "none left" : "removed from the parts list"}, so it is off your list.`); }
  }
  if (cart.job && !state.jobs.some((j) => j.id === cart.job)) { cart.job = null; said.push("That job was closed. Choose another."); }
  if (said.length) store.set("cart", cart);
  return said.join(" ");
}

async function load() { state = await rpc(db, "tech_state", { p_token: token() }); }

function handle(e) {
  if (e.code === "28000") { store.set("token", null); showNames(); return true; }
  return false;
}

async function start() {
  if (!token()) return showNames();
  try {
    notice = await sync();
    const s = location.hash.slice(1);
    if (["parts", "log"].includes(s)) render(); else replace("parts");
  } catch (e) {
    if (handle(e)) return;
    gate(`<p class="alert" role="alert">${h(e.message)}</p><button class="btn" id="again">Try again</button>`);
    $("#again").onclick = start;
  }
}

// --- Screens ----------------------------------------------------------------
const top = (title, right, action) => `<header class="top"><div class="in"><strong>${title}</strong><button data-do="${action}">${right}</button></div></header>`;

function render() {
  if (!state) return;
  const step = location.hash.slice(1);
  if ((step === "job" || step === "review") && !lines().length) return replace("parts");
  if (step === "review" && !jobNow()) return replace("job");
  if (step === "done" && !lastDone) return replace("parts");
  ({ job: jobScreen, review: reviewScreen, done: doneScreen, log: logScreen }[step] || partsScreen)();
  if (step !== "log") notice = "";       // My log does not show it, so keep it for the next screen
  scrollTo(0, 0);
}

function partsScreen() {
  const cats = [...new Set(state.items.map((i) => i.category).filter(Boolean))].sort();
  if (!cats.includes(category)) category = "";
  app.innerHTML = top("ES2 Stock Room", "My log", "log") + `<main class="page stack">${noticeBox()}
    <div class="row" style="justify-content:space-between"><h1>Hi, ${h(state.name)}</h1><button class="link" data-do="out">Not you?</button></div>
    <div class="seg"><button data-kind="take" aria-pressed="${cart.kind === "take"}">Take parts</button><button data-kind="return" aria-pressed="${cart.kind === "return"}">Return parts</button></div>
    <input type="search" placeholder="Search part, stock #, bin or job #" aria-label="Search parts" value="${h(query)}">
    ${cats.length > 1 ? `<div class="chips">${["", ...cats].map((c) => `<button data-cat="${h(c)}" aria-pressed="${c === category}">${h(c || "All")}</button>`).join("")}</div>` : ""}
    <div id="list"></div></main><div id="bar"></div>`;
  $("input[type=search]").oninput = (e) => { query = e.target.value.trim(); listParts(); };
  listParts(); cartBar();
}

const limit = (key) => cart.kind !== "take" ? 999999 : key.includes(":") ? held(key)?.qty ?? 0 : item(key).qty;

function control(key) {
  const q = cart.lines[key], from = held(key), what = h(item(key.split(":")[0]).name) + (from ? ` for job ${h(from.job_no)}` : "");
  if (q) return `<span class="step"><button data-step="-1" aria-label="One less">−</button><input inputmode="numeric" pattern="[0-9]*" value="${q}" aria-label="Quantity of ${what}"><button data-step="1" aria-label="One more">+</button></span>`;
  return limit(key) > 0 ? `<button class="btn line small" data-step="1" aria-label="Add ${what}">Add</button>` : "";
}

// Material ordered for a job has no general stock to take from.
const listed = (i) => cart.kind === "return" || !i.job_only || i.held.length > 0;
const source = (i, key, qty, label) => `<div class="act" data-key="${key}"><span class="num"><b style="display:inline">${fmt(qty)}</b> ${h(i.unit)} ${label}</span><span class="ctl">${control(key)}</span></div>`;
const picked = (id) => Object.keys(cart.lines).some((k) => k.startsWith(id));
const binRow = (i) => `<div class="bin ${picked(i.id) ? "picked" : ""}" data-id="${i.id}">
  <div class="loc ${i.location ? "" : "none"}">${h(i.location || "No bin")}</div>
  <div class="body"><b>${h(i.name)}</b><span class="meta">${h(i.stock_no)}</span>
  ${i.job_only && cart.kind === "take" ? "" : source(i, i.id, i.qty, i.job_only ? "in stock" : "in stock " + stockTag(i))}
  ${cart.kind === "take" ? i.held.map((x) => source(i, `${i.id}:${x.job_id}`, x.qty, `for job <b class="nw" style="display:inline-block">${h(x.job_no)}</b>`)).join("") : ""}</div></div>`;

function listParts() {
  const found = state.items.filter((i) => listed(i) && (!category || i.category === category)
    && matches(`${i.name} ${i.stock_no} ${i.location} ${i.category} ${i.held.map((x) => x.job_no + " " + x.name).join(" ")}`, query));
  $("#list").innerHTML = found.map(binRow).join("")
    || `<p class="empty">${state.items.length ? "No parts match. Try fewer words or another category." : "No parts have been added yet. Ask the admin to add them."}</p>`;
}

function setQty(key, qty) {
  const max = limit(key), from = held(key);
  if (qty > max) { qty = max; toast(`Only ${fmt(max)} ${item(key.split(":")[0]).unit} ${from ? "held for job " + from.job_no : "in stock"}. If the shelf has more, tell the admin.`); }
  if (qty > 0) cart.lines[key] = qty; else delete cart.lines[key];
  (cart.names ??= {})[key] = item(key.split(":")[0]).name + (from ? ` (job ${from.job_no} material)` : "");
  saveCart();
}

function cartBar() {
  const n = lines().length, bar = $("#bar");
  // Redraw only when the count changes. Leaving a quantity box fires this mid-tap,
  // and replacing the button then would swallow the tap.
  if (!bar || bar.dataset.n === String(n)) return;
  bar.dataset.n = n;
  bar.innerHTML = n ? `<div class="cartbar"><div class="in"><span><b>${n} ${n === 1 ? "part" : "parts"}</b> picked</span><button class="btn" data-do="job">Choose job</button></div></div>` : "";
}

function jobScreen() {
  app.innerHTML = top("Which job?", "Back", "back") + `<main class="page stack">${noticeBox()}
    <input type="search" placeholder="Search job number or name" aria-label="Search jobs" value="${h(jobQuery)}"><div id="jobs" class="jobs"></div></main>`;
  const draw = () => {
    const btn = (j) => `<button data-job="${j.id}"><b>${h(j.job_no)}</b>${h(j.name)}${j.notes ? `<br><span class="muted">${h(j.notes)}</span>` : ""}</button>`;
    const recent = jobQuery ? [] : state.recent_jobs.map((id) => state.jobs.find((j) => j.id === id)).filter(Boolean);
    const rest = state.jobs.filter((j) => !recent.includes(j) && matches(`${j.job_no} ${j.name} ${j.notes}`, jobQuery));
    $("#jobs").innerHTML = (recent.length ? `<h2>Your recent jobs</h2>${recent.map(btn).join("")}<h2 style="margin-top:1.5rem">All open jobs</h2>` : "")
      + (rest.map(btn).join("") || (recent.length ? "" : `<p class="empty">${state.jobs.length ? "No open job matches that." : "There are no open jobs. Ask the admin to add one."}</p>`));
  };
  $("input[type=search]").oninput = (e) => { jobQuery = e.target.value.trim(); draw(); };
  draw();
}

const lineList = (ls) => `<ul class="lines">${ls.map((l) => `<li><span>${h(l.name)}<br><span class="muted">${h(l.stock_no)}${l.from ? `<br>From job ${h(l.from.job_no)} material` : ""}</span></span><span class="num">${fmt(l.take)} ${h(l.unit)}</span></li>`).join("")}</ul>`;

function reviewScreen() {
  const job = jobNow(), take = cart.kind === "take";
  app.innerHTML = top(take ? "Check and take" : "Check and return", "Back", "back") + `<main class="page stack">${noticeBox()}
    <div class="row" style="justify-content:space-between;flex-wrap:nowrap"><div><h1>Job ${h(job.job_no)}</h1><p>${h(job.name)}</p></div><button class="link" data-do="back" style="white-space:nowrap">Change job</button></div>
    ${lineList(lines())}${take ? "" : '<p class="muted">Parts go back to the stock or job they were taken from.</p>'}<p class="alert" id="err" role="alert" hidden></p><button class="link" data-do="parts" style="justify-self:start">Change parts</button></main>
    <div class="cartbar"><div class="in"><button class="btn wide" data-do="submit">${take ? "Take these parts" : "Return these parts"}</button></div></div>`;
}

async function submit(btn) {
  if (busy) return;
  busy = true; btn.disabled = true; const label = btn.textContent; btn.textContent = "Saving…";
  // Same number on every retry, so a dropped signal cannot log it twice.
  const now = JSON.stringify([cart.kind, cart.job, cart.lines]);
  if (!cart.batch) { cart.batch = uuid(); cart.tried = now; cart.sent = lines(); cart.sentJob = jobNow(); store.set("cart", cart); }
  const changed = cart.tried !== now;
  const ls = lines(), job = jobNow();
  try {
    const res = await rpc(db, "tech_submit", { p_token: token(), p_batch: cart.batch, p_kind: cart.kind, p_job: cart.job, p_lines: ls.map((l) => ({ item: l.id, qty: l.take, from: l.from?.job_id ?? null })) });
    lastDone = { ls, job, kind: cart.kind };
    if (res.repeat && changed) {
      // An earlier try saved, then the list was edited. We cannot tell which list it had.
      cart = newCart(); store.set("cart", null);
      alert("An earlier try already saved. Check My log to see exactly what was recorded before you log anything else.");
      await load().catch(() => {});
      return replace("log");
    }
    cart = newCart(); store.set("cart", null); query = ""; category = ""; jobQuery = "";
    replace("done");
    load().catch(() => {});
  } catch (e) {
    if (handle(e)) return;
    if (e.refused) {
      // Nothing saved. Redraw from fresh counts so the screen matches the next try.
      cart.batch = cart.sent = cart.sentJob = null; store.set("cart", cart);
      const changed = await sync().catch(() => "");
      notice = `Not saved. ${e.message} ${changed}`.trim();
      return !lines().length ? replace("parts") : !cart.job ? replace("job") : render();
    }
    const a = $("#err");
    if (a) { a.textContent = e.offline ? "No signal. Try again when you have a connection; it will only count once." : e.message; a.hidden = false; a.scrollIntoView({ block: "center" }); }
    btn.disabled = false; btn.textContent = label;
  } finally { busy = false; }
}

function doneScreen() {
  const d = lastDone, take = d.kind === "take";
  app.innerHTML = top("ES2 Stock Room", "My log", "log") + `<main class="page stack">
    <div class="done" role="status"><h1>${take ? "Checked out" : "Returned"}</h1><p>${take ? "To" : "From"} job ${h(d.job.job_no)}, ${h(d.job.name)}</p></div>
    ${lineList(d.ls)}<button class="btn wide" data-do="parts">Take or return more</button><button class="link" data-do="out">Sign out of this phone</button></main>`;
}

async function logScreen() {
  app.innerHTML = top("My log", "Back to parts", "parts") + '<main class="page"><p class="empty">Loading…</p></main>';
  try {
    const rows = await rpc(db, "tech_history", { p_token: token() });
    if (location.hash !== "#log") return;
    $(".page").innerHTML = rows.length ? `<ul class="lines">${rows.map((r) => `<li><span>${h(r.item)}<br><span class="muted">Job ${h(r.job_no)}, ${h(when(r.created_at))}${r.held_no ? `<br>${r.kind === "take" ? "From" : "Back to"} job ${h(r.held_no)} material` : ""}${r.note ? "<br>" + h(r.note) : ""}</span></span><span class="num">${r.undo ? "Undone" : r.kind === "take" ? "Took" : "Returned"}<br>${fmt(Math.abs(r.delta))} ${h(r.unit)}</span></li>`).join("")}</ul>`
      : '<p class="empty">Nothing logged yet. Parts you take will show here.</p>';
  } catch (e) { if (!handle(e)) $(".page").innerHTML = `<p class="alert" role="alert">${h(e.message)}</p>`; }
}

// --- Taps -------------------------------------------------------------------
app.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || !state) return;
  const d = b.dataset;
  if (d.do === "submit") submit(b);
  else if (d.do === "back") history.back();
  else if (d.do === "out") signOut();
  else if (d.do) go(d.do);
  else if (d.kind) {
    if (d.kind === cart.kind) return;
    if (lines().length && !confirm("Switching clears the parts you picked. Switch?")) return;
    cart = newCart(d.kind); saveCart(); partsScreen();
  } else if (d.cat !== undefined) {
    category = d.cat;
    b.parentElement.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b));
    listParts();
  } else if (d.step) {
    const row = b.closest(".act"), key = row.dataset.key;
    setQty(key, (cart.lines[key] || 0) + Number(d.step));
    refreshRow(row);
  } else if (d.job) { cart.job = d.job; saveCart(); go("review"); }
});

function refreshRow(row) {
  const bin = row.closest(".bin");
  $(".ctl", row).innerHTML = control(row.dataset.key);
  bin.classList.toggle("picked", picked(bin.dataset.id));
  cartBar();
}
app.addEventListener("focusin", (e) => { if (e.target.closest(".step input")) e.target.select(); });
// Count while typing, so tapping "Choose job" straight away uses the new number.
app.addEventListener("input", (e) => {
  const inp = e.target.closest(".step input");
  if (!inp) return;
  const n = parseInt(inp.value.replace(/\D/g, ""), 10) || 0;
  if (n > 0) { const key = inp.closest(".act").dataset.key; setQty(key, n); if (cart.lines[key] !== n) inp.value = cart.lines[key]; cartBar(); }
});
app.addEventListener("change", (e) => {
  const inp = e.target.closest(".step input");
  if (!inp) return;
  const row = inp.closest(".act");
  setQty(row.dataset.key, parseInt(inp.value.replace(/\D/g, ""), 10) || 0);
  refreshRow(row);
});

// The chip holds a link ending in #k=<room key>. Keep the key, tidy the address.
function readChip() {
  const m = location.hash.match(/^#k=([\w-]+)$/);
  if (!m) return false;
  store.set("room", m[1]); history.replaceState(null, "", location.pathname);
  return true;
}
addEventListener("hashchange", () => { if (readChip()) start(); else render(); });
// Coming back to a phone that slept: show today's counts, not an old list.
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !state || busy) return;
  try {
    const changed = await sync();
    if (busy) return;
    if (changed) { notice = `${notice} ${changed}`.trim(); render(); }
    else if (["#parts", ""].includes(location.hash) && !document.activeElement?.matches("input")) { listParts(); cartBar(); }
  } catch (e) { handle(e); }
});

if (!configured) app.innerHTML = setupNeeded;
else { readChip(); start(); }
