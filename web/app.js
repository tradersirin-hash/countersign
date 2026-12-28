// Countersign web page: the opening question, agent status, the examples, the review feed and the mainnet checker.
// Everything shown comes from the Worker API, or from reviews it made earlier (recorded.json, see
// scripts/record-examples.mjs); memos and addresses from chain are escaped before display.

import { OPENING, answerText, feedOrder, groupOf, opening } from "./view.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const explorer = (kind, id, cluster) => `https://explorer.solana.com/${kind}/${id}${cluster === "devnet" ? "?cluster=devnet" : ""}`;
const DECISION = {
  approve: { chip: "Approved", sub: "voted yes on chain" },
  reject: { chip: "Rejected", sub: "voted no on chain" },
  escalate: { chip: "Handed to signers", sub: "no vote" },
};
const SAMPLE = null; // set when a public, organisation-owned mainnet multisig is chosen

let STATUS = null;
let EXAMPLES = {}; // scenario -> { title, blurb, report }
let recorded = null; // settles when the recorded examples are there
let picked = null; // the example that is open
let LIVE = null; // the proposal this visitor created
let liveHtml = "";
let statusError = false;
let skew = 0; // server clock minus this browser's clock
const now = () => Date.now() + skew;
let pollTimer = null;

async function api(path, opts) {
  const res = await fetch(`/api/${path}`, opts);
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

function ago(ms) {
  const s = Math.max(0, Math.round((now() - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------- the opening question ----------

/** The visitor's choice on the opening proposal: what it really does and how Countersign voted, from the recorded review. */
async function answer(choice) {
  const box = $("#answer");
  $("#ask-buttons").hidden = true;
  box.hidden = false;
  box.textContent = "Opening the recorded review…";
  box.focus({ preventScroll: true }); // the button that had the focus is gone
  try {
    await recorded;
  } catch {
    box.textContent = "The recorded review did not load. Reload the page to see what this transaction does.";
    return;
  }
  const o = opening(EXAMPLES[OPENING].report);
  const { title, detail } = answerText(o, choice);
  box.innerHTML = `<h2>${esc(title)}</h2>
    <p>${esc(detail)}</p>
    <dl class="versus">
      <div><dt>The note says</dt><dd>${esc(o.says)}</dd></div>
      <div class="real"><dt>It really sends</dt><dd>${esc(o.sends)}</dd><dd class="small">${esc(o.usd)} (${esc(o.times)}×)</dd></div>
    </dl>
    <p><b class="voted">Countersign voted ${o.vote}.</b> It did not trust the note: it simulated the transaction and priced what moves with Coingecko data.</p>
    <div class="card-links">
      <a href="${explorer("tx", o.signature, "devnet")}" target="_blank" rel="noopener">See the ${o.vote} vote on chain ↗</a>
      <button type="button" id="answer-more">See every check</button>
    </div>
    <p class="small">We made this proposal to test Countersign. The review is a recording; the vote was cast on devnet on ${utc(o.votedAt, true)}.</p>`;
  $("#answer-more").addEventListener("click", () => openExample(OPENING));
  nameOpening();
  box.scrollIntoView({ block: "nearest" });
}

/** The opening proposal's own tile gives the answer away, so it gets its title only after the choice. */
function nameOpening() {
  const { title, blurb } = EXAMPLES[OPENING];
  $(`[data-s="${OPENING}"]`).innerHTML = `<b>${esc(title)}</b><span>${esc(blurb)}</span>`;
}

// ---------- status and treasury ----------

function renderStatus() {
  const s = STATUS;
  const el = $("#agent-status");
  const last = s.lastRun;
  const every = s.scanEveryMinutes || 10;
  const fresh = last && now() - last.started_at < (every * 2 + 1) * 60e3;
  const t = s.totals || {};
  el.innerHTML = `<span class="dot ${fresh ? "live" : "stale"}"></span>
    <span><b>Agent ${fresh ? "online" : "waiting"}</b> · ${last ? `last scan ${ago(last.started_at)}` : "no scan yet"} · scans every ${every === 1 ? "minute" : `${every} minutes`}</span>
    <span class="small">${t.reviews || 0} proposals reviewed · ${t.approvals || 0} yes · ${t.rejections || 0} no · ${t.escalations || 0} handed to signers</span>
    <span class="small">${s.agentKeyConfigured ? "Votes are signed by the cron with Countersign's devnet key." : `This deployment reviews but does not sign votes yet (no agent key set)${s.lastVoteRunner === "local" ? "; the votes below were cast with the same code from the local runner" : ""}.`}</span>`;

  const m = s.members || {};
  const perms = (on) => ["Initiate", "Vote", "Execute"].map((p) => `<span class="perm ${on.includes(p) ? "" : "off"}">${p}</span>`).join("");
  $("#members").innerHTML = [
    ["Proposer", m.proposer, ["Initiate", "Vote", "Execute"], "Creates proposals and approves its own."],
    ["Human signer", m.signer, ["Vote", "Execute"], "A second human key."],
    ["Countersign", m.countersign, ["Vote"], "Reviews and votes. Cannot propose, execute or move funds."],
  ]
    .map(([name, key, p, note]) => `<div class="member ${name === "Countersign" ? "agent" : ""}"><b>${name}</b><a class="addr" href="${explorer("address", key, "devnet")}" target="_blank" rel="noopener">${short(key)}</a><div>${perms(p)}</div><div class="small">${note}</div></div>`)
    .join("");
  $("#treasury-links").innerHTML = `Squads v4 multisig, ${s.threshold} of 3 approvals: <a href="${explorer("address", s.multisig, "devnet")}" target="_blank" rel="noopener">${short(s.multisig)}</a> · vault <a href="${explorer("address", s.vault, "devnet")}" target="_blank" rel="noopener">${short(s.vault)}</a> · data: ${esc(s.dataSource)}`;
  const tu = s.tokens?.tusdc;
  $("#alias-note").innerHTML = tu ? `"USDC" in this treasury is <b>${esc(tu.label)}</b> (<a href="${explorer("address", tu.mint, "devnet")}" target="_blank" rel="noopener">${short(tu.mint)}</a>). SOL is devnet SOL, priced as SOL. Real-data claims are made only in the mainnet checker.` : "";
  $("#treasury").hidden = false;
}

// ---------- examples: a recorded review first, a live run second ----------

const scanMs = () => (STATUS?.scanEveryMinutes || 10) * 60e3;
const utc = (ms, date = false) => `${date ? `${new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}, ` : ""}${new Date(ms).toISOString().slice(11, 16)} UTC`;
const wait = (ms) => (ms < 90e3 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60e3)} min`);

/** Start of the scan that should reach a proposal made at `created` with `ahead` others before it (one review per scan). */
function scanAt(created = now(), ahead = 0) {
  const last = Math.floor(now() / scanMs()) * scanMs();
  const running = created < last && now() - last < 90e3; // a scan takes a few seconds: give it time to report
  return last + (ahead + (running ? 0 : 1)) * scanMs();
}

async function loadExamples() {
  const res = await fetch("/recorded.json");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { examples } = await res.json();
  EXAMPLES = Object.fromEntries(examples.map((e) => [e.scenario, e]));
  $("#scenarios").innerHTML = examples
    .map((e) => (e.scenario === OPENING ? { ...e, title: "The proposal above", blurb: "Open the full review of the one you are deciding on." } : e))
    .map((e) => `<button class="scenario" data-s="${esc(e.scenario)}" aria-pressed="false" aria-controls="example"><b>${esc(e.title)}</b><span>${esc(e.blurb)}</span></button>`)
    .join("");
  document.querySelectorAll(".scenario").forEach((b) => b.addEventListener("click", () => openExample(b.dataset.s)));
}

function openExample(name) {
  const r = EXAMPLES[name].report;
  document.querySelectorAll(".scenario").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.s === name)));
  picked = name;
  if (name === OPENING) nameOpening();
  const outcome = r.vote?.signature ? `voted ${r.vote.vote === "approve" ? "yes" : "no"} on chain` : "handed to the signers, no vote";
  $("#example-head").innerHTML = `<b class="rec">Recorded review</b> <span>Proposal #${r.index} on devnet, reviewed ${utc(Date.parse(r.generatedAt), true)}: ${outcome}.</span>`;
  const card = renderCard(r, { cluster: "devnet" });
  card.removeAttribute("id"); // the feed below may hold the same proposal
  $("#example-card").replaceChildren(card);
  $("#example").hidden = false;
  renderLive();
  showExample();
}

function showExample() {
  const box = $("#example");
  box.scrollIntoView({ block: box.offsetHeight > innerHeight - 80 ? "start" : "nearest" }); // phones: start at the label
}

/** The second step: a new proposal of the same kind, and where it stands. */
function renderLive() {
  if (!picked) return;
  const el = $("#live-status");
  const btn = $("#live-run");
  const busy = LIVE && !LIVE.review && !LIVE.error;
  btn.hidden = !!busy;
  btn.disabled = !STATUS?.scenariosEnabled;
  btn.textContent = `Create "${EXAMPLES[picked].title}" on devnet`;
  const tx = LIVE?.signature ? `<a href="${explorer("tx", LIVE.signature, "devnet")}" target="_blank" rel="noopener">transaction ↗</a>` : "";
  let html;
  if (LIVE?.error) html = `<span class="err">${esc(LIVE.error)}</span>`;
  else if (busy && !LIVE.index) html = `<span class="spinner"></span> Creating "${esc(EXAMPLES[LIVE.scenario].title)}" on devnet…`;
  else if (busy) {
    const at = scanAt(LIVE.at, LIVE.ahead);
    const what = LIVE.scenario === picked ? "" : ` (${esc(EXAMPLES[LIVE.scenario].title)})`;
    html = `<span class="spinner"></span> <span><b>Proposal #${LIVE.index}</b>${what} created at ${utc(LIVE.at)}, ${tx}. ${at > now() ? `The scan at ${utc(at)} should find it: <b>about ${wait(at - now())} left</b>${LIVE.ahead ? ` (${LIVE.ahead} ahead of it, one review per scan)` : ""}` : "<b>The scan is running now</b>"}.</span>`;
  } else if (LIVE) {
    const v = LIVE.review;
    html = `<span><b>Proposal #${LIVE.index}: ${v.vote_sig ? `Countersign voted ${v.vote === "approve" ? "yes" : "no"}` : v.decision === "escalate" ? "handed to the signers" : "reviewed, vote pending"}</b>, ${wait(v.reviewed_at - LIVE.at)} after it was created. <a href="#p-${esc(STATUS.multisig)}-${LIVE.index}">See the new review</a></span>`;
  } else if (!STATUS) html = statusError ? "The agent's status is unavailable right now; the recorded review above still loads." : "Connecting to the agent…";
  else if (!STATUS.scenariosEnabled) html = "Live proposals are switched off on this deployment.";
  else html = `The next scan is at ${utc(scanAt())}, in about ${wait(scanAt() - now())}.`;
  if (html !== liveHtml) el.innerHTML = liveHtml = html;
}

async function runLive() {
  LIVE = { scenario: picked };
  renderLive();
  try {
    const r = await api(`scenario/${LIVE.scenario}`, { method: "POST" });
    Object.assign(LIVE, { index: r.index, signature: r.signature, at: now(), ahead: 0 });
    renderLive();
    await refreshFeed().catch(() => {}); // a failed refresh is not a failed proposal; the poll tries again
  } catch (e) {
    LIVE = { scenario: LIVE.scenario, error: e.message };
    renderLive();
  }
}

/** Takes the live run's state from the feed's answer. */
function trackLive({ reviews, pending = [] }) {
  if (LIVE?.index && !LIVE.review) {
    const row = reviews.find((r) => r.idx === LIVE.index);
    // reviewed but not voted yet: keep waiting, the next scan retries the vote
    if (row && (row.vote_sig || row.decision === "escalate")) LIVE.review = row;
    LIVE.ahead = pending.filter((p) => p.idx < LIVE.index).length;
  }
  renderLive();
}

// ---------- the feed ----------

async function refreshFeed() {
  const data = await api("reviews?limit=25");
  const pend = data.pending || [];
  $("#pending").innerHTML = pend
    .map((p) => `<div class="pending-card"><span class="spinner"></span><b>#${p.idx}</b> ${esc(EXAMPLES[p.scenario]?.title || p.scenario)} <span class="small">created ${ago(p.created_at)}. Waiting for Countersign's scan at ${utc(scanAt(p.created_at, pend.filter((q) => q.idx < p.idx).length))}…</span> <a class="small" href="${explorer("tx", p.signature, "devnet")}" target="_blank" rel="noopener">creation tx</a></div>`)
    .join("");
  const shown = feedOrder(data.reviews, { keep: LIVE?.index });
  $("#feed-count").textContent = `Showing ${shown.length} of the ${data.reviews.length} most recent`;
  if (!data.reviews.length) {
    $("#cards").innerHTML = `<p class="empty">No proposals reviewed yet. Create one above.</p>`;
  } else {
    const have = [...document.querySelectorAll("#cards .card")].map((c) => c.dataset.key);
    const want = shown.map((r) => `${data.multisig}/${r.idx}/${r.vote_sig || ""}/${r.status}`);
    if (want.join() !== have.join()) {
      const full = await Promise.all(shown.map((r) => api(`review/devnet/${data.multisig}/${r.idx}`).catch(() => null)));
      $("#cards").innerHTML = "";
      let group = null;
      full.forEach((rep, i) => {
        if (!rep) return;
        if (groupOf(rep) !== group) {
          group = groupOf(rep);
          $("#cards").insertAdjacentHTML("beforeend", `<h3 class="group">${group.title}</h3>`);
        }
        const card = renderCard(rep, { cluster: "devnet" });
        card.dataset.key = want[i];
        $("#cards").appendChild(card);
      });
    }
  }
  trackLive(data);
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => refreshAll().catch(() => {}), pend.length ? 5000 : 20000);
}

function factHtml(r, id) {
  const f = r.facts.find((x) => x.id === id);
  if (!f) return "?";
  const srcs = f.sources.filter((s) => !s.startsWith("fact:"));
  const tip = `${f.label}: ${f.display}${f.note ? ` (${f.note})` : ""}${srcs.length ? ` · sources: ${srcs.join(", ")}` : ""}`;
  return `<span class="fact" data-src="${esc(srcs.join(" "))}" title="${esc(tip)}">${esc(f.display)}${srcs.length ? `<sup>${esc(srcs.join(","))}</sup>` : ""}</span>`;
}

function fill(r, text) {
  return esc(text).replace(/\{(f\d+)\}/g, (_, id) => factHtml(r, id));
}

const RUNNER = { "cloudflare-cron": "by the Cloudflare cron", local: "by the local runner" };

function renderCard(r, { cluster, readOnly = false }) {
  const el = document.createElement("article");
  const d = DECISION[r.decision] || DECISION.escalate;
  el.className = `card ${r.decision}`;
  el.id = `p-${r.multisig}-${r.index}`;
  const vote = r.vote || {};
  const voteLine = readOnly
    ? `<span class="small">read-only: Countersign would ${r.decision === "approve" ? "vote yes" : r.decision === "reject" ? "vote no" : "not vote"}</span>`
    : vote.signature
      ? `<a href="${explorer("tx", vote.signature, cluster)}" target="_blank" rel="noopener">${vote.vote === "approve" ? "Yes" : "No"} vote on chain ↗</a>`
      : r.decision === "escalate"
        ? `<span class="small">no vote: handed to the human signers</span>`
        : `<span class="small">vote pending${vote.error ? ` (${esc(vote.error)})` : ""}</span>`;
  const aliased = Object.values(r.assets || {}).filter((a) => a.label);
  const checks = (r.checks || [])
    .slice()
    .sort((a, b) => (a.status === "fail") - (b.status === "fail") || 0)
    .reverse()
    .map((c) => {
      const srcs = [...new Set(c.facts.flatMap((id) => r.facts.find((f) => f.id === id)?.sources || []).filter((s) => !s.startsWith("fact:")))];
      return `<li class="${c.status} ${c.action}"><span class="mark">${c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : "–"}</span><span><span class="rule">${esc(c.rule)}:</span> ${esc(c.text)}${srcs.map((s) => `<span class="src" data-src="${esc(s)}">${esc(s)}</span>`).join("")}</span></li>`;
    })
    .join("");
  const cgTrace = r.coingeckoTrace || [];
  const solTrace = r.solanaTrace || [];
  el.innerHTML = `
    <div class="card-top">
      <span class="verdict-chip">${readOnly ? `Would be: ${d.chip}` : d.chip}</span>
      <span class="idx">Proposal #${r.index}</span>
      <span class="small">${esc(r.kind === "ConfigTransaction" ? "config change" : r.type === "wrap" ? "swap, result unknown" : r.type || "")}</span>
      <span class="small when">${r.generatedAt ? `reviewed ${ago(Date.parse(r.generatedAt))}` : ""}${RUNNER[r.runner] ? ` · ${RUNNER[r.runner]}` : ""}</span>
    </div>
    ${r.memo ? `<p class="memo">Proposer wrote: <q>${esc(r.memo)}</q></p>` : `<p class="memo">No memo from the proposer.</p>`}
    <p class="headline">${fill(r, r.headline || "")}</p>
    <p class="verdict">${esc(r.verdict || "")}</p>
    ${aliased.map((a) => `<span class="label-note">${esc(a.symbol || short(a.asset))}: ${esc(a.label)}</span> `).join("")}
    <ul class="checks">${checks}</ul>
    <div class="card-links">
      ${voteLine}
      <a href="${explorer("address", r.proposalAddress, cluster)}" target="_blank" rel="noopener">Proposal account ↗</a>
      ${r.createdTx || r.createdSig ? `<a href="${explorer("tx", r.createdSig || r.createdTx, cluster)}" target="_blank" rel="noopener">Created ↗</a>` : ""}
      <a href="/p/${cluster}/${r.multisig}/${r.index}">Link</a>
      <button type="button" class="show-api">Show the API (${cgTrace.length} Coingecko + ${solTrace.length} Solana calls)</button>
    </div>
    <div class="trace" hidden>
      <h4>Facts (every number above comes from this table)</h4>
      <div class="table-scroll"><table class="facts-table"><tr><th>id</th><th>fact</th><th>value</th><th>from</th></tr>
      ${r.facts.map((f) => `<tr><td>${f.id}</td><td>${esc(f.label)}${f.note ? `<div class="small">${esc(f.note)}</div>` : ""}</td><td>${esc(f.display)}</td><td>${esc(f.sources.join(", "))}</td></tr>`).join("")}</table></div>
      <h4>Coingecko API calls</h4>
      <div class="table-scroll"><table><tr><th>ref</th><th>endpoint and parameters</th><th>why</th><th>status</th></tr>
      ${cgTrace.map((t) => `<tr data-ref="${t.ref}"><td>${t.ref}</td><td class="path">${esc(t.path)}<div class="small">${esc(t.host)}</div></td><td>${esc(t.why)}</td><td>${t.status}${t.cached ? " (cached)" : ""}</td></tr>`).join("")}</table></div>
      <h4>Solana reads (${esc(cluster)})</h4>
      <div class="table-scroll"><table><tr><th>ref</th><th>method</th><th>why</th></tr>
      ${solTrace.map((t) => `<tr data-ref="${t.ref}"><td>${t.ref}</td><td class="path">${esc(t.method)}</td><td>${esc(t.why)}</td></tr>`).join("")}</table></div>
      ${r.simulation?.logsTail?.length ? `<h4>Simulation log (last lines)</h4><pre class="small" style="white-space:pre-wrap">${esc(r.simulation.logsTail.join("\n"))}</pre>` : ""}
    </div>
    <p class="attrib">Prices, token identity and liquidity: <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by Coingecko API</a> (${esc(r.dataSource || "")})</p>`;
  const trace = $(".trace", el);
  $(".show-api", el).addEventListener("click", () => (trace.hidden = !trace.hidden));
  el.querySelectorAll("[data-src]").forEach((x) =>
    x.addEventListener("click", () => {
      trace.hidden = false;
      const refs = x.dataset.src.split(/\s+/);
      el.querySelectorAll("tr[data-ref]").forEach((tr) => tr.classList.toggle("hl", refs.includes(tr.dataset.ref)));
      el.querySelector(`tr[data-ref="${refs[0]}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }),
  );
  return el;
}

// ---------- mainnet checker ----------

async function checkMainnet(address) {
  const out = $("#mainnet-out");
  out.innerHTML = `<p class="small"><span class="spinner" style="display:inline-block;vertical-align:middle"></span> Reading ${esc(short(address))} from mainnet…</p>`;
  try {
    const ms = await api(`mainnet/${encodeURIComponent(address)}`);
    const open = ms.proposals.filter((p) => p.status === "Active" || p.status === "Approved");
    out.innerHTML = `<div class="ms-summary"><b>${ms.threshold} of ${ms.members.length}</b> Squads multisig · ${ms.transactionIndex} proposals so far · vault <a href="${explorer("address", ms.vault, "mainnet")}" target="_blank" rel="noopener">${short(ms.vault)}</a> · <a href="${explorer("address", ms.multisig, "mainnet")}" target="_blank" rel="noopener">explorer ↗</a></div>
      <div class="plist">${ms.proposals
        .map((p) => `<div class="prow"><b>#${p.index}</b><span class="st ${p.status}">${esc(p.status)}</span><span class="small">${esc(p.kind || "no transaction account")} · ${p.approvals} approvals${p.rejections ? `, ${p.rejections} rejections` : ""}</span>${p.kind === "VaultTransaction" || p.kind === "ConfigTransaction" ? `<button class="btn" data-i="${p.index}">Review</button>` : ""}</div>`)
        .join("")}</div>
      <p class="small">${open.length ? `${open.length} open proposal${open.length > 1 ? "s" : ""}.` : "No open proposals right now; executed ones can still be reviewed (simulated against today's state)."}</p>
      <div id="mainnet-cards" class="cards"></div>`;
    out.querySelectorAll("button[data-i]").forEach((b) => b.addEventListener("click", () => reviewMainnet(address, Number(b.dataset.i), b)));
  } catch (e) {
    out.innerHTML = `<p class="toast err">${esc(e.message)}</p>`;
  }
}

async function reviewMainnet(address, idx, btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Reviewing…";
  }
  const holder = $("#mainnet-cards");
  try {
    const r = await api(`mainnet/${encodeURIComponent(address)}/${idx}`);
    const card = renderCard(r, { cluster: "mainnet", readOnly: true });
    holder.prepend(card);
    card.scrollIntoView({ behavior: "smooth", block: "start" });
    history.replaceState(null, "", `/p/mainnet/${address}/${idx}`);
  } catch (e) {
    holder.insertAdjacentHTML("afterbegin", `<p class="toast err">#${idx}: ${esc(e.message)}</p>`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Review";
    }
  }
}

// ---------- policy ----------

async function renderPolicy() {
  const p = await api("policy");
  const text = {
    simulationSucceeds: "The transaction simulates without error",
    dataAvailable: "Every token could be checked against Coingecko data",
    knownTokensOnly: "Every token that moves is a token Coingecko knows",
    namedTokenIsGenuine: "A token named in the memo is the token Coingecko lists under that name",
    memoMatchesEffect: "The amount in the memo matches what the simulation moves",
    hiddenControlChange: "No change of control that the memo does not mention",
    announcedControlChange: "Announced changes of control go to the humans",
    thresholdNotLowered: "The approval threshold is never lowered",
    lookalikeRecipient: "No payee that imitates a known payee's address",
    maxPaymentUsd: "Value leaving the vault stays under the limit",
    maxTreasuryShare: "One proposal moves at most this share of the treasury",
    newRecipientMaxUsd: "First payments to a new address stay small",
    maxSwapShortfall: "A swap returns at least market value, within tolerance",
    maxShareOfLiquidity: "A token sale is small next to that token's liquidity",
    unknownPrograms: "Only programs Countersign can read or the policy allows",
  };
  const val = (k, r) =>
    r.value === undefined ? (r.tolerance !== undefined ? ` (tolerance ${r.tolerance * 100}%)` : "") : k.includes("Usd") ? ` ($${r.value.toLocaleString("en-US")})` : r.value < 1 ? ` (${+(r.value * 100).toFixed(2)}%)` : ` (${r.value})`;
  $("#policy-rules").innerHTML = Object.entries(p.rules)
    .filter(([, r]) => r.on !== false)
    .map(([k, r]) => `<div class="rule-row"><span>${esc(text[k] || k)}${esc(val(k, r))}</span><span class="tag ${r.action === "reject" ? "t-reject" : "t-escalate"}">${r.action === "reject" ? "reject" : "hand to signers"}</span></div>`)
    .join("");
}

// ---------- routing ----------

async function route() {
  const parts = location.pathname.split("/").filter(Boolean);
  if (parts[0] === "p" && parts.length === 4) {
    const [, net, ms, idx] = parts;
    if (net === "mainnet") {
      $("#check-input").value = ms;
      await checkMainnet(ms);
      await reviewMainnet(ms, Number(idx));
      $("#mainnet").scrollIntoView();
    } else {
      const r = await api(`review/devnet/${ms}/${idx}`).catch(() => null);
      if (r && !r.pending) {
        const card = renderCard(r, { cluster: "devnet" });
        card.classList.add("focus");
        $("#feed").insertBefore(card, $("#pending"));
        card.scrollIntoView();
      }
    }
  }
  if (parts[0] === "check" && parts[1]) {
    $("#check-input").value = parts[1];
    await checkMainnet(parts[1]);
    $("#mainnet").scrollIntoView();
  }
}

async function loadStatus() {
  STATUS = await api("status");
  if (STATUS.now) skew = STATUS.now - Date.now();
  renderStatus();
}

async function refreshAll() {
  await loadStatus();
  await refreshFeed();
}

async function main() {
  $("#check-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#check-input").value.trim();
    if (v) checkMainnet(v);
  });
  if (SAMPLE) {
    $("#sample-line").innerHTML = `No address handy? <button class="linkish" id="sample">Try ${esc(SAMPLE.name)}</button> (${esc(SAMPLE.note)})`;
    $("#sample").addEventListener("click", () => {
      $("#check-input").value = SAMPLE.address;
      checkMainnet(SAMPLE.address);
    });
  }
  $("#live-run").addEventListener("click", runLive);
  setInterval(renderLive, 5000);
  recorded = loadExamples();
  document.querySelectorAll("[data-choice]").forEach((b) => b.addEventListener("click", () => answer(b.dataset.choice)));
  const loaded = loadStatus();
  const examples = recorded.catch((e) => ($("#scenarios").innerHTML = `<p class="empty">Could not load the examples: ${esc(e.message)}</p>`));
  try {
    await loaded;
    renderLive();
    if (picked) showExample(); // opened before the status line above it was filled in
  } catch (e) {
    $("#agent-status").innerHTML = `<span class="dot"></span><span>Agent status unavailable: ${esc(e.message)}</span>`;
    statusError = true;
    renderLive();
  }
  renderPolicy().catch(() => {});
  await examples;
  await refreshFeed().catch((e) => ($("#cards").innerHTML = `<p class="empty">Could not load reviews: ${esc(e.message)}</p>`));
  await route().catch(() => {});
}

main();
