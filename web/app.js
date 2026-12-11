// Countersign web page: agent status, scenario buttons, the review feed and the mainnet checker.
// Everything shown comes from the Worker API; memos and addresses from chain are escaped before display.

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
let SCEN = {};
let pollTimer = null;

async function api(path, opts) {
  const res = await fetch(`/api/${path}`, opts);
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------- status and treasury ----------

function renderStatus() {
  const s = STATUS;
  const el = $("#agent-status");
  const last = s.lastRun;
  const every = s.scanEveryMinutes || 10;
  const fresh = last && Date.now() - last.started_at < (every * 2 + 1) * 60e3;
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

// ---------- scenarios ----------

function renderScenarios() {
  const enabled = STATUS?.scenariosEnabled;
  $("#scenarios").innerHTML = Object.entries(SCEN)
    .map(([k, s]) => `<button class="scenario" data-s="${k}" ${enabled ? "" : "disabled"}><b>${esc(s.title)}</b><span>${esc(s.blurb)}</span></button>`)
    .join("");
  if (!enabled) toast("Scenario buttons are switched off on this deployment; the feed below still shows earlier votes.", true);
  document.querySelectorAll(".scenario").forEach((b) =>
    b.addEventListener("click", async () => {
      document.querySelectorAll(".scenario").forEach((x) => (x.disabled = true));
      toast(`Creating "${SCEN[b.dataset.s].title}" on devnet…`);
      try {
        const r = await api(`scenario/${b.dataset.s}`, { method: "POST" });
        toast(`Proposal #${r.index} created (<a href="${explorer("tx", r.signature, "devnet")}" target="_blank" rel="noopener">transaction</a>). The proposer wrote: <q>${esc(r.memo)}</q>. Countersign has not been told; watch for its vote below.`);
        await refreshFeed();
        location.hash = "#feed";
      } catch (e) {
        toast(esc(e.message), true);
      } finally {
        setTimeout(() => document.querySelectorAll(".scenario").forEach((x) => (x.disabled = !enabled)), 4000);
      }
    }),
  );
}

function toast(html, err = false) {
  const t = $("#toast");
  t.innerHTML = html;
  t.className = `toast${err ? " err" : ""}`;
  t.hidden = false;
}

// ---------- the feed ----------

async function refreshFeed() {
  const data = await api("reviews?limit=25");
  const pend = data.pending || [];
  $("#pending").innerHTML = pend
    .map((p) => `<div class="pending-card"><span class="spinner"></span><b>#${p.idx}</b> ${esc(SCEN[p.scenario]?.title || p.scenario)} <span class="small">created ${ago(p.created_at)}. Waiting for Countersign's next scan…</span> <a class="small" href="${explorer("tx", p.signature, "devnet")}" target="_blank" rel="noopener">creation tx</a></div>`)
    .join("");
  $("#feed-count").textContent = `${data.reviews.length} most recent`;
  if (!data.reviews.length) {
    $("#cards").innerHTML = `<p class="empty">No proposals reviewed yet. Create one above.</p>`;
  } else {
    const have = new Set([...document.querySelectorAll("#cards .card")].map((c) => c.dataset.key));
    const want = data.reviews.map((r) => `${data.multisig}/${r.idx}/${r.vote_sig || ""}/${r.status}`);
    if (want.join() !== [...have].join()) {
      const full = await Promise.all(data.reviews.slice(0, 12).map((r) => api(`review/devnet/${data.multisig}/${r.idx}`).catch(() => null)));
      $("#cards").innerHTML = "";
      full.forEach((rep, i) => {
        if (!rep) return;
        const card = renderCard(rep, { cluster: "devnet" });
        card.dataset.key = want[i];
        $("#cards").appendChild(card);
      });
    }
  }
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

async function refreshAll() {
  STATUS = await api("status");
  renderStatus();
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
  try {
    [STATUS, SCEN] = await Promise.all([api("status"), api("scenarios")]);
    renderStatus();
    renderScenarios();
  } catch (e) {
    $("#agent-status").innerHTML = `<span class="dot"></span><span>Agent status unavailable: ${esc(e.message)}</span>`;
  }
  renderPolicy().catch(() => {});
  await refreshFeed().catch((e) => ($("#cards").innerHTML = `<p class="empty">Could not load reviews: ${esc(e.message)}</p>`));
  await route().catch(() => {});
}

main();
