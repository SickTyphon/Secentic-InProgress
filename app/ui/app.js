/* Secentic administrator console.
 *
 * A thin client over the admin API: every action here is one documented endpoint (see
 * docs/api-reference.md), called with the admin token the administrator signs in with.
 *
 * Security: agents choose their own names, owners and more through the open registration
 * endpoint, so everything shown here is untrusted text. The page is built only with
 * document.createElement and textContent (the h() helper below); never assign HTML strings.
 * tests/test_ui.py checks this file for that.
 */
"use strict";

const TOKEN_KEY = "secentic.adminToken";
const state = { agents: [], tools: [], agentNames: new Map() };

// --- DOM helpers ----------------------------------------------------------------------------

/** h("div", {class: "x", onclick: fn}, "text", child, [children]) — text is always text. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key === "value") el.value = value;
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function clear(el) { el.replaceChildren(); return el; }

function badge(value, label) { return h("span", { class: `badge ${value}` }, label || String(value).replace("_", " ")); }
function chips(values) { return (values || []).map((v) => h("span", { class: "chip" }, v)); }
function card(head, ...body) { return h("section", { class: "card" }, head, ...body); }
function cardHead(title, subtitle, ...actions) {
  return h("div", { class: "card-head" }, h("div", {}, h("h2", {}, title), subtitle ? h("p", {}, subtitle) : null),
    actions.length ? h("div", { class: "row" }, actions) : null);
}
function empty(text) { return h("div", { class: "empty" }, text); }

function when(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function ago(iso) {
  if (!iso) return "never";
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 0) return "in " + until(iso);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function until(iso) {
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  if (seconds < 3600) return `${Math.max(1, Math.floor(seconds / 60))} min`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86400)} d`;
}

function short(id) { return id ? id.slice(0, 8) : "—"; }

function toast(message, isError) {
  const el = h("div", { class: "toast" + (isError ? " error" : ""), role: isError ? "alert" : "status" }, message);
  document.getElementById("toasts").append(el);
  setTimeout(() => el.remove(), isError ? 7000 : 3500);
}

// --- API ------------------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function errorText(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail.map((e) => `${(e.loc || []).filter((p) => p !== "body").join(" › ") || "input"}: ${e.msg}`).join("; ");
  }
  return "Unexpected error";
}

async function api(method, path, { body, query } = {}) {
  const url = new URL(path, location.origin);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, value);
  }
  const headers = { Authorization: `Bearer ${sessionStorage.getItem(TOKEN_KEY) || ""}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "Cannot reach the Secentic server");
  }
  if (response.status === 204) return null;
  let data = null;
  try { data = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const error = new ApiError(response.status, errorText(data && data.detail) || `HTTP ${response.status}`);
    if (response.status === 401 && path !== "/agents") { signOut("Your admin token was refused; sign in again."); }
    throw error;
  }
  return data;
}

/** Run an action, report the outcome, and refresh the current page. */
async function act(promise, success) {
  try {
    const result = await promise;
    if (success) toast(success);
    await render();
    return result;
  } catch (error) {
    toast(error.message, true);
    throw error;
  }
}

async function loadAgents() {
  state.agents = await api("GET", "/agents");
  state.agentNames = new Map(state.agents.map((a) => [a.id, a.name]));
  return state.agents;
}

async function loadTools() {
  state.tools = await api("GET", "/tools");
  return state.tools;
}

function agentLink(id) {
  const name = state.agentNames.get(id);
  return h("a", { href: `#/agents/${encodeURIComponent(id)}` }, name || short(id));
}

// --- Dialogs and form controls -------------------------------------------------------------

/** A modal form. `fields` builds the body; `submit(close)` runs on the primary button. */
function dialog({ title, subtitle, body, submitLabel = "Save", danger = false, submit }) {
  const error = h("p", { class: "small", style: "color: var(--deny); margin: 10px 0 0" });
  const primary = h("button", { class: danger ? "danger" : "primary", type: "button" }, submitLabel);
  const cancel = h("button", { type: "button", class: "ghost" }, "Cancel");
  const el = h("dialog", {},
    h("div", { class: "dialog-head" }, h("h2", {}, title), subtitle ? h("p", {}, subtitle) : null),
    h("div", { class: "dialog-body" }, body, error),
    h("div", { class: "dialog-foot" }, cancel, primary));
  const close = () => { el.close(); el.remove(); };
  cancel.addEventListener("click", close);
  el.addEventListener("cancel", close);
  primary.addEventListener("click", async () => {
    primary.disabled = true;
    error.textContent = "";
    try {
      await submit(close);
    } catch (e) {
      error.textContent = e.message;
    } finally {
      primary.disabled = false;
    }
  });
  document.body.append(el);
  el.showModal();
  const first = el.querySelector("input, select, textarea");
  if (first) first.focus();
  return el;
}

function confirmDialog(title, message, label, run) {
  dialog({ title, body: h("p", {}, message), submitLabel: label, danger: true,
    submit: async (close) => { await run(); close(); } });
}

function field(label, control, hint) {
  return h("label", { class: "field" }, h("span", {}, label, hint ? h("span", { class: "hint" }, ` — ${hint}`) : null), control);
}

function input(attrs) { return h("input", { type: "text", ...attrs }); }

function select(options, value) {
  return h("select", {}, options.map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
}

/** A list input: type a value and press Enter or comma. `.values()` returns the list. */
function chipInput(initial = [], placeholder = "type and press Enter") {
  const values = [...initial];
  const box = h("div", { class: "chip-input" });
  const text = h("input", { type: "text", placeholder });
  const draw = () => {
    clear(box);
    values.forEach((v, i) => box.append(h("span", { class: "chip" }, v,
      h("button", { type: "button", "aria-label": `Remove ${v}`, onclick: () => { values.splice(i, 1); draw(); text.focus(); } }, "×"))));
    box.append(text);
  };
  const commit = () => {
    for (const part of text.value.split(",")) {
      const v = part.trim();
      if (v && !values.includes(v)) values.push(v);
    }
    text.value = "";
    draw();
    text.focus();
  };
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); }
    else if (e.key === "Backspace" && !text.value && values.length) { values.pop(); draw(); text.focus(); }
  });
  text.addEventListener("blur", () => { if (text.value.trim()) commit(); });
  text.addEventListener("input", () => { if (text.value.includes(",")) commit(); });  // pasted or typed lists
  draw();
  box.values = () => { if (text.value.trim()) commit(); return [...values]; };
  return box;
}

function segmented(options, current, onchange) {
  return h("div", { class: "seg", role: "group" }, options.map(([value, label]) =>
    h("button", { type: "button", class: value === current ? "on" : "", onclick: () => onchange(value) }, label)));
}

function tabs(names, current, onchange) {
  return h("div", { class: "tabs", role: "tablist" }, names.map(([value, label]) =>
    h("button", { type: "button", role: "tab", class: value === current ? "on" : "", onclick: () => onchange(value) }, label)));
}

function decisionCard(result) {
  const title = { allow: "Allowed", require_approval: "Needs a person's approval", deny: "Denied" }[result.decision];
  return h("div", { class: "decision" },
    h("div", { class: `decision-head ${result.decision}` }, title,
      h("span", { class: "small muted", style: "margin-left:auto; font-weight:500" },
        result.policy_version !== undefined ? `policy v${result.policy_version}` : "")),
    h("ol", {}, (result.reasons || [result.reason]).map((r) => h("li", {}, r))));
}

// --- Sign-in --------------------------------------------------------------------------------

function signOut(message) {
  sessionStorage.removeItem(TOKEN_KEY);
  showLogin(message);
}

function showLogin(message) {
  const token = h("input", { type: "password", autocomplete: "current-password", placeholder: "SECENTIC_ADMIN_TOKEN" });
  const error = h("p", { class: "small", style: "color: var(--deny); margin: 0" }, message || "");
  const button = h("button", { class: "primary", type: "submit" }, "Sign in");
  const form = h("form", { class: "form", onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    sessionStorage.setItem(TOKEN_KEY, token.value.trim());
    try {
      await api("GET", "/agents");
      location.hash = location.hash && location.hash !== "#/" ? location.hash : "#/overview";
      await render();
    } catch (err) {
      sessionStorage.removeItem(TOKEN_KEY);
      error.textContent = err.status === 401 ? "That token is not the server's admin token." : err.message;
    } finally {
      button.disabled = false;
    }
  } }, field("Admin token", token, "from SECENTIC_ADMIN_TOKEN in .env"), error, button);
  clear(document.getElementById("app")).append(h("div", { class: "login" }, card(
    h("div", { class: "login-head" },
      h("div", { class: "brand", style: "padding:0" }, h("div", { class: "brand-mark" }, "S"),
        h("div", {}, h("div", { class: "brand-name" }, "Secentic"), h("div", { class: "brand-sub" }, "AI agent security control plane"))),
      h("p", { class: "muted", style: "margin:0" },
        "Administrator console. The token stays in this browser tab only and is sent to this server with each request.")),
    h("div", { class: "card-body" }, form))));
  token.focus();
}

// --- Shell ----------------------------------------------------------------------------------

const PAGES = [
  ["overview", "Overview", ""],
  ["agents", "Agents", "M1 · M2 · M3"],
  ["tools", "Tools", "M4"],
  ["policy", "Policy", "M6"],
  ["gateway", "Gateway", "M5"],
];

function shell(active, pendingCount, content) {
  return h("div", { class: "shell" },
    h("aside", { class: "sidebar" },
      h("div", { class: "brand" }, h("div", { class: "brand-mark" }, "S"),
        h("div", {}, h("div", { class: "brand-name" }, "Secentic"), h("div", { class: "brand-sub" }, "Control plane"))),
      h("nav", { class: "nav" }, PAGES.map(([id, label, module]) =>
        h("a", { href: `#/${id}`, class: id === active ? "active" : "" }, label,
          id === "agents" && pendingCount ? h("span", { class: "count", title: "waiting for review" }, pendingCount) : null,
          module && !(id === "agents" && pendingCount) ? h("span", { class: "nav-module" }, module) : null))),
      h("div", { class: "sidebar-foot" },
        h("a", { href: "/docs", target: "_blank", rel: "noopener", class: "small" }, "API reference ↗"),
        h("button", { class: "small", onclick: () => signOut("Signed out.") }, "Sign out"))),
    h("main", { class: "main" }, content));
}

function pageHead(title, description, ...actions) {
  return h("div", { class: "page-head" }, h("div", {}, h("h1", {}, title), description ? h("p", {}, description) : null),
    actions.length ? h("div", { class: "row" }, actions) : null);
}

let rendering = 0;
let renderedHash = null;
async function render() {
  if (!sessionStorage.getItem(TOKEN_KEY)) { showLogin(); return; }
  const ticket = ++rendering;
  const [page, ...rest] = (location.hash.replace(/^#\/?/, "") || "overview").split("/").map(decodeURIComponent);
  let content;
  try {
    await loadAgents();
    const views = { overview: overviewPage, agents: rest[0] ? agentPage : agentsPage, tools: rest[0] ? toolPage : toolsPage,
      policy: policyPage, gateway: gatewayPage };
    content = await (views[page] || overviewPage)(...rest);
  } catch (error) {
    if (error.status === 401) return;
    content = card(cardHead("Something went wrong"), h("div", { class: "card-body" }, error.message,
      error.status === 503 ? h("p", { class: "muted" }, "Check that SECENTIC_ADMIN_TOKEN is set on the server and that the database is reachable.") : null));
  }
  if (ticket !== rendering) return;  // a newer navigation finished first
  const pending = state.agents.filter((a) => a.status === "pending_review").length;
  const app = document.getElementById("app");
  const scroll = renderedHash === location.hash ? window.scrollY : 0;  // keep the place when refreshing a page
  renderedHash = location.hash;
  clear(app).append(shell(PAGES.some(([id]) => id === page) ? page : "overview", pending, content));
  window.scrollTo(0, scroll);
}

// --- Overview -------------------------------------------------------------------------------

async function overviewPage() {
  const [tools, decisions, policy] = await Promise.all([loadTools(), api("GET", "/gateway/decisions", { query: { limit: 500 } }),
    api("GET", "/policy")]);
  const agents = state.agents;
  const count = (list, key, value) => list.filter((x) => x[key] === value).length;
  const pending = agents.filter((a) => a.status === "pending_review");
  const unreviewed = tools.filter((t) => t.trust_state === "unknown" || t.trust_state === "suspicious");

  const stat = (label, value, ...sub) => card(h("div", { class: "stat" }, h("div", { class: "stat-label" }, label),
    h("div", { class: "stat-value" }, value), h("div", { class: "stat-sub" }, sub)));

  const attention = [];
  for (const agent of pending) {
    attention.push(h("tr", {},
      h("td", {}, badge("pending_review", "agent")),
      h("td", {}, h("b", {}, agent.name), h("div", { class: "small muted" }, `${agent.environment} · claims owner ${agent.owner || "—"} · registered ${ago(agent.first_seen)}`)),
      h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
        h("button", { class: "small", onclick: () => { location.hash = `#/agents/${agent.id}`; } }, "Review"),
        h("button", { class: "small ok", onclick: () => approveDialog(agent) }, "Approve")))));
  }
  for (const tool of unreviewed) {
    attention.push(h("tr", {},
      h("td", {}, badge(tool.trust_state, "tool")),
      h("td", {}, h("b", {}, tool.name), h("div", { class: "small muted" }, tool.trust_reason || "Not reviewed yet: its use needs approval")),
      h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
        h("button", { class: "small", onclick: () => { location.hash = `#/tools/${tool.name}`; } }, "Review")))));
  }

  return h("div", { class: "stack" },
    pageHead("Overview", "What your agents are, what they may do, and what the gateway decided."),
    h("div", { class: "grid cols-4" },
      stat("Agents", agents.length, badge("active", `${count(agents, "status", "active")} active`),
        pending.length ? badge("pending_review", `${pending.length} to review`) : null,
        count(agents, "status", "disabled") ? badge("disabled", `${count(agents, "status", "disabled")} disabled`) : null),
      stat("Tools & MCP servers", tools.length, badge("trusted", `${count(tools, "trust_state", "trusted")} trusted`),
        unreviewed.length ? badge("unknown", `${unreviewed.length} unreviewed`) : null,
        count(tools, "trust_state", "blocked") ? badge("blocked", `${count(tools, "trust_state", "blocked")} blocked`) : null),
      stat("Gateway decisions", decisions.length === 500 ? "500+" : decisions.length,
        badge("allow", `${count(decisions, "decision", "allow")} allowed`),
        badge("require_approval", `${count(decisions, "decision", "require_approval")} approval`),
        badge("deny", `${count(decisions, "decision", "deny")} denied`)),
      stat("Policy in force", `v${policy.version}`, h("span", { class: "small muted" },
        `${policy.rules.length} rule${policy.rules.length === 1 ? "" : "s"} · ${policy.comment}`))),
    card(cardHead("Needs your attention", "Self-registered agents wait for approval; unreviewed tools need a review before agents can use them freely."),
      attention.length ? h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, attention))) : empty("Nothing waiting. Every agent is reviewed and every tool is trusted or blocked.")),
    card(cardHead("How the gateway decides", "Every action an agent wants to take goes through these checks, in this order. The first failure denies it."),
      h("div", { class: "card-body" }, h("div", { class: "pipeline" }, [
        ["Agent is active", "M1 · approved, not disabled"],
        ["Identity verified", "M2 · signed request, fresh nonce"],
        ["Tool assigned", "M4 · given to this agent"],
        ["Tool not blocked", "M4 · trust review"],
        ["Tool can do it", "M4 · capability and resources"],
        ["Delegated by a person", "M3 · action, resource, time window"],
        ["Tool trusted", "M4 · otherwise needs approval"],
        ["Policy rules", "M6 · deny or require approval"],
      ].map(([title, sub], i) => h("div", { class: "step" }, h("span", { class: "num" }, `STEP ${i + 1}`), h("b", {}, title), h("span", {}, sub)))))),
    card(cardHead("Recent decisions", null, h("a", { href: "#/gateway", class: "small" }, "All decisions →")),
      decisionsTable(decisions.slice(0, 8))));
}

/** The one reason that explains a decision best, for the table; every reason is a click away. */
function mainReason(d) {
  if (d.decision === "allow") return d.reasons.find((r) => r.startsWith("Allowed by delegation")) || d.reasons[d.reasons.length - 1];
  if (d.decision === "require_approval") return d.reasons.find((r) => r.includes("must approve") || r.startsWith("Policy rule")) || d.reasons[d.reasons.length - 1];
  return d.reasons.find((r) => r.startsWith("Policy rule") && r.includes("(deny)")) || d.reasons[d.reasons.length - 1];
}

function decisionsTable(decisions) {
  if (!decisions.length) return empty("No decisions yet. They appear here when agents ask the gateway before acting.");
  return h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Decision", "Agent", "Request", "Why", "When"].map((t) => h("th", {}, t)))),
    h("tbody", {}, decisions.map((d) => {
      const reasons = h("ol", { class: "reasons", hidden: true }, d.reasons.map((r) => h("li", {}, r)));
      const row = h("tr", { class: "clickable", title: "Show every reason", onclick: () => { reasons.hidden = !reasons.hidden; } },
        h("td", {}, badge(d.decision)),
        h("td", {}, agentLink(d.agent_id)),
        h("td", {}, h("span", { class: "mono" }, `${d.tool} · ${d.action}`), h("div", { class: "small muted mono" }, d.resource)),
        h("td", {}, h("div", { class: "small" }, mainReason(d)), reasons),
        h("td", { class: "small muted", title: when(d.decided_at) }, ago(d.decided_at)));
      return row;
    }))));
}

// --- Agents ---------------------------------------------------------------------------------

const agentFilter = { status: "", search: "" };

async function agentsPage() {
  const list = state.agents
    .filter((a) => !agentFilter.status || a.status === agentFilter.status)
    .filter((a) => !agentFilter.search || `${a.name} ${a.owner || ""} ${a.environment}`.toLowerCase().includes(agentFilter.search.toLowerCase()));
  const search = h("input", { type: "search", class: "search", placeholder: "Search name, owner, environment", value: agentFilter.search });
  search.addEventListener("input", () => {
    agentFilter.search = search.value;
    const position = search.selectionStart;
    render().then(() => { const s = document.querySelector("input.search"); if (s) { s.focus(); s.setSelectionRange(position, position); } });
  });
  const statuses = [["", "All"], ["pending_review", "Pending review"], ["active", "Active"], ["inactive", "Inactive"], ["disabled", "Disabled"]];
  return h("div", { class: "stack" },
    pageHead("Agents", "The inventory of AI agents (M1), their cryptographic identities (M2) and the authority people delegated to them (M3).",
      h("button", { class: "primary", onclick: onboardDialog }, "+ Onboard agent")),
    card(h("div", { class: "card-head" },
      segmented(statuses, agentFilter.status, (v) => { agentFilter.status = v; render(); }), search),
      list.length ? h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Agent", "Status", "Owner", "Identity", "Source", "Last seen"].map((t) => h("th", {}, t)))),
        h("tbody", {}, list.map((a) => h("tr", { class: "clickable", onclick: () => { location.hash = `#/agents/${a.id}`; } },
          h("td", {}, h("b", {}, a.name), h("div", { class: "small muted" }, a.environment)),
          h("td", {}, badge(a.status)),
          h("td", {}, a.owner || h("span", { class: "muted" }, "—"), a.status === "pending_review" && a.owner ? h("div", { class: "small muted" }, "claimed") : null),
          h("td", {}, a.active_key_id ? h("span", { class: "mono small", title: a.active_key_id }, "🔑 " + a.active_key_id.slice(0, 12) + "…") : h("span", { class: "muted small" }, "no key")),
          h("td", { class: "small" }, a.registration_source),
          h("td", { class: "small muted", title: when(a.last_seen) }, ago(a.last_seen)))))))
        : empty(state.agents.length ? "No agent matches this filter." : "No agents yet. Agents register themselves with the SDK, or you can onboard one.")));
}

function onboardDialog() {
  const name = input({ placeholder: "billing-bot" });
  const owner = input({ placeholder: "the person responsible" });
  const environment = input({ value: "development" });
  dialog({
    title: "Onboard an agent", subtitle: "Creates an approved agent. Bind its public key afterwards on its Keys tab.",
    body: h("div", { class: "form" }, field("Name", name), field("Owner", owner), field("Environment", environment, "e.g. prod, staging")),
    submitLabel: "Onboard",
    submit: async (close) => {
      const agent = await api("POST", "/agents", { body: { name: name.value.trim(), owner: owner.value.trim(), environment: environment.value.trim() } });
      close();
      toast(`Onboarded ${agent.name}`);
      location.hash = `#/agents/${agent.id}`;
    },
  });
}

function approveDialog(agent) {
  const owner = input({ value: agent.owner || "", placeholder: "the person responsible" });
  dialog({
    title: `Approve ${agent.name}`,
    subtitle: `It registered itself from ${agent.registration_source} in ${agent.environment}. Approving makes it active and confirms its owner.`,
    body: h("div", { class: "form" }, field("Confirmed owner", owner, "the agent's own claim is only a suggestion")),
    submitLabel: "Approve",
    submit: async (close) => {
      await api("POST", `/agents/${agent.id}/approve`, { query: { owner: owner.value.trim() } });
      close();
      toast(`${agent.name} approved`);
      await render();
    },
  });
}

const agentTab = { id: null, tab: "overview" };

async function agentPage(id) {
  if (agentTab.id !== id) { agentTab.id = id; agentTab.tab = "overview"; }
  const agent = await api("GET", `/agents/${encodeURIComponent(id)}`);
  const pending = agent.status === "pending_review";

  const actions = [];
  if (pending) {
    actions.push(h("button", { class: "ok", onclick: () => approveDialog(agent) }, "Approve"),
      h("button", { class: "danger", onclick: () => confirmDialog(`Reject ${agent.name}?`,
        "The registration is deleted and its key retired for good: it can never be enrolled again.", "Reject registration",
        async () => { await api("DELETE", `/agents/${agent.id}`); toast(`${agent.name} rejected`); location.hash = "#/agents"; }) }, "Reject"));
  } else {
    const status = select([["active", "Active"], ["inactive", "Inactive"], ["disabled", "Disabled"]], agent.status);
    status.style.width = "auto";
    status.addEventListener("change", () => act(api("POST", `/agents/${agent.id}/status`, { body: { status: status.value } }),
      `${agent.name} is now ${status.value}`));
    actions.push(h("label", { class: "row small muted" }, "Status", status));
  }

  const views = {
    overview: () => agentOverview(agent),
    keys: () => agentKeys(agent),
    delegations: () => agentDelegations(agent),
    tools: () => agentTools(agent),
    test: () => agentTest(agent),
    decisions: async () => card(cardHead("Decisions for this agent"),
      decisionsTable(await api("GET", "/gateway/decisions", { query: { agent_id: agent.id, limit: 100 } }))),
  };
  const tabNames = [["overview", "Overview"], ["keys", "Keys"], ["delegations", "Delegations"], ["tools", "Tools"],
    ["test", "Test access"], ["decisions", "Decisions"]];

  return h("div", { class: "stack" },
    h("a", { href: "#/agents", class: "small" }, "← All agents"),
    pageHead(agent.name, null, ...actions),
    h("div", { class: "row" }, badge(agent.status), h("span", { class: "muted" }, `${agent.environment} · owner ${agent.owner || "—"} · last seen ${ago(agent.last_seen)}`)),
    pending ? h("div", { class: "banner" }, "This agent registered itself and is waiting for review. Until it is approved it cannot authenticate, receive authority or use tools.") : null,
    h("div", {}, tabs(tabNames, agentTab.tab, (t) => { agentTab.tab = t; render(); }), await views[agentTab.tab]()));
}

function agentOverview(agent) {
  return card(cardHead("Inventory record", "From M1. Name and environment identify the agent; the owner is the person responsible.",
    agent.status !== "pending_review" ? h("button", { class: "small", onclick: () => ownerDialog(agent) }, "Change owner") : null),
  h("div", { class: "card-body" }, h("dl", { class: "facts" },
    h("dt", {}, "Agent ID"), h("dd", { class: "mono" }, agent.id),
    h("dt", {}, "Name"), h("dd", {}, agent.name),
    h("dt", {}, "Environment"), h("dd", {}, agent.environment),
    h("dt", {}, "Owner"), h("dd", {}, agent.owner || "—", agent.status === "pending_review" ? h("span", { class: "muted" }, " (claimed, not confirmed)") : null),
    h("dt", {}, "Status"), h("dd", {}, badge(agent.status)),
    h("dt", {}, "Registered via"), h("dd", {}, agent.registration_source),
    h("dt", {}, "Active key"), h("dd", { class: "mono" }, agent.active_key_id || "none"),
    h("dt", {}, "First seen"), h("dd", {}, when(agent.first_seen)),
    h("dt", {}, "Last seen"), h("dd", {}, `${when(agent.last_seen)} (${ago(agent.last_seen)})`))));
}

function ownerDialog(agent) {
  const owner = input({ value: agent.owner || "" });
  dialog({ title: "Change owner", body: h("div", { class: "form" }, field("Owner", owner)), submit: async (close) => {
    await api("PUT", `/agents/${agent.id}/owner`, { body: { owner: owner.value.trim() } });
    close(); toast("Owner changed"); await render();
  } });
}

async function agentKeys(agent) {
  const keys = await api("GET", `/agents/${agent.id}/keys`);
  return card(cardHead("Cryptographic identity", "Ed25519 public keys (M2). The private key never leaves the agent; agents rotate keys themselves.",
    !agent.active_key_id && agent.status !== "pending_review" ? h("button", { class: "small primary", onclick: () => bindKeyDialog(agent) }, "+ Bind a public key") : null),
  keys.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Key ID", "Status", "Created", "Ended", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, keys.slice().reverse().map((k) => h("tr", {},
      h("td", { class: "mono small", title: k.public_key }, k.key_id.slice(0, 24) + "…"),
      h("td", {}, badge(k.status), k.revocation_reason ? h("div", { class: "small muted" }, k.revocation_reason) : null),
      h("td", { class: "small" }, when(k.created_at)),
      h("td", { class: "small" }, when(k.revoked_at || k.rotated_at)),
      h("td", {}, k.status === "active" ? h("button", { class: "small danger", onclick: () => revokeKeyDialog(agent, k) }, "Revoke") : null))))))
    : empty("No keys. Without a key the agent cannot authenticate to the gateway."));
}

function bindKeyDialog(agent) {
  const key = input({ placeholder: "base64 of the raw 32-byte Ed25519 public key", class: "mono" });
  dialog({ title: "Bind a public key", subtitle: "Use the public key the agent's operator gave you out of band.",
    body: h("div", { class: "form" }, field("Public key", key)), submitLabel: "Bind key",
    submit: async (close) => {
      await api("POST", `/agents/${agent.id}/keys`, { body: { public_key: key.value.trim() } });
      close(); toast("Key bound"); await render();
    } });
}

function revokeKeyDialog(agent, key) {
  const reason = input({ placeholder: "e.g. key leaked in a log file" });
  dialog({ title: "Revoke this key?", subtitle: "It stops working immediately and can never be bound again. The agent needs a new key to work.",
    body: h("div", { class: "form" }, field("Reason", reason, "optional")), submitLabel: "Revoke key", danger: true,
    submit: async (close) => {
      await api("POST", `/agents/${agent.id}/keys/${key.key_id}/revoke`, { body: reason.value.trim() ? { reason: reason.value.trim() } : undefined });
      close(); toast("Key revoked"); await render();
    } });
}

async function agentDelegations(agent) {
  const delegations = await api("GET", `/agents/${agent.id}/delegations`);
  const order = { active: 0, scheduled: 1, expired: 2, revoked: 3 };
  delegations.sort((a, b) => order[a.state] - order[b.state] || b.created_at.localeCompare(a.created_at));
  return card(cardHead("Delegated authority", "An agent holds no authority of its own (M3). A person grants exact actions on specific resources, for a task, for a limited time.",
    agent.status !== "pending_review" ? h("button", { class: "small primary", onclick: () => delegationDialog(agent) }, "+ Delegate authority") : null),
  delegations.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Task", "May do", "On", "State", "Window", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, delegations.map((d) => h("tr", {},
      h("td", {}, h("b", {}, d.task), h("div", { class: "small muted" }, `delegated by ${d.delegator}`)),
      h("td", {}, chips(d.actions)),
      h("td", {}, chips(d.resources)),
      h("td", {}, badge(d.state), d.revocation_reason ? h("div", { class: "small muted" }, d.revocation_reason) : null),
      h("td", { class: "small" }, when(d.starts_at), h("div", { class: "muted" }, d.state === "active" ? `ends in ${until(d.expires_at)}` : `to ${when(d.expires_at)}`)),
      h("td", {}, d.state === "active" || d.state === "scheduled"
        ? h("button", { class: "small danger", onclick: () => revokeDelegationDialog(agent, d) }, "Revoke") : null))))))
    : empty(agent.status === "pending_review" ? "Approve the agent before delegating authority to it." : "Nothing delegated. Every action this agent asks for is denied."));
}

function delegationDialog(agent) {
  const delegator = input({ placeholder: "the person whose authority this is" });
  const task = input({ placeholder: "Prepare the monthly sales report" });
  const actions = chipInput([], "read, crm:update …");
  const resources = chipInput([], "crm:accounts/*, crm:reports/2026-09 …");
  const durations = [["1h", "1 hour", 1 / 24], ["1d", "1 day", 1], ["7d", "7 days", 7], ["30d", "30 days", 30]];
  let days = 7;
  const durationBox = h("div");
  const drawDurations = (current) => { clear(durationBox).append(segmented(durations.map(([v, l]) => [v, l]), current, (v) => {
    days = durations.find((d) => d[0] === v)[2]; drawDurations(v);
  })); };
  drawDurations("7d");
  dialog({
    title: `Delegate authority to ${agent.name}`,
    subtitle: "Name exact actions. Resources may end in /* or :* to cover a prefix; blanket grants such as * are refused.",
    body: h("div", { class: "form" }, field("Delegated by", delegator), field("Task", task, "what the authority is for"),
      field("Actions", actions, "exact names, no wildcards"), field("Resources", resources, "e.g. crm:accounts/*"),
      field("Valid for", durationBox, "starting now; at most 30 days")),
    submitLabel: "Delegate",
    submit: async (close) => {
      const expires = new Date(Date.now() + days * 86400000 - (days === 30 ? 60000 : 0)).toISOString();
      await api("POST", `/agents/${agent.id}/delegations`, { body: {
        delegator: delegator.value.trim(), task: task.value.trim(), actions: actions.values(), resources: resources.values(), expires_at: expires } });
      close(); toast("Authority delegated"); await render();
    },
  });
}

function revokeDelegationDialog(agent, delegation) {
  const reason = input({ placeholder: "e.g. task finished" });
  dialog({ title: "Revoke this delegation?", subtitle: `"${delegation.task}" stops granting authority immediately.`,
    body: h("div", { class: "form" }, field("Reason", reason, "optional")), submitLabel: "Revoke", danger: true,
    submit: async (close) => {
      await api("POST", `/agents/${agent.id}/delegations/${delegation.id}/revoke`, { body: reason.value.trim() ? { reason: reason.value.trim() } : undefined });
      close(); toast("Delegation revoked"); await render();
    } });
}

async function agentTools(agent) {
  const [assigned, all] = await Promise.all([api("GET", `/agents/${agent.id}/tools`), loadTools()]);
  const names = new Set(assigned.map((t) => t.name));
  const available = all.filter((t) => !names.has(t.name) && t.trust_state !== "blocked");
  const picker = select([["", available.length ? "Choose a tool…" : "No other tools to assign"], ...available.map((t) => [t.name, `${t.name} (${t.trust_state})`])], "");
  picker.style.width = "auto";
  const assign = h("button", { class: "small primary", disabled: !available.length, onclick: () => {
    if (!picker.value) return toast("Choose a tool first", true);
    act(api("PUT", `/agents/${agent.id}/tools/${picker.value}`), `${picker.value} assigned`);
  } }, "Assign");
  return card(cardHead("Tools this agent may use", "Without an assignment the gateway denies every call to a tool (M4).",
    agent.status !== "pending_review" ? h("div", { class: "row" }, picker, assign) : null),
  assigned.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Tool", "Trust", "Capabilities", "Works on", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, assigned.map((t) => h("tr", {},
      h("td", {}, h("a", { href: `#/tools/${encodeURIComponent(t.name)}` }, t.name), h("div", { class: "small muted" }, t.kind === "mcp_server" ? "MCP server" : "tool")),
      h("td", {}, badge(t.trust_state)),
      h("td", {}, chips(t.capabilities)),
      h("td", {}, chips(t.resources)),
      h("td", {}, h("button", { class: "small danger", onclick: () => act(api("DELETE", `/agents/${agent.id}/tools/${t.name}`), `${t.name} taken away`) }, "Remove")))))))
    : empty("No tools assigned."));
}

async function agentTest(agent) {
  const tools = await loadTools();
  const tool = select(tools.map((t) => [t.name, t.name]), tools[0] && tools[0].name);
  const action = input({ placeholder: "read" });
  const resource = input({ placeholder: "crm:accounts/42" });
  const at = h("input", { type: "datetime-local" });
  const result = h("div");
  const run = async (kind) => {
    const body = { action: action.value.trim(), resource: resource.value.trim() };
    if (at.value) body.at = new Date(at.value).toISOString();
    try {
      if (kind === "authority") {
        const check = await api("POST", `/agents/${agent.id}/check-authority`, { body });
        clear(result).append(decisionCard({ decision: check.allowed ? "allow" : "deny", reasons: [check.reason] }));
      } else {
        const decision = await api("POST", "/gateway/simulate", { body: { ...body, agent_id: agent.id, tool: tool.value } });
        clear(result).append(decisionCard(decision));
      }
    } catch (error) { clear(result).append(h("div", { class: "banner" }, error.message)); }
  };
  return h("div", { class: "grid cols-2" },
    card(cardHead("Ask “what if?”", "Dry runs: nothing is executed or recorded."),
      h("div", { class: "card-body form" },
        field("Tool", tool, "for the full gateway decision"), field("Action", action), field("Resource", resource),
        field("At", at, "optional; default now — past times use the delegations and policy in force then"),
        h("div", { class: "row" },
          h("button", { class: "primary", onclick: () => run("gateway") }, "Simulate gateway decision"),
          h("button", { onclick: () => run("authority") }, "Check delegation only")))),
    h("div", {}, result, h("p", { class: "small muted" },
      "The simulation runs the same eight checks as a real request (see Overview), with this agent's tools, delegations and the policy.")));
}

// --- Tools ----------------------------------------------------------------------------------

const toolFilter = { trust: "" };

async function toolsPage() {
  const tools = await loadTools();
  const list = tools.filter((t) => !toolFilter.trust || t.trust_state === toolFilter.trust);
  const users = new Map();
  await Promise.all(state.agents.filter((a) => a.status !== "pending_review").map(async (a) => {
    for (const t of await api("GET", `/agents/${a.id}/tools`)) users.set(t.name, (users.get(t.name) || 0) + 1);
  }));
  return h("div", { class: "stack" },
    pageHead("Tools & MCP servers", "The registry (M4): what each tool does, what it works on, and how far it is trusted. Changing a trusted tool's definition resets it to unknown (protection against MCP rug pulls).",
      h("button", { class: "primary", onclick: () => toolDialog() }, "+ Register tool")),
    card(h("div", { class: "card-head" }, segmented([["", "All"], ["trusted", "Trusted"], ["unknown", "Unknown"], ["suspicious", "Suspicious"], ["blocked", "Blocked"]],
      toolFilter.trust, (v) => { toolFilter.trust = v; render(); })),
    list.length ? h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Tool", "Trust", "Capabilities", "Works on", "Agents"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((t) => h("tr", { class: "clickable", onclick: () => { location.hash = `#/tools/${encodeURIComponent(t.name)}`; } },
        h("td", {}, h("b", {}, t.name), h("div", { class: "small muted" }, `${t.kind === "mcp_server" ? "MCP server" : "tool"} · ${t.provider} · v${t.version}`)),
        h("td", {}, badge(t.trust_state)),
        h("td", {}, chips(t.capabilities)),
        h("td", {}, chips(t.resources)),
        h("td", { class: "small" }, users.get(t.name) || 0))))))
      : empty(tools.length ? "No tool has this trust state." : "No tools registered yet.")));
}

function toolDialog(tool) {
  const editing = Boolean(tool);
  const name = input({ value: tool ? tool.name : "", placeholder: "crm", disabled: editing });
  const kind = select([["tool", "Tool"], ["mcp_server", "MCP server"]], tool ? tool.kind : "tool");
  const provider = input({ value: tool ? tool.provider : "", placeholder: "internal" });
  const endpoint = input({ value: tool ? tool.endpoint : "", placeholder: "https://crm.internal.example/api" });
  const version = input({ value: tool ? tool.version : "", placeholder: "1.0.0" });
  const capabilities = chipInput(tool ? tool.capabilities : [], "read, crm:update …");
  const resources = chipInput(tool ? tool.resources : [], "crm:* …");
  const description = input({ value: tool && tool.description ? tool.description : "", placeholder: "optional" });
  dialog({
    title: editing ? `Edit ${tool.name}` : "Register a tool or MCP server",
    subtitle: editing ? (tool.trust_state === "trusted" ? "Changing what a reviewer approved resets its trust to unknown until someone reviews it again." : null)
      : "New tools start as unknown: agents can use them only with a person's approval until you trust them.",
    body: h("div", { class: "form" },
      h("div", { class: "two" }, field("Name", name), field("Kind", kind)),
      h("div", { class: "two" }, field("Provider", provider), field("Version", version)),
      field("Endpoint", endpoint, "a URL, or how it is reached"),
      field("Capabilities", capabilities, "the actions it performs"),
      field("Works on", resources, "resource patterns, e.g. crm:*"),
      field("Description", description)),
    submitLabel: editing ? "Save definition" : "Register",
    submit: async (close) => {
      const body = { kind: kind.value, provider: provider.value.trim(), endpoint: endpoint.value.trim(), version: version.value.trim(),
        capabilities: capabilities.values(), resources: resources.values() };
      if (description.value.trim()) body.description = description.value.trim();
      if (editing) await api("PUT", `/tools/${tool.name}`, { body });
      else await api("POST", "/tools", { body: { name: name.value.trim(), ...body } });
      close();
      toast(editing ? "Definition saved" : "Tool registered");
      if (!editing) location.hash = `#/tools/${encodeURIComponent(name.value.trim())}`;
      else await render();
    },
  });
}

async function toolPage(name) {
  const tool = await api("GET", `/tools/${encodeURIComponent(name)}`);
  const trustDialog = (target, title, subtitle, danger) => {
    const reason = input({ placeholder: target === "trusted" ? "e.g. reviewed by the security team" : "why" });
    dialog({ title, subtitle, danger, submitLabel: title,
      body: h("div", { class: "form" }, field("Reason", reason, "recorded with the review"),
        target === "trusted" ? h("p", { class: "small muted" }, "You approve exactly this definition: ", h("span", { class: "mono" }, tool.definition_hash.slice(0, 16) + "…"),
          ". If it changed since you loaded this page, the review is refused.") : null),
      submit: async (close) => {
        const body = { trust_state: target, reason: reason.value.trim() || undefined };
        if (target === "trusted") body.reviewed_definition = tool.definition_hash;
        await api("POST", `/tools/${tool.name}/trust`, { body });
        close(); toast(`${tool.name} is now ${target}`); await render();
      } });
  };
  const reviews = [
    tool.trust_state !== "trusted" ? h("button", { class: "ok", onclick: () => trustDialog("trusted", "Trust", "Agents assigned this tool can then use it without approval, within their delegations.") }, "Trust") : null,
    tool.trust_state !== "suspicious" ? h("button", { onclick: () => trustDialog("suspicious", "Mark suspicious", "Every use needs a person's approval while you investigate.") }, "Mark suspicious") : null,
    tool.trust_state !== "unknown" ? h("button", { onclick: () => trustDialog("unknown", "Reset to unknown", "Every use needs approval until it is reviewed again.") }, "Reset to unknown") : null,
    tool.trust_state !== "blocked" ? h("button", { class: "danger", onclick: () => trustDialog("blocked", "Block", "Every call to it is denied, for every agent.", true) }, "Block") : null,
  ];
  const effect = {
    trusted: "Agents assigned this tool may use it within their delegations.",
    unknown: "Not reviewed (or changed since): every use needs a person's approval.",
    suspicious: "Under investigation: every use needs a person's approval.",
    blocked: "Every call is denied, and it cannot be assigned.",
  }[tool.trust_state];
  return h("div", { class: "stack" },
    h("a", { href: "#/tools", class: "small" }, "← All tools"),
    pageHead(tool.name, tool.description, h("button", { onclick: () => toolDialog(tool) }, "Edit definition")),
    h("div", { class: "grid cols-2" },
      card(cardHead("Trust", effect),
        h("div", { class: "card-body stack" },
          h("div", { class: "row" }, badge(tool.trust_state), h("span", { class: "muted small" }, `since ${when(tool.trust_changed_at)}`)),
          tool.trust_reason ? h("p", { style: "margin:0" }, tool.trust_reason) : null,
          h("div", { class: "row" }, reviews))),
      card(cardHead("Definition", "What a reviewer approves when trusting it."),
        h("div", { class: "card-body" }, h("dl", { class: "facts" },
          h("dt", {}, "Kind"), h("dd", {}, tool.kind === "mcp_server" ? "MCP server" : "Tool"),
          h("dt", {}, "Provider"), h("dd", {}, tool.provider),
          h("dt", {}, "Endpoint"), h("dd", { class: "mono" }, tool.endpoint),
          h("dt", {}, "Version"), h("dd", {}, tool.version),
          h("dt", {}, "Capabilities"), h("dd", {}, chips(tool.capabilities)),
          h("dt", {}, "Works on"), h("dd", {}, chips(tool.resources)),
          h("dt", {}, "Definition hash"), h("dd", { class: "mono small" }, tool.definition_hash),
          h("dt", {}, "Registered"), h("dd", {}, when(tool.created_at)),
          h("dt", {}, "Last changed"), h("dd", {}, when(tool.updated_at)))))));
}

// --- Policy ---------------------------------------------------------------------------------

const CONDITIONS = [
  ["agents", "Agents", "agent names"],
  ["environments", "Environments", "e.g. prod"],
  ["delegators", "Delegated by", "people whose delegation allows the request"],
  ["tools", "Tools", "tool names"],
  ["tool_trust", "Tool trust", "trusted, unknown, suspicious, blocked"],
  ["actions", "Actions", "exact, prefix ending in *, or *"],
  ["resources", "Resources", "exact, prefix ending in *, or *"],
];

const policyDraft = { base: null, rules: null };

function ruleSentence(rule) {
  const parts = CONDITIONS.filter(([key]) => rule.when && rule.when[key]).map(([key, label]) =>
    h("span", {}, `${label.toLowerCase()} `, chips(rule.when[key])));
  return h("p", { class: "rule-sentence" }, rule.effect === "deny" ? "Deny" : "Require approval", " ",
    parts.length ? ["when ", parts.flatMap((p, i) => (i ? [" and ", p] : [p]))] : "for every request");
}

async function policyPage() {
  const [policy, versions] = await Promise.all([api("GET", "/policy"), api("GET", "/policy/versions")]);
  if (policyDraft.base !== policy.version) { policyDraft.base = policy.version; policyDraft.rules = null; }
  const rules = policyDraft.rules || policy.rules;
  const dirty = policyDraft.rules !== null;
  const setRules = (next) => { policyDraft.rules = next; render(); };

  return h("div", { class: "stack" },
    pageHead("Policy", "Guardrails on top of delegations (M6). Rules can only deny or require approval; nothing here can allow what a person did not delegate. The most restrictive matching rule wins.",
      h("button", { class: "primary", onclick: () => ruleDialog(null, rules, setRules) }, "+ Add rule")),
    dirty ? h("div", { class: "banner" }, `Unsaved changes to version ${policy.version}. They take effect only when saved as a new version.`,
      h("div", { class: "row" }, h("button", { class: "small", onclick: () => setRules(null) }, "Discard"),
        h("button", { class: "small primary", onclick: () => savePolicyDialog(rules) }, "Save as new version"))) : null,
    card(cardHead(`Rules ${dirty ? "(draft)" : `in version ${policy.version}`}`, dirty ? null : policy.comment),
      rules.length ? h("div", {}, rules.map((rule, index) => h("div", { class: "rule" },
        badge(rule.effect === "deny" ? "deny" : "require_approval", rule.effect === "deny" ? "deny" : "approval"),
        h("div", {}, h("b", {}, rule.description), h("div", { class: "small muted mono" }, rule.id), ruleSentence(rule)),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => ruleDialog(index, rules, setRules) }, "Edit"),
          h("button", { class: "small danger", onclick: () => setRules(rules.filter((_, i) => i !== index)) }, "Delete")))))
        : empty("No rules: every action a person delegated is allowed (tool trust still applies).")),
    card(cardHead("Version history", "Every save is a new version; history is never rewritten. Restoring saves an old version's rules as a new one."),
      versions.length ? h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Version", "Comment", "Rules", "Saved", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, versions.map((v) => h("tr", {},
          h("td", {}, h("b", {}, `v${v.version}`), v.version === policy.version ? h("span", { class: "small muted" }, " · in force") : null),
          h("td", {}, v.comment), h("td", {}, v.rule_count), h("td", { class: "small" }, when(v.created_at)),
          h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
            h("button", { class: "small", onclick: () => viewVersion(v.version) }, "View"),
            v.version !== policy.version ? h("button", { class: "small", onclick: () => restoreDialog(v.version) }, "Restore") : null)))))))
        : empty("No policy saved yet (version 0).")));
}

function ruleDialog(index, rules, setRules) {
  const rule = index === null ? { id: "", description: "", effect: "require_approval", when: {} } : rules[index];
  const id = input({ value: rule.id, placeholder: "crm-updates-need-approval", class: "mono" });
  const description = input({ value: rule.description, placeholder: "Changes to customer records need a person" });
  const effect = select([["require_approval", "Require a person's approval"], ["deny", "Deny"]], rule.effect);
  const conditions = Object.fromEntries(CONDITIONS.map(([key, , hint]) => [key, chipInput((rule.when || {})[key] || [], hint)]));
  dialog({
    title: index === null ? "Add a rule" : "Edit rule",
    subtitle: "The rule applies when every condition you fill in matches. Leave a condition empty to match anything.",
    body: h("div", { class: "form" },
      h("div", { class: "two" }, field("Rule ID", id, "lowercase, digits, -"), field("Effect", effect)),
      field("Why (shown in every decision it affects)", description),
      CONDITIONS.map(([key, label]) => field(label, conditions[key]))),
    submitLabel: index === null ? "Add to draft" : "Update draft",
    submit: async (close) => {
      const when = {};
      for (const [key] of CONDITIONS) { const values = conditions[key].values(); if (values.length) when[key] = values; }
      const next = { id: id.value.trim(), description: description.value.trim(), effect: effect.value, when };
      if (!next.id || !next.description) throw new Error("A rule needs an ID and a description");
      if (rules.some((r, i) => r.id === next.id && i !== index)) throw new Error("Another rule already has this ID");
      const updated = [...rules];
      if (index === null) updated.push(next); else updated[index] = next;
      close();
      setRules(updated);
    },
  });
}

function savePolicyDialog(rules) {
  const comment = input({ placeholder: "why the policy changed" });
  dialog({ title: "Save as a new version", subtitle: "It is in force immediately. Every decision records the version it used.",
    body: h("div", { class: "form" }, field("Comment", comment)), submitLabel: "Save and enforce",
    submit: async (close) => {
      const saved = await api("PUT", "/policy", { body: { rules, comment: comment.value.trim() } });
      policyDraft.rules = null;
      close(); toast(`Policy version ${saved.version} is in force`); await render();
    } });
}

async function viewVersion(version) {
  try {
    const saved = await api("GET", `/policy/versions/${version}`);
    const body = h("div", { class: "stack" }, h("p", { class: "muted", style: "margin:0" }, saved.comment),
      saved.rules.length ? saved.rules.map((rule) => h("div", {}, badge(rule.effect === "deny" ? "deny" : "require_approval", rule.effect === "deny" ? "deny" : "approval"),
        " ", h("b", {}, rule.description), ruleSentence(rule))) : h("p", {}, "No rules."));
    dialog({ title: `Policy version ${version}`, body, submitLabel: "Close", submit: async (close) => close() });
  } catch (error) { toast(error.message, true); }
}

function restoreDialog(version) {
  const comment = input({ value: `Restored version ${version}` });
  dialog({ title: `Restore version ${version}?`, subtitle: "Its rules are saved as a new version and take effect immediately.",
    body: h("div", { class: "form" }, field("Comment", comment)), submitLabel: "Restore",
    submit: async (close) => {
      const saved = await api("POST", `/policy/versions/${version}/restore`, { body: { comment: comment.value.trim() || undefined } });
      policyDraft.rules = null;
      close(); toast(`Version ${version} restored as version ${saved.version}`); await render();
    } });
}

// --- Gateway --------------------------------------------------------------------------------

const decisionFilter = { decision: "", agent: "", limit: 100 };
const simulation = { result: null };

async function gatewayPage() {
  const [decisions, tools] = await Promise.all([
    api("GET", "/gateway/decisions", { query: { decision: decisionFilter.decision, agent_id: decisionFilter.agent, limit: decisionFilter.limit } }),
    loadTools()]);
  const active = state.agents.filter((a) => a.status !== "pending_review");
  const agentPick = select([["", "All agents"], ...state.agents.map((a) => [a.id, `${a.name} (${a.environment})`])], decisionFilter.agent);
  agentPick.style.width = "auto";
  agentPick.addEventListener("change", () => { decisionFilter.agent = agentPick.value; render(); });

  const simAgent = select(active.map((a) => [a.id, `${a.name} (${a.environment})`]), active[0] && active[0].id);
  const simTool = select(tools.map((t) => [t.name, t.name]), tools[0] && tools[0].name);
  const action = input({ placeholder: "read" });
  const resource = input({ placeholder: "crm:accounts/42" });
  const result = h("div", {}, simulation.result ? decisionCard(simulation.result) : null);
  const simulate = async () => {
    try {
      simulation.result = await api("POST", "/gateway/simulate", { body: { agent_id: simAgent.value, tool: simTool.value,
        action: action.value.trim(), resource: resource.value.trim() } });
      clear(result).append(decisionCard(simulation.result));
    } catch (error) { clear(result).append(h("div", { class: "banner" }, error.message)); }
  };

  return h("div", { class: "stack" },
    pageHead("Gateway", "Agents ask the gateway (M5) before every consequential action and proceed only on allow. Every decision is recorded with all its reasons."),
    h("div", { class: "grid cols-2" },
      card(cardHead("Simulate a request", "The decision the gateway would make right now. Nothing is executed or recorded."),
        h("div", { class: "card-body form" },
          h("div", { class: "two" }, field("Agent", simAgent), field("Tool", simTool)),
          h("div", { class: "two" }, field("Action", action), field("Resource", resource)),
          h("div", {}, h("button", { class: "primary", disabled: !active.length || !tools.length, onclick: simulate }, "Simulate")))),
      h("div", {}, result)),
    card(h("div", { class: "card-head" },
      segmented([["", "All"], ["allow", "Allowed"], ["require_approval", "Approval"], ["deny", "Denied"]], decisionFilter.decision,
        (v) => { decisionFilter.decision = v; render(); }),
      h("div", { class: "row" }, agentPick, h("button", { class: "small", onclick: () => render() }, "↻ Refresh"))),
    decisionsTable(decisions)));
}

// --- Start ----------------------------------------------------------------------------------

window.addEventListener("hashchange", () => render());
document.addEventListener("DOMContentLoaded", () => render());
