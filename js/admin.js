import { configured, makeClient, rpc, h, $, fmt, when, natural, matches, stockTag, toast, setupNeeded } from "./common.js?v=4";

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
}

async function refresh() { state = await call("admin_state"); render(); }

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
function inventory() {
  const cats = [...new Set(state.items.map((i) => i.category).filter(Boolean))].sort();
  if (!cats.includes(inv.cat)) inv.cat = "";
  main(`<div class="head"><h1>Inventory</h1><div class="row"><button class="btn line small" data-do="item-import">Import CSV</button><button class="btn line small" data-do="item-export">Export CSV</button><button class="btn small" data-do="item-new">Add part</button></div></div>
    <div class="filters"><input type="search" placeholder="Search part, stock #, bin or job #" aria-label="Search inventory" value="${h(inv.q)}">
    <select aria-label="Category" data-f="cat">${opts([["", "All categories"], ...cats.map((c) => [c, c])], inv.cat)}</select>
    <select aria-label="Show" data-f="show">${opts([["all", "All parts"], ["low", "Low or out"], ["held", "Held for jobs"], ["job", "Ordered for jobs"], ["archived", "Removed parts"]], inv.show)}</select>
    ${sortPick(inv, { stock_no: "Stock #", name: "Part", category: "Category", location: "Bin", qty: "In stock" })}</div><div id="t"></div>`);
  wire(inv, drawInv); drawInv();
}
function invRows() {
  return sortBy(state.items.filter((i) => i.archived === (inv.show === "archived") && (["archived", "held"].includes(inv.show) || i.job_only === (inv.show === "job")) && (inv.show !== "low" || stockTag(i)) && (inv.show !== "held" || i.held.length)
    && (!inv.cat || i.category === inv.cat) && matches(`${i.stock_no} ${i.name} ${i.location} ${i.category} ${i.held.map((x) => x.job_no).join(" ")}`, inv.q)), inv);
}
function drawInv() {
  const rows = invRows();
  $("#t").innerHTML = rows.length ? `<table><thead><tr>${th(inv, "stock_no", "Stock #")}${th(inv, "name", "Part")}${th(inv, "category", "Category")}${th(inv, "location", "Bin")}${th(inv, "qty", "In stock", 1)}${th(inv, "min_qty", "Low at", 1)}<th></th></tr></thead><tbody>
    ${rows.map((i) => `<tr data-id="${i.id}"><td><b>${h(i.stock_no)}</b>${sample(i)}</td><td>${h(i.name)}</td><td>${h(i.category)}</td><td class="nw" data-l="Bin">${h(i.location) || "none"}</td>
      <td class="num big"><b>${fmt(i.qty)}</b> ${h(i.unit)} ${stockTag(i)}${i.held.length ? `<br><span class="tag quiet">+${fmt(heldQty(i))} for jobs</span>` : ""}</td><td class="num" data-l="Low at">${fmt(i.min_qty)}</td>
      <td class="acts">${i.archived ? '<button class="btn line small" data-do="item-restore">Restore</button>' : '<button class="btn line small" data-do="item-adjust">Update</button><button class="btn line small" data-do="item-move">Move</button><button class="btn line small" data-do="item-edit">Edit</button>'}<button class="btn line small" data-do="item-history">History</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="empty">${state.items.length ? "No parts match these filters." : "No parts yet. Add one, or import a CSV."}</p>`;
}

function itemDialog(i) {
  const cats = [...new Set(state.items.map((x) => x.category).filter(Boolean))].sort();
  dialog(`<h2>${i ? "Edit part" : "Add part"}</h2>
    <div class="two"><label class="field">Stock #<input name="stock_no" maxlength="40" required value="${h(i?.stock_no)}"></label><label class="field">Bin<input name="location" maxlength="40" value="${h(i?.location)}"></label></div>
    <label class="field">Part name<input name="name" maxlength="160" required value="${h(i?.name)}"></label>
    <div class="two"><label class="field">Category<input name="category" maxlength="60" list="cats" value="${h(i?.category)}"><datalist id="cats">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist></label><label class="field">Unit <small>ea, ft, box</small><input name="unit" maxlength="12" value="${h(i?.unit ?? "ea")}"></label></div>
    <div class="two">${i ? "" : '<label class="field">Quantity on the shelf<input name="qty" type="number" min="0" max="9999999" step="1" value="0"></label>'}<label class="field">Mark low at<input name="min" type="number" min="0" max="9999999" step="1" value="${i?.min_qty ?? 0}"></label></div>
    ${i ? "" : `<label class="field">Belongs to<select name="job">${owners(null, "")}</select></label>`}`,
  i ? "Save part" : "Add part", async (f) => {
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
    <label class="field">Belongs to<select name="job">${owners(i, "")}</select></label>
    <label class="field"><span id="ql">Quantity received</span><input name="qty" type="number" min="0" max="9999999" step="1" required inputmode="numeric"></label>
    <p id="after" class="muted num"></p><label class="field">Note <small>optional, such as a PO number</small><input name="note" maxlength="300"></label>`,
  "Save", async (f) => {
    const n = await call("admin_adjust", { p_item: i.id, p_kind: f.kind.value, p_qty: Number(f.qty.value), p_note: f.note.value, p_job: f.job.value || null, p_batch: batch });
    toast(`${fmt(n)} ${i.unit} ${f.job.value ? "held for that job" : "in stock"} now.`);
  });
  const f = $("dialog form");
  f.oninput = () => {
    const k = f.kind.value, q = Number(f.qty.value), now = has(i, f.job.value);
    $("#ql").textContent = { receive: "Quantity received", count: "Quantity on the shelf", remove: "Quantity taken out" }[k];
    $("#after").textContent = f.qty.value === "" ? "" : `New quantity ${f.job.value ? "for this job" : "in stock"}: ${fmt(k === "count" ? q : k === "receive" ? now + q : now - q)} ${i.unit}`;
  };
}

function moveDialog(i, from) {
  const batch = crypto.randomUUID();
  from ??= i.qty ? "" : i.held[0]?.job_id ?? "";
  dialog(`<h2>Move material</h2><p>${h(i.name)}</p>
    <label class="field">From<select name="from">${owners(i, from, true)}</select></label>
    <label class="field">To<select name="to">${owners(i, from ? "" : i.held[0]?.job_id ?? openJobs()[0]?.id ?? "")}</select></label>
    <label class="field">Quantity<input name="qty" type="number" min="1" max="${has(i, from)}" step="1" required inputmode="numeric" value="${from ? has(i, from) : ""}"></label>
    <label class="field">Note <small>optional</small><input name="note" maxlength="300"></label>`, "Move", async (f) => {
    await call("admin_move", { p_item: i.id, p_from: f.from.value || null, p_to: f.to.value || null, p_qty: Number(f.qty.value), p_note: f.note.value, p_batch: batch });
    toast(f.to.value ? "Moved to the job." : "Moved to general stock.");
  });
  const f = $("dialog form");
  f.from.onchange = () => { f.qty.max = has(i, f.from.value); if (f.from.value) { f.to.value = ""; f.qty.value = f.qty.max; } else if (!f.to.value) f.to.selectedIndex = 1; };
}

// --- Jobs -------------------------------------------------------------------
function jobsTab() {
  main(`<div class="head"><h1>Jobs</h1><div class="row"><button class="btn line small" data-do="job-import">Import CSV</button><button class="btn small" data-do="job-new">Add job</button></div></div>
    <div class="filters"><input type="search" placeholder="Search job number or name" aria-label="Search jobs" value="${h(jobs.q)}">
    <select aria-label="Show" data-f="show">${opts([["open", "Open jobs"], ["closed", "Closed jobs"], ["all", "All jobs"]], jobs.show)}</select>${sortPick(jobs, { job_no: "Job #", name: "Name", parts: "Material", last_at: "Last activity" })}</div><div id="t"></div>`);
  wire(jobs, drawJobs); drawJobs();
}
const heldFor = (job) => state.items.filter((i) => i.held.some((x) => x.job_id === job)).sort((a, b) => natural(a.stock_no, b.stock_no));
function drawJobs() {
  const rows = sortBy(state.jobs.filter((j) => (jobs.show === "all" || j.open === (jobs.show === "open")) && matches(`${j.job_no} ${j.name}`, jobs.q)), jobs);
  $("#t").innerHTML = rows.length ? `<table><thead><tr>${th(jobs, "job_no", "Job #")}${th(jobs, "name", "Name")}${th(jobs, "parts", "Material", 1)}${th(jobs, "last_at", "Last activity")}<th></th></tr></thead><tbody>
    ${rows.map((j) => `<tr data-id="${j.id}"><td><b>${h(j.job_no)}</b>${sample(j)}${j.open ? "" : ' <span class="tag quiet">Closed</span>'}</td><td>${h(j.name)}</td><td class="num" data-l="Material">${j.parts ? `${fmt(j.parts)} ${j.parts === 1 ? "part" : "parts"}` : '<span class="muted">None</span>'}</td><td>${h(when(j.last_at)) || '<span class="muted">Nothing used yet</span>'}</td>
      <td class="acts"><button class="btn line small" data-do="job-parts">Material</button><button class="btn line small" data-do="job-add">Add</button><button class="btn line small" data-do="job-edit">Edit</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="empty">${state.jobs.length ? "No jobs match these filters." : "No jobs yet. Technicians need at least one open job to check parts out."}</p>`;
}
function jobDialog(j) {
  dialog(`<h2>${j ? "Edit job" : "Add job"}</h2><label class="field">Job #<input name="job_no" maxlength="40" required value="${h(j?.job_no)}"></label>
    <label class="field">Job name<input name="name" maxlength="160" required value="${h(j?.name)}"></label>
    ${j ? `<label class="field">Status<select name="open">${opts([["yes", "Open"], ["no", "Closed (hidden from technicians)"]], j.open ? "yes" : "no")}</select></label>` : ""}`,
  j ? "Save job" : "Add job", async (f) => {
    await call("admin_save_job", { p_id: j?.id ?? null, p_job_no: f.job_no.value, p_name: f.name.value, p_open: f.open ? f.open.value === "yes" : true });
    toast(j ? "Job saved." : "Job added.");
  }, j && { label: "Remove job", run: async () => {
    if (!confirm(`Remove job ${j.job_no}? If parts were logged to it, it is closed instead so the record stays.${heldFor(j.id).length ? " It still has material on the shelf, which stays under this job until you move it to stock." : ""}`)) return false;
    toast(await call("admin_remove_job", { p_id: j.id }) === "closed" ? "Job closed. Its history is kept." : "Job deleted.");
  } });
}
async function jobParts(j) {
  const rows = await call("admin_job_items", { p_job: j.id }), mine = heldFor(j.id);
  info(`<h2>Job ${h(j.job_no)}</h2><p>${h(j.name)}</p><button class="btn" id="add" style="justify-self:start">Add material</button>
    <h3>On the job</h3>${rows.length ? `<ul class="lines">${rows.map((r) => `<li><span>${h(r.name)}<br><span class="muted">${r.stock_no === r.name ? "" : h(r.stock_no) + ", "}${h(r.who)}${r.note ? "<br>" + h(r.note) : ""}</span></span><span class="num">${fmt(r.qty)} ${h(r.unit)}${r.own > 0 ? `<br><button class="link" data-off="${r.item_id}">Take off</button>` : ""}</span></li>`).join("")}</ul><p class="muted">Material sent to the job plus parts technicians took, minus returns.</p>` : '<p class="muted">Nothing on this job yet.</p>'}
    <h3>In the stock room for this job</h3>${mine.length ? `<ul class="lines">${mine.map((i) => `<li><span>${h(i.name)}<br><span class="muted">${h(i.stock_no)}${i.location ? ", bin " + h(i.location) : ""}</span></span><span class="num">${fmt(has(i, j.id))} ${h(i.unit)}<br><button class="link" data-mv="${i.id}">Move</button></span></li>`).join("")}</ul>
    <button class="btn line small" id="release" style="justify-self:start">Move all to stock</button>` : '<p class="muted">Nothing is being held for this job.</p>'}`,
    `${rows.length + mine.length ? '<button class="btn line" id="exp">Export CSV</button>' : ""}<button class="btn line" id="full">See every entry</button>`);
  const d = $("dialog");
  $("#add").onclick = () => { d.close(); addMaterial(j); };
  if ($("#exp")) $("#exp").onclick = () => download(`job-${j.job_no}-material.csv`, ["Job #", "Job", "Where", "Stock #", "Part", "Quantity", "Unit", "Who", "Note", "Last activity"],
    [...rows.map((r) => [j.job_no, j.name, "On the job", r.stock_no, r.name, r.qty, r.unit, r.who, r.note, when(r.last_at)]), ...mine.map((i) => [j.job_no, j.name, "In the stock room", i.stock_no, i.name, has(i, j.id), i.unit, "", "", ""])]);
  $("#full").onclick = () => { d.close(); openHistory({ job: j.id }); };
  d.querySelectorAll("[data-off]").forEach((b) => { b.onclick = () => { d.close(); takeOff(j, rows.find((r) => r.item_id === b.dataset.off)); }; });
  d.querySelectorAll("[data-mv]").forEach((b) => { b.onclick = () => { d.close(); moveDialog(find("items", b.dataset.mv), j.id); }; });
  if ($("#release")) $("#release").onclick = async (e) => {
    if (!confirm(`Move everything held for job ${j.job_no} into general stock?`)) return;
    e.target.disabled = true;
    try { await call("admin_release_job", { p_job: j.id }); d.close(); await refresh(); toast("Job material moved to general stock."); } catch (err) { e.target.disabled = false; toast(err.message); }
  };
}
const reopen = (j) => jobParts(find("jobs", j.id) ?? j).catch((e) => toast(e.message));

// Material ordered for a job. It never has to be on the inventory list first.
function addMaterial(j) {
  const batch = crypto.randomUUID();
  let tried = null;                     // what an unconfirmed try sent
  const line = () => `<div class="mat"><label class="field">Part #<input data-k="stock_no" maxlength="40" list="parts" autocomplete="off"></label><label class="field">Description<input data-k="name" maxlength="160" autocomplete="off"></label>
    <label class="field">Qty<input data-k="qty" type="number" min="1" max="9999999" step="1" inputmode="numeric"></label><label class="field">Unit<input data-k="unit" maxlength="12" placeholder="ea" autocomplete="off"></label></div>`;
  dialog(`<h2>Add material</h2><p>Job ${h(j.job_no)}, ${h(j.name)}</p><div id="mats">${line()}</div>
    <datalist id="parts">${state.items.filter((i) => !i.archived).map((i) => `<option value="${h(i.stock_no)}">${h(i.name)}</option>`).join("")}</datalist>
    <button type="button" class="btn line small" id="more" style="justify-self:start">Add another line</button>
    <label class="field">Where is it<select name="where">${opts([["sent", "Went straight to the job"], ["held", "In the stock room, waiting for the job"]], "sent")}</select></label>
    <label class="field">Note <small>optional, such as a PO number</small><input name="note" maxlength="300"></label>`, "Add to job", async (f) => {
    const lines = [...$("#mats").children].map((m) => Object.fromEntries([...m.querySelectorAll("input")].map((x) => [x.dataset.k, x.value.trim()]))).filter((l) => l.stock_no || l.name || l.qty);
    if (!lines.length) throw Object.assign(new Error("Enter a part number or a description, and a quantity."), { refused: true });
    const args = { p_job: j.id, p_lines: lines, p_sent: f.where.value === "sent", p_note: f.note.value, p_batch: batch }, now = JSON.stringify(args);
    if (tried && tried !== now) throw new Error("Your first try may have saved. Cancel, then open the job to check before adding more.");
    try { await call("admin_job_add", args); } catch (e) { if (!e.refused) tried = now; throw e; }
    toast(`${fmt(lines.length)} ${lines.length === 1 ? "line" : "lines"} added to job ${j.job_no}.`);
  }, null, () => reopen(j));
  $("dialog").classList.add("big");
  const more = () => { $("#mats").insertAdjacentHTML("beforeend", line()); $("#mats").lastElementChild.querySelector("input").focus(); };
  $("#more").onclick = more;
  // Enter goes to the next line instead of saving half a list.
  $("#mats").onkeydown = (e) => { if (e.key !== "Enter") return; e.preventDefault(); const next = e.target.closest(".mat").nextElementSibling; if (next) $("input", next).focus(); else more(); };
  // A part already on the list fills in its own name and unit.
  $("#mats").oninput = (e) => {
    if (e.target.dataset.k !== "stock_no") return;
    const v = e.target.value.trim().toLowerCase(), row = e.target.closest(".mat"), name = $("[data-k=name]", row), unit = $("[data-k=unit]", row);
    const same = state.items.filter((i) => i.name.toLowerCase() === v && !i.archived);
    const i = v && (state.items.find((x) => x.stock_no.toLowerCase() === v) || (same.length === 1 && same[0]));
    if (i) { name.value = i.name; unit.value = i.unit; } else if (name.disabled) name.value = unit.value = "";
    name.disabled = unit.disabled = Boolean(i);
  };
  $("#mats input").focus();
}

function takeOff(j, r) {
  const batch = crypto.randomUUID();
  let tried = null;
  dialog(`<h2>Take off the job</h2><p>${h(r.name)}<br>Job ${h(j.job_no)} has <b class="num">${fmt(r.qty)} ${h(r.unit)}</b>${r.own < r.qty ? `. ${fmt(r.own)} can come off here; the rest came from general stock, so a technician returns it.` : ""}</p>
    <label class="field">Quantity<input name="qty" type="number" min="1" max="${r.own}" step="1" required inputmode="numeric" value="${r.own}"></label>
    <label class="field">Where does it go<select name="to">${opts([["stock", "Into general stock"], ["held", "Stock room, still held for this job"], ["gone", "Nowhere: entered wrong or sent back"]], "stock")}</select></label>
    <label class="field">Note <small>optional</small><input name="note" maxlength="300"></label>`, "Take off", async (f) => {
    const args = { p_job: j.id, p_item: r.item_id, p_qty: Number(f.qty.value), p_to: f.to.value, p_note: f.note.value, p_batch: batch }, now = JSON.stringify(args);
    if (tried && tried !== now) throw new Error("Your first try may have saved. Cancel, then open the job to check.");
    try { await call("admin_job_take_off", args); } catch (e) { if (!e.refused) tried = now; throw e; }
    toast("Taken off the job.");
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
      <td class="acts">${m.reversed ? '<span class="tag quiet">Undone</span>' : (m.kind === "take" || m.kind === "return") && !m.reverses_id ? '<button class="btn line small" data-do="hist-undo">Undo</button>' : ""}</td></tr>`).join("")}</tbody></table>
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
    try { if (await fn() !== false) { unsure = false; d.close(); await refresh(); after?.(); return; } } catch (e) {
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
  "item-new": () => itemDialog(), "item-edit": (id) => itemDialog(find("items", id)), "item-adjust": (id) => adjustDialog(find("items", id)), "item-move": (id) => moveDialog(find("items", id)),
  "item-history": (id) => openHistory({ item: id }), "item-import": () => importDialog("item"),
  "item-restore": async (id) => { await call("admin_restore_item", { p_item: id }); toast("Part restored."); await refresh(); },
  "item-export": () => download("es2-stock.csv", ["Stock #", "Part", "Category", "Bin", "In stock", "Unit", "Low at", "Held for jobs"], invRows().map((i) => [i.stock_no, i.name, i.category, i.location, i.qty, i.unit, i.min_qty, heldQty(i)])),
  "job-new": () => jobDialog(), "job-edit": (id) => jobDialog(find("jobs", id)), "job-parts": (id) => jobParts(find("jobs", id)), "job-add": (id) => addMaterial(find("jobs", id)), "job-import": () => importDialog("job"),
  "tech-new": () => techDialog(), "tech-edit": (id) => techDialog(find("techs", id)), "tech-history": (id) => openHistory({ tech: id }),
  "hist-more": () => loadHist(histRows.length), "hist-clear": () => openHistory({}),
  "hist-undo": async (id) => { const m = histRows.find((x) => String(x.id) === id); if (!confirm(`Undo this entry? ${m.who}, ${fmt(Math.abs(m.delta))} ${m.unit} of ${m.item}. The stock count changes back, and both entries stay in the history.`)) return; await call("admin_reverse", { p_movement: m.id }); toast("Entry undone."); await refresh(); },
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
  signout: async () => { await db.auth.signOut({ scope: "local" }); showLogin(); },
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
