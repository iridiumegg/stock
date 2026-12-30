import { configured, makeClient, rpc, h, $, fmt, when, natural, matches, stockTag, toast, setupNeeded } from "./common.js?v=7";

const app = $("#app");
const db = configured ? makeClient(true) : null;
const TABS = { inventory: "Inventory", jobs: "Jobs", techs: "Technicians", history: "History", setup: "Setup" };
let tab = "inventory", state = null;
let inv = { q: "", cat: "", show: "all", sort: "stock_no", desc: false };
let jobs = { q: "", show: "open", sort: "job_no", desc: true };
const freshHist = () => ({ kind: "", tech: "", job: "", item: "", from: "", to: "", sort: "time", desc: true });
let hist = freshHist(), histRows = [], histRun = 0;

const KIND = { take: "Taken", return: "Returned", receive: "Received", remove: "Removed", count: "Count set", move: "Moved" };
const heldQty = (i) => i.held.reduce((n, x) => n + x.qty, 0);
const openJobs = () => state.jobs.filter((j) => j.open).sort((a, b) => natural(b.job_no, a.job_no));
const signed = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + fmt(Math.abs(n));
const call = (name, args) => rpc(db, name, args);

// --- Sign-in ----------------------------------------------------------------
const gate = (body) => { app.innerHTML = `<div class="brandband"></div><main class="gate stack"><img class="logo" src="assets/logo.svg" alt="ES2">${body}</main>`; };

function showLogin(message = "") {
  state = null;
  gate(`<h1>Stock room admin</h1><form class="stack"><label class="field">Email<input type="email" name="email" autocomplete="username" required></label>
    <label class="field">Password<input type="password" name="password" autocomplete="current-password" required></label>
    <p class="alert" role="alert" ${message ? "" : "hidden"}>${h(message)}</p><button class="btn wide">Sign in</button>
    <button type="button" class="link">Forgot password</button></form><p><a href="./">Technician app</a></p>`);
  const f = $("form"), alert = $(".alert"), say = (m) => { alert.textContent = m; alert.hidden = false; };
  f.onsubmit = async (e) => {
    e.preventDefault(); $(".btn").disabled = true;
    const { error } = await db.auth.signInWithPassword({ email: f.email.value, password: f.password.value });
    if (!error) return start();
    $(".btn").disabled = false;
    say(error.code === "invalid_credentials" ? "That email or password is not right." : error.status ? error.message : "No connection. Check your internet and try again.");
  };
  $(".link").onclick = async () => {
    if (!f.email.reportValidity()) return;
    const { error } = await db.auth.resetPasswordForEmail(f.email.value, { redirectTo: location.origin + location.pathname });
    if (error) say(error.message); else toast("If that email belongs to an admin, a reset link is on its way.");
  };
}

function showNewPassword() {
  gate(`<h1>Set a new password</h1><form class="stack"><label class="field">New password <small>12 characters or more</small>
    <input type="password" name="password" minlength="12" autocomplete="new-password" required></label><p class="alert" role="alert" hidden></p><button class="btn wide">Save password</button></form>`);
  $("form").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await db.auth.updateUser({ password: e.target.password.value });
    if (error) { $(".alert").textContent = error.message; $(".alert").hidden = false; } else { toast("Password saved."); start(); }
  };
}

async function start() {
  const { data } = await db.auth.getSession();
  if (!data.session) return showLogin();
  try { state = await call("admin_state"); } catch (e) {
    if (e.code === "42501") { await db.auth.signOut(); return showLogin("That account is not a stock room admin."); }
    if (e.code === "PGRST301" || e.code === "PGRST303") { await db.auth.signOut({ scope: "local" }); return showLogin("Please sign in again."); }
    gate(`<p class="alert" role="alert">${h(e.message)}</p><button class="btn" id="again">Try again</button>`);
    $("#again").onclick = start; return;
  }
  const saved = location.hash.slice(1); if (TABS[saved]) tab = saved;
  app.innerHTML = `<div class="admin"><div class="side"><img class="logo" src="assets/logo.svg" alt="ES2"><nav aria-label="Admin">
    ${Object.entries(TABS).map(([k, v]) => `<button data-tab="${k}">${v}</button>`).join("")}</nav></div><main class="main"></main></div>`;
  render();
  const left = draft.all(), names = left.map((k) => k === "receive" ? "a delivery (Inventory, Receive stock)" : ((j) => j && `material for job ${j.job_no} (Jobs${j.open ? "" : ", show Closed jobs"}, Add)`)(find("jobs", k))).filter(Boolean);
  if (names.length) toast(`You have unfinished lists: ${names.join("; ")}. Open it to carry on.`.replace(/lists: ([^;]*)$/, "list: $1"), 9000);
}

async function refresh() { state = await call("admin_state"); render(); }
// After a save. Losing the connection here must not read as "not saved".
async function synced() {
  try { await refresh(); return true; } catch { toast("Saved. The list on screen is out of date, so reload the page when you have a connection. Do not enter it again.", 12000); return false; }
}

function render() {
  app.querySelectorAll("[data-tab]").forEach((b) => b.dataset.tab === tab ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  history.replaceState(null, "", "#" + tab);
  ({ inventory, jobs: jobsTab, techs, history: historyTab, setup })[tab]();
}
const main = (html) => { $(".main").innerHTML = html; };

// --- Table helpers ----------------------------------------------------------
const th = (s, key, label, num) => `<th class="${num ? "num" : ""}" aria-sort="${s.sort === key ? (s.desc ? "descending" : "ascending") : "none"}"><button data-sort="${key}">${label}${s.sort === key ? (s.desc ? " ↓" : " ↑") : ""}</button></th>`;
const sortPick = (s, opts) => `<select class="mobile-sort" aria-label="Sort by" data-sortpick>${Object.entries(opts).flatMap(([k, v]) => [[k, "", v + " ↑"], [k, "d", v + " ↓"]])
  .map(([k, d, v]) => `<option value="${k}|${d}" ${s.sort === k && s.desc === Boolean(d) ? "selected" : ""}>Sort: ${v}</option>`).join("")}</select>`;
const sortBy = (rows, s) => rows.sort((a, b) => {
  const x = a[s.sort], y = b[s.sort];
  const c = typeof x === "number" ? x - y : natural(String(x ?? ""), String(y ?? ""));
  return (s.desc ? -c : c) || natural(a.stock_no ?? a.job_no ?? "", b.stock_no ?? b.job_no ?? "");
});
const sample = (x) => x.is_sample ? ' <span class="tag quiet">Sample</span>' : "";
const opts = (list, sel) => list.map(([v, l]) => `<option value="${h(v)}" ${v === sel ? "selected" : ""}>${h(l)}</option>`).join("");

// --- Inventory --------------------------------------------------------------
const categories = () => [...new Set(["Other", ...state.items.map((i) => i.category).filter(Boolean)])].sort();
function inventory() {
  const cats = categories();
  if (!cats.includes(inv.cat)) inv.cat = "";
  main(`<div class="head"><h1>Inventory</h1><div class="row"><button class="btn line small" data-do="item-import">Import CSV</button><button class="btn line small" data-do="item-export">Export CSV</button><button class="btn line small" data-do="item-new">Add part</button><button class="btn small" data-do="item-receive">Receive stock</button></div></div>
    <div class="filters"><input type="search" placeholder="Search part, stock #, bin or job #" aria-label="Search inventory" value="${h(inv.q)}">
    <select aria-label="Category" data-f="cat">${opts([["", "All categories"], ...cats.map((c) => [c, c])], inv.cat)}</select>
    <select aria-label="Show" data-f="show">${opts([["all", "All parts"], ["in", "In stock only"], ["low", "Low or out"], ["held", "Held for jobs"], ["job", "Ordered for jobs"], ["archived", "Removed parts"]], inv.show)}</select>
    ${sortPick(inv, { stock_no: "Stock #", name: "Part", category: "Category", location: "Bin", qty: "In stock" })}</div><div id="t"></div>`);
  wire(inv, drawInv); drawInv();
}
function invRows() {
  return sortBy(state.items.filter((i) => i.archived === (inv.show === "archived") && (["archived", "held"].includes(inv.show) || i.job_only === (inv.show === "job") || (inv.show === "all" && inv.q)) && (inv.show !== "in" || i.qty > 0) && (inv.show !== "low" || stockTag(i)) && (inv.show !== "held" || i.held.length)
    && (!inv.cat || i.category === inv.cat) && matches(`${i.stock_no} ${i.name} ${i.location} ${i.category} ${i.held.map((x) => x.job_no).join(" ")}`, inv.q)), inv);
}
function drawInv() {
  const rows = invRows();
  $("#t").innerHTML = rows.length ? `<table><thead><tr>${th(inv, "stock_no", "Stock #")}${th(inv, "name", "Part")}${th(inv, "category", "Category")}${th(inv, "location", "Bin")}${th(inv, "qty", "In stock", 1)}${th(inv, "min_qty", "Low at", 1)}<th></th></tr></thead><tbody>
    ${rows.map((i) => `<tr data-id="${i.id}"><td><b>${h(i.stock_no)}</b>${sample(i)}</td><td>${h(i.name)}</td><td>${h(i.category)}</td><td class="nw" data-l="Bin">${h(i.location) || "none"}</td>
      <td class="num big"><b>${fmt(i.qty)}</b> ${h(i.unit)} ${i.job_only ? '<span class="tag quiet">Ordered for a job</span>' : stockTag(i)}${i.held.length ? `<br><span class="tag quiet">+${fmt(heldQty(i))} for jobs</span>` : ""}</td><td class="num" data-l="Low at">${fmt(i.min_qty)}</td>
      <td class="acts">${i.archived ? '<button class="btn line small" data-do="item-restore">Restore</button>' : '<button class="btn line small" data-do="item-adjust">Update</button><button class="btn line small" data-do="item-move">Move</button><button class="btn line small" data-do="item-edit">Edit</button>'}<button class="btn line small" data-do="item-history">History</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="empty">${state.items.length ? "No parts match these filters." : "No parts yet. Add one, or import a CSV."}</p>`;
}

function itemDialog(i) {
  const cats = categories();
  dialog(`<h2>${i ? "Edit part" : "Add part"}</h2>
    <div class="two"><label class="field">Stock #${i ? "" : " <small>blank if none</small>"}<input name="stock_no" maxlength="40" ${i ? "required" : ""} value="${h(i?.stock_no)}"></label><label class="field">Bin<input name="location" maxlength="40" value="${h(i?.location)}"></label></div>
    <label class="field">Part name<input name="name" maxlength="160" required value="${h(i?.name)}"></label>
    <div class="two"><label class="field">Category<input name="category" maxlength="60" list="cats" value="${h(i ? i.category : "Other")}"><datalist id="cats">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist></label><label class="field">Unit <small>ea, ft, box</small><input name="unit" maxlength="12" value="${h(i?.unit ?? "ea")}"></label></div>
    <div class="two">${i ? "" : '<label class="field">Quantity on the shelf<input name="qty" type="number" min="0" max="9999999" step="1" value="0"></label>'}<label class="field">Mark low at<input name="min" type="number" min="0" max="9999999" step="1" value="${i?.min_qty ?? 0}"></label></div>
    ${i ? "" : `<label class="field">Belongs to<select name="job">${owners(null, "")}</select></label>`}`,
  i ? "Save part" : "Add part", async (f) => {
    const x = !i && !state.items.some((s) => s.stock_no.toLowerCase() === f.stock_no.value.trim().toLowerCase()) && lookalikes(f.stock_no.value.trim(), f.name.value.trim())[0];
    if (x && !confirm(`${label(x)} is already on the list. Add this as a separate part anyway?`)) return false;
    await call("admin_save_item", { p_id: i?.id ?? null, p_stock_no: f.stock_no.value, p_name: f.name.value, p_category: f.category.value, p_location: f.location.value, p_unit: f.unit.value, p_min: Number(f.min.value), p_qty: Number(f.qty?.value ?? 0), p_job: f.job?.value || null });
    toast(i ? "Part saved." : "Part added.");
  }, i && { label: "Remove part", run: async () => {
    if (!confirm(`Remove ${i.name} from the list?${i.qty + heldQty(i) ? ` It still shows ${fmt(i.qty + heldQty(i))} ${i.unit} on the shelf.` : ""} Its history is kept, and you can restore it.`)) return false;
    toast(await call("admin_remove_item", { p_item: i.id }) === "archived" ? "Part removed. Find it under Removed parts." : "Part deleted.");
  } });
}

// Choices for whose material it is. Jobs already holding this part come first, with their count.
const has = (i, job) => !i ? 0 : job ? i.held.find((x) => x.job_id === job)?.qty ?? 0 : i.qty;
function owners(i, sel, onlyHeld) {
  const mine = i?.held ?? [], rest = onlyHeld ? [] : openJobs().filter((j) => !mine.some((x) => x.job_id === j.id));
  return opts([["", i ? `General stock (${fmt(i.qty)})` : "General stock"], ...mine.map((x) => [x.job_id, `Job ${x.job_no} ${x.name} (${fmt(x.qty)})`]), ...rest.map((j) => [j.id, `Job ${j.job_no} ${j.name}`])], sel);
}

function adjustDialog(i) {
  const batch = crypto.randomUUID();    // same on every retry, so it counts once
  dialog(`<h2>Update stock</h2><p>${h(i.name)}<br><b class="num">${fmt(i.qty)} ${h(i.unit)}</b> in stock${i.held.length ? `, <b class="num">${fmt(heldQty(i))}</b> held for jobs` : ""}</p>
    <label class="field">What happened<select name="kind">${opts([["receive", "Received material"], ["count", "Counted the shelf"], ["remove", "Took out (damaged, lost, sold)"]], "receive")}</select></label>
    <label class="field"><span id="bl">Where is it going</span><select name="job">${owners(i, "")}</select></label>
    <label class="field"><span id="ql">Quantity received</span><input name="qty" type="number" min="0" max="9999999" step="1" required inputmode="numeric"></label>
    <p id="after" class="muted num"></p><label class="field">Note <small>optional, such as a PO number</small><input name="note" maxlength="300"></label>`,
  "Save", async (f) => {
    const n = await call("admin_adjust", { p_item: i.id, p_kind: f.kind.value, p_qty: Number(f.qty.value), p_note: f.note.value, p_job: f.job.value || null, p_batch: batch });
    toast(`${fmt(n)} ${i.unit} ${f.job.value ? "held for that job" : "in stock"} now.`);
  });
  const f = $("dialog form");
  f.oninput = () => {
    const k = f.kind.value, q = Number(f.qty.value), now = has(i, f.job.value);
    $("#bl").textContent = k === "receive" ? "Where is it going" : "Whose material is it";
    $("#ql").textContent = { receive: "Quantity received", count: "Quantity on the shelf", remove: "Quantity taken out" }[k];
    $("#after").textContent = f.qty.value === "" ? "" : `New quantity ${f.job.value ? "for this job" : "in stock"}: ${fmt(k === "count" ? q : k === "receive" ? now + q : now - q)} ${i.unit}`;
  };
}

// Places a part can be: "" = general stock, a job's id = held in the stock room for
// that job, "on:" + id = out on that job.
async function moveDialog(i, from, after) {
  const batch = crypto.randomUUID(), out = await call("admin_item_jobs", { p_item: i.id });
  const places = [["", `General stock (${fmt(i.qty)})`, i.qty], ...out.map((x) => ["on:" + x.job_id, `On job ${x.job_no} ${x.name} (${fmt(x.qty)})`, x.qty]), ...i.held.map((x) => [x.job_id, `Stock room, held for job ${x.job_no} ${x.name} (${fmt(x.qty)})`, x.qty])];
  const max = (v) => places.find((p) => p[0] === v)?.[2] ?? 0;
  from ??= i.qty ? "" : (places.find((p) => p[2] > 0) ?? places[0])[0];
  let tried = null, other = null;
  dialog(`<h2>Move material</h2><p>${h(i.stock_no)} ${h(i.name)}</p>
    <label class="field">From<select name="from">${opts(places.map(([v, l]) => [v, l]), from)}</select></label>
    ${out.length ? "" : '<p class="muted">No job has this part on record. If it came back from a job the app does not know about, use Update, Received material instead.</p>'}
    <label class="field">To<select name="to">${opts([["pick", "Choose…"], ["", "General stock"], ["other", "Other: service # or warranty"], ...openJobs().map((j) => [j.id, `Job ${j.job_no} ${j.name}`])], from ? "" : "pick")}</select></label>
    <div class="stack" id="oth" hidden><label class="field">Service # or title<input name="other" maxlength="40" autocomplete="off"></label><label class="field">Notes <small>optional</small><input name="onotes" maxlength="500"></label></div>
    <label class="field" id="wh">Where does it go<select name="where">${opts([["sent", "To the job"], ["held", "To the stock room"]], "sent")}</select></label>
    <label class="field">Quantity<input name="qty" type="number" min="1" max="${max(from)}" step="1" required inputmode="numeric" value="${from ? max(from) : ""}"></label>
    <label class="field">Note <small>optional</small><input name="note" maxlength="300"></label>`, "Move", async (f) => {
    let to = f.to.value;
    if (to === "pick") throw Object.assign(new Error("Choose where it goes."), { refused: true });
    if (to === "other") {
      const now = f.other.value.trim();
      if (other?.no !== now) other = { no: now, id: await call("admin_other_job", { p_no: now, p_notes: f.onotes.value }) };
      to = other.id;
    }
    const on = f.from.value.startsWith("on:"), src = f.from.value.replace("on:", "") || null, sent = Boolean(to) && f.where.value === "sent";
    const fn = on || sent ? "admin_transfer" : "admin_move";
    const args = { p_item: i.id, p_from: src, p_to: to || null, p_qty: Number(f.qty.value), p_note: f.note.value, p_batch: batch, ...(fn === "admin_transfer" ? { p_from_on: on, p_to_on: sent } : {}) }, now = fn + JSON.stringify(args);
    if (tried && tried !== now && (fn === "admin_transfer" || !tried.startsWith("admin_move"))) throw new Error("Your first try was maybe already saved. Cancel, then check the counts before changing it.");
    try { await call(fn, args); } catch (e) { if (!e.refused) tried = now; throw e; }
    toast(to ? (sent ? "Moved to the job." : "Moved to the stock room for that job.") : "Moved to general stock.");
  }, null, after);
  const f = $("dialog form");
  const show = () => { $("#wh").hidden = !f.to.value || f.to.value === "pick"; $("#oth").hidden = f.to.value !== "other"; f.other.required = f.to.value === "other"; };
  f.to.onchange = show;
  f.from.onchange = () => { f.qty.max = max(f.from.value); if (f.from.value) { f.to.value = ""; f.qty.value = f.qty.max; } else if (!f.to.value) f.to.value = "pick"; show(); };
  show();
}

// --- Jobs -------------------------------------------------------------------
function jobsTab() {
  main(`<div class="head"><h1>Jobs</h1><div class="row"><button class="btn line small" data-do="job-import">Import CSV</button><button class="btn line small" data-do="job-other">Add service or warranty</button><button class="btn small" data-do="job-new">Add job</button></div></div>
    <div class="filters"><input type="search" placeholder="Search job number or name" aria-label="Search jobs" value="${h(jobs.q)}">
    <select aria-label="Show" data-f="show">${opts([["open", "Open jobs"], ["other", "Service and warranty"], ["closed", "Closed jobs"], ["all", "All jobs"]], jobs.show)}</select>${sortPick(jobs, { job_no: "Job #", name: "Name", parts: "Material", last_at: "Last activity" })}</div><div id="t"></div>`);
  wire(jobs, drawJobs); drawJobs();
}
const heldFor = (job) => state.items.filter((i) => i.held.some((x) => x.job_id === job)).sort((a, b) => natural(a.stock_no, b.stock_no));
function drawJobs() {
  const rows = sortBy(state.jobs.filter((j) => (jobs.show === "all" || (jobs.show === "other" ? j.open && j.kind === "other" : j.open === (jobs.show === "open"))) && matches(`${j.job_no} ${j.name} ${j.notes}`, jobs.q)), jobs);
  $("#t").innerHTML = rows.length ? `<table><thead><tr>${th(jobs, "job_no", "Job #")}${th(jobs, "name", "Name")}${th(jobs, "parts", "Material", 1)}${th(jobs, "last_at", "Last activity")}<th></th></tr></thead><tbody>
    ${rows.map((j) => `<tr data-id="${j.id}"><td><b>${h(j.job_no)}</b>${sample(j)}${j.open ? "" : ' <span class="tag quiet">Closed</span>'}</td><td>${h(j.name)}${j.kind === "other" ? ' <span class="tag quiet">Service or warranty</span>' : ""}${j.notes ? `<br><span class="muted">${h(j.notes)}</span>` : ""}</td><td class="num" data-l="Material">${j.parts ? `${fmt(j.parts)} ${j.parts === 1 ? "part" : "parts"}` : '<span class="muted">None</span>'}</td><td>${h(when(j.last_at)) || '<span class="muted">Nothing used yet</span>'}</td>
      <td class="acts"><button class="btn line small" data-do="job-parts">Material</button><button class="btn line small" data-do="job-add">Add</button><button class="btn line small" data-do="job-edit">Edit</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="empty">${state.jobs.length ? "No jobs match these filters." : "No jobs yet. Technicians need at least one open job to check parts out."}</p>`;
}
function jobDialog(j, kind = j?.kind ?? "project") {
  dialog(`<h2>${j ? "Edit job" : "Add job"}</h2><label class="field">Type<select name="kind">${opts([["project", "Project job"], ["other", "Other: service or warranty"]], kind)}</select></label>
    <label class="field"><span id="l1"></span><input name="job_no" maxlength="40" required value="${h(j?.job_no)}"></label>
    <label class="field"><span id="l2"></span><input name="name" maxlength="160" value="${h(j?.name)}"></label>
    <label class="field">Notes <small>optional</small><textarea name="notes" maxlength="500" rows="2">${h(j?.notes)}</textarea></label>
    ${j ? `<label class="field">Status<select name="open">${opts([["yes", "Open"], ["no", "Closed (hidden from technicians)"]], j.open ? "yes" : "no")}</select></label>` : ""}`, j ? "Save job" : "Add job", async (f) => {
    await call("admin_save_job", { p_id: j?.id ?? null, p_job_no: f.job_no.value, p_name: f.name.value, p_open: f.open ? f.open.value === "yes" : true, p_kind: f.kind.value, p_notes: f.notes.value });
    toast(j ? "Job saved." : "Job added.");
  }, j && { label: "Remove job", run: async () => {
    if (!confirm(`Remove job ${j.job_no}? If parts were logged to it, it is closed instead so the record stays.${heldFor(j.id).length ? " It still has material on the shelf, which stays under this job until you move it to stock." : ""}`)) return false;
    toast(await call("admin_remove_job", { p_id: j.id }) === "closed" ? "Job closed. Its history is kept." : "Job deleted.");
  } });
  const f = $("dialog form"), show = () => { const o = f.kind.value === "other"; $("#l1").textContent = o ? "Service # or title" : "Job #"; $("#l2").innerHTML = o ? "Customer or site <small>optional</small>" : "Job name"; f.name.required = !o; };
  f.kind.onchange = show; show();
}
async function jobParts(j) {
  const rows = await call("admin_job_items", { p_job: j.id }), mine = heldFor(j.id);
  info(`<h2>Job ${h(j.job_no)}</h2><p>${h(j.name)}${j.notes ? `<br><span class="muted">${h(j.notes)}</span>` : ""}</p><button class="btn" id="add" style="justify-self:start">Add material</button>
    <h3>On the job</h3>${rows.length ? `<ul class="lines">${rows.map((r) => `<li><span>${h(r.name)}<br><span class="muted">${r.stock_no === r.name ? "" : h(r.stock_no) + ", "}${h(r.who)}${r.note ? "<br>" + h(r.note) : ""}</span></span><span class="num">${fmt(r.qty)} ${h(r.unit)}<br><button class="link" data-out="${r.item_id}">Move</button>${r.own > 0 ? ` &nbsp; <button class="link" data-off="${r.item_id}">Remove</button>` : ""}</span></li>`).join("")}</ul><p class="muted">Material sent to the job plus parts technicians took, minus returns.</p>` : '<p class="muted">Nothing on this job yet.</p>'}
    <h3>In the stock room for this job</h3>${mine.length ? `<ul class="lines">${mine.map((i) => `<li><span>${h(i.name)}<br><span class="muted">${h(i.stock_no)}${i.location ? ", bin " + h(i.location) : ""}</span></span><span class="num">${fmt(has(i, j.id))} ${h(i.unit)}<br><button class="link" data-mv="${i.id}">Move</button></span></li>`).join("")}</ul>
    <button class="btn line small" id="release" style="justify-self:start">Move all to stock</button>` : '<p class="muted">Nothing is being held for this job.</p>'}`,
    `${rows.length + mine.length ? '<button class="btn line" id="exp">Export CSV</button>' : ""}<button class="btn line" id="full">See every entry</button>`);
  const d = $("dialog");
  $("#add").onclick = () => { d.close(); addMaterial(j); };
  if ($("#exp")) $("#exp").onclick = () => download(`job-${j.job_no}-material.csv`, ["Job #", "Job", "Where", "Stock #", "Part", "Quantity", "Unit", "Who", "Note", "Last activity"],
    [...rows.map((r) => [j.job_no, j.name, "On the job", r.stock_no, r.name, r.qty, r.unit, r.who, r.note, when(r.last_at)]), ...mine.map((i) => [j.job_no, j.name, "In the stock room", i.stock_no, i.name, has(i, j.id), i.unit, "", "", ""])]);
  $("#full").onclick = () => { d.close(); openHistory({ job: j.id }); };
  d.querySelectorAll("[data-off]").forEach((b) => { b.onclick = () => { d.close(); takeOff(j, rows.find((r) => r.item_id === b.dataset.off)); }; });
  const mv = (id, from) => { d.close(); moveDialog(find("items", id), from, () => reopen(j)).catch((e) => toast(e.message)); };
  d.querySelectorAll("[data-out]").forEach((b) => { b.onclick = () => mv(b.dataset.out, "on:" + j.id); });
  d.querySelectorAll("[data-mv]").forEach((b) => { b.onclick = () => mv(b.dataset.mv, j.id); });
  if ($("#release")) $("#release").onclick = async (e) => {
    if (!confirm(`Move everything held for job ${j.job_no} into general stock?`)) return;
    e.target.disabled = true;
    try { await call("admin_release_job", { p_job: j.id }); d.close(); if (await synced()) toast("Job material moved to general stock."); } catch (err) { e.target.disabled = false; toast(err.message); }
  };
}
const reopen = (j) => jobParts(find("jobs", j.id) ?? j).catch((e) => toast(e.message));

// The part a line refers to, found the way the database will: stock number, then a
// name only one part has, then a removed part. Several = that name is shared.
function onList(no, name) {
  const key = (no || name).toLowerCase(), byNo = no && state.items.find((i) => i.stock_no.toLowerCase() === key);
  if (byNo) return { i: byNo };
  const named = key ? state.items.filter((i) => i.name.toLowerCase() === key) : [], live = named.filter((i) => !i.archived), same = live.length ? live : named;
  return same.length > 1 ? { several: same } : { i: same[0] };
}
// Same thing typed another way: spacing, punctuation, letter O for zero, I or L for one.
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/o/g, "0").replace(/[il]/g, "1");
function lookalikes(no, name) {
  const keys = [no, name].map(plain).map((k) => (k.length > 2 ? k : null));
  // Different part numbers often share a description, so with a number given the
  // description only counts against names that are part numbers themselves.
  const hit = state.items.filter((i) => { const a = plain(i.stock_no), b = plain(i.name); return (keys[0] && (keys[0] === a || keys[0] === b)) || (keys[1] && (keys[1] === a || (keys[1] === b && (!no || !/\s/.test(i.name))))); });
  const live = hit.filter((i) => !i.archived);
  return live.length ? live : hit;
}
const label = (i) => `${i.stock_no} ${i.name}${i.archived ? " (removed)" : ""}`;

// An unfinished list survives a refresh in this tab, with its save number, so a
// save that lost its reply still counts once.
const draft = {
  get(k) { try { return JSON.parse(sessionStorage.getItem("es2-draft-" + k)); } catch { return null; } },
  set(k, v) { try { v ? sessionStorage.setItem("es2-draft-" + k, JSON.stringify(v)) : sessionStorage.removeItem("es2-draft-" + k); } catch { /* private mode */ } },
  all() { try { return Object.keys(sessionStorage).filter((k) => k.startsWith("es2-draft-")).map((k) => k.slice(10)); } catch { return []; } },
};

// A list of material, for a job (j) or for the stock room. Nothing has to be on the
// inventory list first: a line with no part number is an Other item.
function materialDialog(j) {
  const key = j ? j.id : "receive", old = draft.get(key), batch = old?.batch ?? crypto.randomUUID(), cats = categories();
  let tried = old?.tried ?? null, edited = false, fresh = [];      // what an unconfirmed try sent; lines that got a new number
  const line = () => `<div class="mat"><label class="field">Part #<input data-k="stock_no" maxlength="40" list="parts" autocomplete="off" placeholder="blank if none"></label><label class="field">Description<input data-k="name" maxlength="160" autocomplete="off"></label>
    <label class="field">Qty<input data-k="qty" type="number" min="1" max="9999999" step="1" inputmode="numeric"></label><label class="field">Unit<input data-k="unit" maxlength="12" placeholder="ea" autocomplete="off"></label>
    ${j ? "" : `<div class="two new" hidden><label class="field">Type<input data-k="category" maxlength="60" list="types" value="Other" autocomplete="off"></label><label class="field">Bin <small>optional</small><input data-k="location" maxlength="40" autocomplete="off"></label></div>`}
    <div class="row hint"><span class="muted"><b class="n"></b> <span class="say" aria-live="polite"></span></span><button type="button" class="link" data-rm>Remove line</button></div></div>`;
  const names = new Set();
  dialog(`<h2>${j ? "Add material" : "Receive stock"}</h2><p>${j ? `Job ${h(j.job_no)}, ${h(j.name)}` : "Enter everything on the packing slip, then save once."}</p>${old ? '<p class="muted">This is the list you had not finished. Cancel discards it.</p>' : ""}<div id="mats">${line()}</div>
    <datalist id="parts">${state.items.filter((i) => !i.archived).map((i) => `<option value="${h(i.stock_no)}">${h(i.name)}</option>${i.name === i.stock_no || names.has(i.name) || !names.add(i.name) ? "" : `<option value="${h(i.name)}">${h(i.stock_no)}</option>`}`).join("")}</datalist>
    <datalist id="types">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist>
    <div class="row"><button type="button" class="btn line small" id="more">Add another line</button><button type="button" class="btn line small" id="other">Add an Other item</button></div>
    <p class="muted">Use Other for anything without a part number. Describe it, and the app gives it a number.</p>
    ${j ? `<label class="field">Where does it go<select name="where">${opts([["sent", "To the job"], ["held", "To the stock room"]], "sent")}</select></label>` : `<label class="field">Who is it for<select name="job">${opts([["", "General stock"], ...openJobs().map((x) => [x.id, `Job ${x.job_no} ${x.name}`])], "")}</select></label>`}
    <label class="field">Note <small>optional, such as a PO number</small><input name="note" maxlength="300"></label>`, j ? "Add to job" : "Receive", async (f) => {
    rows().forEach((m) => { if (blank(m) && rows().length > 1) m.remove(); });
    number();
    if (blank(rows()[0])) throw Object.assign(new Error("Enter a part number or a description, and a quantity."), { refused: true });
    // An untouched list goes again exactly as sent, even if its new parts are on the list by now.
    const again = tried && !edited ? JSON.parse(tried) : null, lines = again ? again.p_lines : read();
    const args = again ?? (j ? { p_job: j.id, p_lines: lines, p_sent: f.where.value === "sent", p_note: f.note.value, p_batch: batch } : { p_lines: lines, p_job: f.job.value || null, p_note: f.note.value, p_batch: batch }), now = JSON.stringify(args);
    if (args.p_job === "?") throw Object.assign(new Error("That job was closed. Choose who this delivery is for."), { refused: true });
    if (tried && tried !== now) throw new Error(`Your first try may have saved. Cancel, then check ${j ? "the job" : "History"} before adding more.`);
    const odd = tried ? [] : lines.map((l, n) => {
      const { i, several } = onList(l.stock_no, l.name), me = l.stock_no || l.name;
      if (i || several) return null;
      const x = lookalikes(l.stock_no, l.name).map(label), twin = lines.slice(0, n).findIndex((o) => { const it = o.stock_no || o.name; return plain(it) && plain(it) === plain(me) && it.toLowerCase() !== me.toLowerCase(); });
      return x.length ? `Line ${n + 1}: ${me} looks like ${x.join(" or ")}` : twin >= 0 ? `Line ${n + 1}: ${me} looks like line ${twin + 1}` : null;
    }).filter(Boolean);
    if (odd.length && !confirm(`${odd.join("\n")}\n\nAdd as new items anyway?`)) return false;
    fresh = lines.filter((l) => !l.stock_no && (again || !onList("", l.name).i)).map((l) => l.name.toLowerCase());
    tried = now; keep();                 // remembered before sending, in case the page is closed mid-save
    try { await call(j ? "admin_job_add" : "admin_receive", args); } catch (e) {
      if (e.refused) { tried = null; keep(); }
      const bad = rows()[Number(/^Line (\d+)/.exec(e.message)?.[1]) - 1];
      if (bad) setTimeout(() => { $(".say", bad).innerHTML = `<span class="tag out bad">${h(e.message.replace(/^Line \d+: /, ""))}</span>`; bad.scrollIntoView({ block: "center" }); input(bad, /quantity/.test(e.message) ? "qty" : "stock_no").focus({ preventScroll: true }); });
      throw e;
    }
    done = true; draft.set(key, null);
    const count = `${fmt(lines.length)} ${lines.length === 1 ? "line" : "lines"}`;
    toast(j ? `${count} added to job ${j.job_no}.` : `${count} received${f.job.value ? " for job " + find("jobs", f.job.value).job_no : ""}.`);
  }, null, () => {
    if (j) return reopen(j);
    const got = state.items.filter((i) => !i.archived && /^(OTHER|JOB)-/.test(i.stock_no) && fresh.includes(i.name.toLowerCase()));
    if (got.length) info(`<h2>Received</h2><p>These had no part number, so the app numbered them. Write it on the label.</p><ul class="lines">${got.map((i) => `<li><span>${h(i.name)}</span><b class="num">${h(i.stock_no)}</b></li>`).join("")}</ul>`, "");
  });
  const d = $("dialog"), form = $("form", d), mats = $("#mats"), rows = () => [...mats.children], input = (m, k) => $(`[data-k=${k}]`, m), val = (m, k) => input(m, k).value.trim();
  let done = false;
  const blank = (m) => !val(m, "stock_no") && !val(m, "name") && !val(m, "qty");
  const number = () => rows().forEach((m, n) => { $(".n", m).textContent = `Line ${n + 1}.`; });
  const read = () => rows().map((m) => { const o = Object.fromEntries(["stock_no", "name", "qty", "unit"].map((k) => [k, val(m, k)])); if (!j && !$(".new", m).hidden) Object.assign(o, { category: val(m, "category"), location: val(m, "location") }); return o; });
  const keep = () => { if (!done) draft.set(key, rows().every(blank) && !tried ? null : { batch, tried, lines: read(), typed: rows().map((m) => ["name", "unit"].map((k) => { const el = input(m, k); return el.disabled ? el.typed ?? "" : el.value; })), to: form[j ? "where" : "job"].value, note: form.note.value }); };
  d.classList.add("big");
  // Half a packing slip is a lot to lose to a stray tap.
  const leave = () => { if (!rows().every(blank) && !confirm("Close without saving these lines?")) return false; done = true; draft.set(key, null); return true; };
  d.addEventListener("cancel", (e) => { if (!leave()) e.preventDefault(); });
  $("[data-x]", d).onclick = () => { if (leave()) d.close(); };
  const more = (k) => { let m = rows().at(-1); if (!blank(m)) { mats.insertAdjacentHTML("beforeend", line()); m = rows().at(-1); number(); } input(m, k).focus(); };
  $("#more").onclick = () => more("stock_no");
  $("#other").onclick = () => more("name");
  mats.onclick = (e) => {
    const m = e.target.closest(".mat"), use = e.target.closest("[data-use]");
    if (use || e.target.closest("[data-rm]")) edited = true;
    if (use) { input(m, "stock_no").value = use.dataset.use; check(m); keep(); input(m, "qty").focus(); }
    if (!e.target.closest("[data-rm]")) return;
    m.remove(); if (!rows().length) mats.innerHTML = line(); number(); keep();
  };
  // Enter (or a barcode scanner) steps through the line, then starts the next one. It never saves.
  mats.onkeydown = (e) => {
    if (e.key !== "Enter" || e.target.closest("button")) return;
    e.preventDefault();
    const m = e.target.closest(".mat"), k = e.target.dataset.k, next = m.nextElementSibling;
    if (k === "stock_no" && !input(m, "name").disabled) input(m, "name").focus();
    else if (k === "stock_no" || k === "name") input(m, "qty").focus();
    else if (next) $("input", next).focus(); else more("stock_no");
  };
  // Say whether a line is a part we have or a new one, and fill in what we know.
  // What was typed comes back if the match goes away (AAR on the way to AAR-200).
  const lock = (el, v) => { if (!el.disabled) el.typed = el.value; el.value = v; el.disabled = true; };
  const free = (el) => { if (el.disabled) { el.value = el.typed ?? ""; el.disabled = false; } };
  const check = (m) => {
    const name = input(m, "name"), unit = input(m, "unit"), extra = $(".new", m), no = val(m, "stock_no");
    free(name);
    const { i, several } = onList(no, name.value.trim());
    if (i) { if (no) lock(name, i.name); lock(unit, i.unit); } else free(unit);
    const isNew = !i && !several && Boolean(no || val(m, "name")), x = isNew ? lookalikes(no, val(m, "name")) : [];
    if (extra) extra.hidden = !isNew;
    $(".say", m).innerHTML = i ? `On the list: <b>${h(i.stock_no)}</b>, ${fmt(i.qty)} ${h(i.unit)} in stock${i.location ? ", bin " + h(i.location) : ""}${i.archived ? ". It was removed; this brings it back" : ""}.`
      : several ? `More than one part has that name: ${several.map((s) => h(s.stock_no)).join(", ")}. Use the stock number.`
      : x.length ? `<span class="ask">Did you mean</span> ${x.slice(0, 4).map((s) => `<button type="button" class="link" data-use="${h(s.stock_no)}">${h(label(s))}</button>, ${fmt(s.qty)} in stock`).join(" or ")}?`
      : isNew ? `<b>New item.</b> ${no ? "Check the number if you expected it to be on the list." : "It gets its own number."}` : "";
  };
  form.oninput = (e) => { edited = true; if (["stock_no", "name"].includes(e.target.dataset.k)) check(e.target.closest(".mat")); keep(); };
  if (old) {
    mats.innerHTML = old.lines.map(line).join("") || line();
    old.lines.forEach((l, n) => { for (const [k, v] of Object.entries(l)) input(rows()[n], k).value = v; [input(rows()[n], "name").value, input(rows()[n], "unit").value] = old.typed[n]; check(rows()[n]); });
    const to = form[j ? "where" : "job"]; to.value = old.to;
    if (to.selectedIndex < 0) { to.insertAdjacentHTML("afterbegin", '<option value="?">That job was closed. Choose again</option>'); to.value = "?"; }
    form.note.value = old.note;
  }
  number();
  $("input", mats).focus();
}
const addMaterial = (j) => materialDialog(j);

// For material that should not be on the job at all.
function takeOff(j, r) {
  const batch = crypto.randomUUID();
  let tried = null;
  dialog(`<h2>Remove from the job</h2><p>${h(r.name)}<br>Job ${h(j.job_no)} has <b class="num">${fmt(r.qty)} ${h(r.unit)}</b></p>
    <p>Use this when it was entered wrong or went back to the supplier. If you still have it, press Move instead.</p>
    <label class="field">Quantity<input name="qty" type="number" min="1" max="${r.own}" step="1" required inputmode="numeric" value="${r.own}"></label>
    ${r.own < r.qty ? `<p class="muted">${fmt(r.own)} can be removed here. The rest came from general stock, so use Move to put it back.</p>` : ""}
    <label class="field">Note <small>optional</small><input name="note" maxlength="300"></label>`, "Remove", async (f) => {
    const args = { p_job: j.id, p_item: r.item_id, p_qty: Number(f.qty.value), p_to: "gone", p_note: f.note.value, p_batch: batch }, now = JSON.stringify(args);
    if (tried && tried !== now) throw new Error("Your first try may have saved. Cancel, then open the job to check.");
    try { await call("admin_job_take_off", args); } catch (e) { if (!e.refused) tried = now; throw e; }
    toast("Removed from the job.");
  }, null, () => reopen(j));
}

// --- Technicians ------------------------------------------------------------
function techs() {
  main(`<div class="head"><h1>Technicians</h1><button class="btn small" data-do="tech-new">Add technician</button></div>
    ${state.techs.length ? `<table><thead><tr><th>Name</th><th>Status</th><th>Last activity</th><th></th></tr></thead><tbody>${state.techs.map((t) => `<tr data-id="${t.id}"><td><b>${h(t.name)}</b>${sample(t)}</td>
      <td>${!t.active ? "Turned off" : !t.has_pin ? "No PIN, cannot sign in" : t.locked ? '<span class="tag out">Locked: too many wrong PINs</span>' : "Can sign in"}</td><td>${h(when(t.last_at)) || '<span class="muted">Nothing logged</span>'}</td>
      <td class="acts"><button class="btn line small" data-do="tech-edit">Edit or reset PIN</button><button class="btn line small" data-do="tech-history">History</button></td></tr>`).join("")}</tbody></table>`
    : '<p class="empty">No technicians yet. Add each person who takes parts and give them a PIN.</p>'}`);
}
function techDialog(t) {
  dialog(`<h2>${t ? "Edit technician" : "Add technician"}</h2><label class="field">Name<input name="name" maxlength="80" required value="${h(t?.name)}"></label>
    <label class="field">${t ? "New PIN" : "PIN"} <small>${t ? "leave blank to keep the current one" : "4 to 6 digits; 6 is harder to guess"}</small><input name="pin" inputmode="numeric" pattern="[0-9]{4,6}" title="4 to 6 digits" maxlength="6" autocomplete="off" ${t ? "" : "required"}></label>
    ${t ? `<label class="field">Access<select name="active">${opts([["yes", "Can sign in"], ["no", "Turned off"]], t.active ? "yes" : "no")}</select></label>` : ""}`,
  t ? "Save technician" : "Add technician", async (f) => {
    await call("admin_save_tech", { p_id: t?.id ?? null, p_name: f.name.value, p_pin: f.pin.value, p_active: f.active ? f.active.value === "yes" : true });
    toast(t ? "Technician saved." : "Technician added.");
  }, t && { label: "Remove technician", run: async () => {
    if (!confirm(`Remove ${t.name}? If they have logged parts, their access is turned off and the record stays.`)) return false;
    toast(await call("admin_remove_tech", { p_id: t.id }) === "off" ? "Access turned off. Their history is kept." : "Technician deleted.");
  } });
}

// --- History ----------------------------------------------------------------
function openHistory(f) { hist = { ...freshHist(), ...f }; tab = "history"; render(); scrollTo(0, 0); }
function historyTab() {
  const js = [...state.jobs].sort((a, b) => natural(b.job_no, a.job_no)), is = [...state.items].sort((a, b) => natural(a.stock_no, b.stock_no));
  main(`<div class="head"><h1>History</h1><button class="btn line small" data-do="hist-export">Export CSV</button></div>
    <div class="filters labelled"><label>Action<select data-f="kind">${opts([["", "All actions"], ...Object.entries(KIND)], hist.kind)}</select></label>
    <label>Technician<select data-f="tech">${opts([["", "Everyone"], ...state.techs.map((t) => [t.id, t.name])], hist.tech)}</select></label>
    <label>Job<select data-f="job">${opts([["", "All jobs"], ...js.map((j) => [j.id, `${j.job_no} ${j.name}`])], hist.job)}</select></label>
    <label>Part<select data-f="item">${opts([["", "All parts"], ...is.map((i) => [i.id, `${i.stock_no} ${i.name}`])], hist.item)}</select></label>
    <label>From<input type="date" data-f="from" value="${hist.from}"></label><label>To<input type="date" data-f="to" value="${hist.to}"></label>
    ${sortPick(hist, { time: "Time", stock: "Stock #", job: "Job #", who: "Who" })}<button class="link" data-do="hist-clear">Clear filters</button></div><div id="t"><p class="empty">Loading…</p></div>`);
  wire(hist, () => loadHist(0)); loadHist(0);
}
// Where the parts went, and whose material they were.
const where = (m) => {
  const own = m.held_no ? `job ${h(m.held_no)}` : "stock";
  if (m.job_no) return `<b>${h(m.job_no)}</b><br>${h(m.job)}${m.held_no ? `<br><span class="muted">${m.kind === "take" ? "From" : "Back to"} ${own} material</span>` : ""}`;
  return m.kind === "move" ? `${m.delta < 0 ? "Out of" : "Into"} ${own}` : m.held_no ? `<b>${h(m.held_no)}</b><br>${h(m.held)}` : "Stock";
};
const histArgs = (limit, offset) => {
  const day = (d, add) => { if (!d) return null; const [y, m, n] = d.split("-").map(Number); return new Date(y, m - 1, n + add).toISOString(); };
  return { p_kind: hist.kind || null, p_tech: hist.tech || null, p_job: hist.job || null, p_item: hist.item || null, p_from: day(hist.from, 0), p_to: day(hist.to, 1), p_sort: hist.sort, p_desc: hist.desc, p_limit: limit, p_offset: offset };
};
async function loadHist(offset) {
  const run = ++histRun;                // ignore a slow answer to an old filter
  let r;
  try { r = await call("admin_history", histArgs(100, offset)); } catch (e) { if (run === histRun && $("#t")) $("#t").innerHTML = `<p class="alert" role="alert">${h(e.message)}</p>`; return; }
  if (run !== histRun || tab !== "history" || !$("#t")) return;
  histRows = offset ? histRows.concat(r.rows) : r.rows;
  $("#t").innerHTML = histRows.length ? `<table><thead><tr>${th(hist, "time", "When")}${th(hist, "who", "Who")}<th>Action</th>${th(hist, "stock", "Stock #")}<th>Part</th><th class="num">Qty</th>${th(hist, "job", "Job")}<th></th></tr></thead><tbody>
    ${histRows.map((m) => `<tr data-id="${m.id}"><td>${h(when(m.created_at)).replace(/, (?=\d+:)/, '<br><span class="muted nw">')}</span></td><td><b>${h(m.who)}</b></td><td>${KIND[m.kind]}${m.note ? `<br><span class="muted">${h(m.note)}</span>` : ""}</td><td class="nw">${h(m.stock_no)}</td><td>${h(m.item)}</td>
      <td class="num big"><b>${signed(m.delta)}</b> ${h(m.unit)}</td><td>${where(m)}</td>
      <td class="acts">${m.reversed ? '<span class="tag quiet">Undone</span>' : ["take", "return", "receive"].includes(m.kind) && !m.reverses_id ? '<button class="btn line small" data-do="hist-undo">Undo</button>' : ""}</td></tr>`).join("")}</tbody></table>
    <div class="row" style="margin-top:1rem"><span class="muted">Showing ${fmt(histRows.length)} of ${fmt(r.total)}</span>${histRows.length < r.total ? '<button class="btn line small" data-do="hist-more">Show more</button>' : ""}</div>` : '<p class="empty">No entries match these filters.</p>';
}

// --- Setup ------------------------------------------------------------------
const chipLink = () => new URL("./", location.origin + location.pathname).href + "#k=" + state.room_key;
function setup() {
  main(`<div class="head"><h1>Setup</h1></div><div class="setup">
    <section><h2>NFC chip</h2><p>Write this web address to the chip in the stock room. A phone that taps it opens the sign-in screen.</p><code>${h(chipLink())}</code>
      <div class="row"><button class="btn" data-do="chip-copy">Copy address</button>${"NDEFReader" in window ? '<button class="btn line" data-do="chip-write">Write to chip</button>' : ""}</div>
      <p class="muted">Anyone with this address can see technician names, but still needs a PIN. If it gets out, make a new one and rewrite the chip.</p><button class="link" data-do="chip-new">Make a new address</button></section>
    ${state.has_sample ? '<section><h2>Sample data</h2><p>Clears the made-up parts, jobs and technician, plus anything logged against the sample parts. Items you edited are yours and stay.</p><button class="btn line" data-do="sample-clear">Clear sample data</button></section>' : ""}
    <section><h2>Your account</h2><div class="row"><button class="btn line" data-do="password">Change password</button><button class="btn line" data-do="signout">Sign out</button></div></section></div>`);
}

// --- Dialogs ----------------------------------------------------------------
function open(html, big) {
  $("dialog")?.remove();
  const d = document.createElement("dialog"); if (big) d.className = "big";
  d.innerHTML = html; document.body.append(d);
  d.addEventListener("close", () => { const t = $("#toast", d); if (t) document.body.append(t); d.remove(); });
  d.showModal(); return d;
}
function dialog(body, label, save, extra, after) {
  const d = open(`<form class="stack">${body}<p class="alert" role="alert" hidden></p><div class="row"><button class="btn">${label}</button><button type="button" class="btn line" data-x>Cancel</button>${extra ? `<button type="button" class="link" data-extra style="margin-left:auto">${extra.label}</button>` : ""}</div></form>`);
  // A save that lost its reply may have worked, so closing must show fresh counts.
  let unsure = false;
  d.addEventListener("close", () => { if (unsure) refresh().catch(() => toast("Counts may be out of date. Refresh the page when you have a connection.")); });
  const run = async (fn) => {
    const btns = d.querySelectorAll("button"), a = $(".alert", d);
    btns.forEach((b) => { b.disabled = true; }); a.hidden = true;
    try { if (await fn() !== false) { unsure = false; d.close(); if (await synced()) after?.(); return; } } catch (e) {
      unsure = true;
      if (!d.isConnected) toast(e.message); else { a.textContent = e.message; a.hidden = false; }
    }
    btns.forEach((b) => { b.disabled = false; });
  };
  $("form", d).onsubmit = (e) => { e.preventDefault(); run(() => save(e.target.elements)); };
  $("[data-x]", d).onclick = () => d.close();
  if (extra) $("[data-extra]", d).onclick = () => run(extra.run);
}
function info(body, buttons) {
  const d = open(`<div class="stack">${body}<div class="row">${buttons}<button class="btn line" data-x>Close</button></div></div>`, true);
  $("[data-x]", d).onclick = () => d.close();
}

// --- CSV --------------------------------------------------------------------
function download(name, head, rows) {
  // A leading = + - @ in text could run as a formula in Excel.
  const cell = (v) => { let s = String(v ?? ""); if (typeof v !== "number" && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const url = URL.createObjectURL(new Blob(["\ufeff" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name.replace(/[^\w.-]+/g, "-") });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function parseCsv(text) {
  const rows = [[]]; let cur = "", quoted = false; text = text.replace(/^\ufeff/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cur += c; else if (text[i + 1] === '"') { cur += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ",") { rows.at(-1).push(cur); cur = ""; }
    else if (c === "\n") { rows.at(-1).push(cur); cur = ""; rows.push([]); }
    else if (c !== "\r") cur += c;
  }
  rows.at(-1).push(cur);
  return rows.filter((r) => r.some((c) => c.trim()));
}
const ITEM_COLS = { stock_no: ["stock #", "stock", "stock no", "stock number", "part number", "part #", "sku"], name: ["part", "name", "part name", "description"], category: ["category", "type"], location: ["bin", "location", "shelf"], unit: ["unit", "uom"], qty: ["in stock", "on hand", "qty", "quantity"], min_qty: ["low at", "min", "minimum", "min qty"] };
const JOB_COLS = { job_no: ["job #", "job", "job no", "job number"], name: ["name", "job name", "project"] };
function importDialog(what) {
  const cols = what === "item" ? ITEM_COLS : JOB_COLS;
  dialog(`<h2>Import ${what === "item" ? "parts" : "jobs"}</h2><p>${what === "item" ? "The first row needs these column names: <b>Stock #, Part</b>. Optional: Category, Bin, In stock, Unit, Low at." : "The first row needs these column names: <b>Job #, Name</b>."}</p>
    <p>${what === "item" ? "A stock number already in the list is updated, and its general stock is set to the file's number. Material held for jobs is not changed." : "A job number already in the list gets the new name."}</p>
    <label class="field">CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>`, "Import", async (f) => {
    const [head, ...rows] = parseCsv(await f.file.files[0].text());
    const names = (head || []).map((c) => c.trim().toLowerCase());
    const at = Object.fromEntries(Object.entries(cols).map(([k, alts]) => [k, names.findIndex((n) => alts.includes(n))]));
    const need = Object.keys(cols).filter((k) => ["stock_no", "job_no", "name"].includes(k) && at[k] < 0);
    if (need.length) throw new Error(`Missing column: ${need.map((k) => ({ stock_no: "Stock #", job_no: "Job #", name: what === "item" ? "Part" : "Name" }[k])).join(", ")}.`);
    const out = rows.map((r) => {
      const o = {};
      for (const [k, i] of Object.entries(at)) if (i >= 0) {
        let v = (r[i] ?? "").trim();
        if (/^'[=+\-@]/.test(v)) v = v.slice(1);
        if (k === "qty" || k === "min_qty") { v = v.replace(/,/g, "").replace(/\.0+$/, ""); if (v === "") continue; }
        o[k] = v;
      }
      return o;
    });
    const res = await call(what === "item" ? "admin_import_items" : "admin_import_jobs", { p_rows: out });
    toast(`${fmt(res.added)} added, ${fmt(res.updated)} updated.`);
  });
}

// --- Events -----------------------------------------------------------------
function wire(s, draw) {
  const q = $(".filters input[type=search]"); if (q) q.oninput = () => { s.q = q.value.trim(); draw(); };
  app.querySelectorAll("[data-f]").forEach((el) => { el.onchange = () => { s[el.dataset.f] = el.value; draw(); }; });
  $("[data-sortpick]").onchange = (e) => { const [k, d] = e.target.value.split("|"); s.sort = k; s.desc = Boolean(d); draw(); };
  $("#t").onclick = (e) => { const b = e.target.closest("[data-sort]"); if (!b) return; if (s.sort === b.dataset.sort) s.desc = !s.desc; else { s.sort = b.dataset.sort; s.desc = false; } draw(); };
}

const actions = {
  "item-new": () => itemDialog(), "item-receive": () => materialDialog(), "item-edit": (id) => itemDialog(find("items", id)), "item-adjust": (id) => adjustDialog(find("items", id)), "item-move": (id) => moveDialog(find("items", id)),
  "item-history": (id) => openHistory({ item: id }), "item-import": () => importDialog("item"),
  "item-restore": async (id) => { await call("admin_restore_item", { p_item: id }); toast("Part restored."); await synced(); },
  "item-export": () => download("es2-stock.csv", ["Stock #", "Part", "Category", "Bin", "In stock", "Unit", "Low at", "Held for jobs"], invRows().map((i) => [i.stock_no, i.name, i.category, i.location, i.qty, i.unit, i.min_qty, heldQty(i)])),
  "job-new": () => jobDialog(), "job-other": () => jobDialog(undefined, "other"), "job-edit": (id) => jobDialog(find("jobs", id)), "job-parts": (id) => jobParts(find("jobs", id)), "job-add": (id) => addMaterial(find("jobs", id)), "job-import": () => importDialog("job"),
  "tech-new": () => techDialog(), "tech-edit": (id) => techDialog(find("techs", id)), "tech-history": (id) => openHistory({ tech: id }),
  "hist-more": () => loadHist(histRows.length), "hist-clear": () => openHistory({}),
  "hist-undo": async (id) => { const m = histRows.find((x) => String(x.id) === id); if (!confirm(`Undo this entry? ${m.who}, ${fmt(Math.abs(m.delta))} ${m.unit} of ${m.item}. The stock count changes back, and both entries stay in the history.`)) return; await call("admin_reverse", { p_movement: m.id }); toast("Entry undone."); await synced(); },
  "hist-export": async () => {
    const r = await call("admin_history", histArgs(10000, 0));
    download("es2-stock-history.csv", ["When", "Who", "Action", "Stock #", "Part", "Change", "Unit", "On hand after", "Used on job #", "Job", "Material of", "Note"], r.rows.map((m) => [when(m.created_at), m.who, KIND[m.kind], m.stock_no, m.item, m.delta, m.unit, m.qty_after, m.job_no, m.job, m.held_no ? "Job " + m.held_no : "Stock", m.note]));
    if (r.total > 10000) toast("Exported the first 10,000 entries. Narrow the dates to get the rest.");
  },
  "chip-copy": async () => { try { await navigator.clipboard.writeText(chipLink()); toast("Address copied."); } catch { toast("Could not copy. Press and hold the address instead."); } },
  "chip-write": async () => { toast("Hold the chip against the back of this phone."); try { await new NDEFReader().write({ records: [{ recordType: "url", data: chipLink() }] }); toast("Chip written. Tap it to test."); } catch (e) { toast("Chip not written. " + e.message); } },
  "chip-new": async () => { if (!confirm("Make a new address? The current chip stops working for sign-in until you rewrite it. Phones already signed in stay signed in.")) return; await call("admin_new_room_key"); await refresh(); toast("New address ready. Rewrite the chip now."); },
  "sample-clear": async () => { if (!confirm("Clear all sample data? Every sample part is deleted, along with anything technicians logged against it. This cannot be undone.")) return; await call("admin_clear_sample"); hist = freshHist(); await refresh(); toast("Sample data cleared."); },
  password: () => dialog('<h2>Change password</h2><label class="field">New password <small>12 characters or more</small><input type="password" name="password" minlength="12" autocomplete="new-password" required></label>', "Save password", async (f) => { const { error } = await db.auth.updateUser({ password: f.password.value }); if (error) throw new Error(error.message); toast("Password saved."); }),
  signout: async () => { draft.all().forEach((k) => draft.set(k, null)); await db.auth.signOut({ scope: "local" }); showLogin(); },
};
const find = (list, id) => state[list].find((x) => x.id === id);

app.addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b || !state) return;
  if (b.dataset.tab) { if (b.dataset.tab === "history") hist = freshHist(); tab = b.dataset.tab; try { await refresh(); } catch (err) { toast(err.message); } scrollTo(0, 0); return; }
  const fn = actions[b.dataset.do]; if (!fn) return;
  b.disabled = true;
  try { await fn(b.closest("[data-id]")?.dataset.id); } catch (err) {
    if (err.code === "42501") showLogin("Please sign in again."); else toast(err.message);
  } finally { b.disabled = false; }
});

if (!configured) app.innerHTML = setupNeeded;
else {
  const recovering = /type=recovery/.test(location.hash);
  db.auth.onAuthStateChange((ev) => { if (ev === "PASSWORD_RECOVERY") setTimeout(showNewPassword); });
  if (!recovering) start(); else db.auth.getSession().then(({ data }) => { if (!data.session) showLogin("That reset link has expired. Ask for a new one."); });
}
