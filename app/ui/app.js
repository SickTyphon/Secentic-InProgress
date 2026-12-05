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
const state = { agents: [], tools: [], agentNames: new Map(), actor: null };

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

function badge(value, text) { return h("span", { class: `badge ${value}`, title: String(value) }, text || label(value)); }
/** Chips for a list; with `format`, each shows a friendly label and keeps the exact value as its tooltip. */
function chips(values, format) {
  return (values || []).map((v) => h("span", { class: "chip", title: format ? v : null }, format ? format(v) : v));
}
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

// --- Plain-English labels -------------------------------------------------------------------
// The API speaks in exact identifiers (crm:update, crm:accounts/42, require_approval). The console
// shows them in plain words; the exact value is always the element's tooltip.

const LABELS = {
  allow: "Allowed", deny: "Denied", require_approval: "Needs approval",
  pending_review: "Waiting for review", active: "Active", inactive: "Inactive", disabled: "Disabled",
  trusted: "Trusted", unknown: "Not reviewed", suspicious: "Suspicious", blocked: "Blocked",
  scheduled: "Starts later", expired: "Expired", revoked: "Revoked", rotated: "Replaced",
  unclassified: "Unclassified", public: "Public", internal: "Internal", confidential: "Confidential", restricted: "Restricted",
  api: "Registered itself (API)", sdk: "Registered itself (SDK)", manual: "Added by an administrator",
  tool: "Tool", mcp_server: "MCP server",
};
function label(value) { return LABELS[value] || String(value).replaceAll("_", " "); }

const ACRONYMS = new Set(["crm", "hr", "mcp", "api", "sql", "erp", "id"]);
function word(w) { return ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w; }
function capital(text) { return text ? text[0].toUpperCase() + text.slice(1) : text; }

/** "crm:update" -> "Update CRM", "email.send" -> "Send email", "payments:*" -> "Any payments action". */
function actionLabel(action) {
  if (action === "*") return "Any action";
  const parts = action.replace(/\*$/, "").split(/[:._-]/).filter(Boolean);
  if (action.endsWith("*")) return `Any ${parts.map(word).join(" ")} action`;
  const verb = parts.pop() || action;
  return [capital(verb), ...parts.map(word)].join(" ");
}

/** "crm:accounts/42" -> "CRM › accounts › 42", "crm:accounts/*" -> "CRM › accounts › all", "crm:*" -> "Everything in CRM". */
function resourceLabel(resource) {
  if (resource === "*") return "Everything";
  const wildcard = resource.endsWith("*");
  const separated = /[/:]\*$/.test(resource);
  const [system, path = ""] = resource.replace(/[/:]?\*$/, "").split(/:(.*)/s);
  const parts = [capital(word(system)), ...(path ? path.split("/") : [])];
  if (!wildcard) return parts.join(" › ");
  if (separated) return parts.length === 1 ? `Everything in ${parts[0]}` : `${parts.join(" › ")} › all`;
  const start = parts.pop();  // a prefix such as crm:accounts/vip*
  return [...parts, `starting with “${start}”`].join(" › ");
}

/** A tool's display name: its description when it has one. */
function toolLabel(name) {
  const tool = state.tools.find((t) => t.name === name);
  return (tool && tool.description) || name;
}

function friendly(text, exact, attrs = {}) { return h("span", { title: exact, ...attrs }, text); }

/** The gateway's reasons, in plain words. The exact reason stays available as a tooltip. */
const REASONS = [
  [/^Allowed by delegation \S+: task '(.*)', delegated by (.*), valid until \S+$/s,
    (m) => `${m[2]} gave the agent permission for this, for the task “${m[1]}”`],
  [/^Tool '[^']+' \((\w+)\) is assigned to the agent and provides '([^']+)' on '([^']+)'$/,
    (m) => `The agent has this tool (${label(m[1]).toLowerCase()}), and the tool can do this`],
  [/^Resource '[^']+' is classified (\w+) by policy version \d+$/, (m) => `This data is labelled ${label(m[1]).toLowerCase()}`],
  [/^Policy rule '[^']+' \(deny\): (.*)$/s, (m) => `A policy rule forbids it: ${m[1]}`],
  [/^Policy rule '[^']+' \(require_approval\): (.*)$/s, (m) => `A policy rule needs a person to approve it: ${m[1]}`],
  [/^No rule in policy version \d+ applies$/, () => "No policy rule stops it"],
  [/^Tool '[^']+' is unknown: .*$/, () => "The tool has not been reviewed yet, so a person must approve each use"],
  [/^Tool '[^']+' is suspicious: .*$/, () => "The tool is marked suspicious, so a person must approve each use"],
  [/^Agent '[^']+' is not allowed to use tool '[^']+'$/, () => "The agent was never given this tool"],
  [/^Tool '[^']+' is blocked(?:: (.*))?$/s, (m) => `The tool is blocked${m[1] ? `: ${m[1]}` : ""}`],
  [/^Tool '[^']+' does not provide the action '([^']+)'$/, (m) => `This tool cannot “${actionLabel(m[1]).toLowerCase()}” at all`],
  [/^Tool '[^']+' does not work on '([^']+)'$/, (m) => `This tool does not work with ${resourceLabel(m[1])}`],
  [/^'([^']+)' is delegated only on (.*), not on '[^']+'$/s,
    (m) => `The agent may “${actionLabel(m[1]).toLowerCase()}” only ${m[2].split(", ").map(resourceLabel).join(", ")}, not this`],
  [/^No delegation in force grants the action '([^']+)'$/, (m) => `Nobody gave the agent permission to “${actionLabel(m[1]).toLowerCase()}”`],
  [/^The agent has no delegated authority in force$/, () => "Nobody has given this agent permission for anything right now"],
  [/^Delegation \S+ covers this request but was revoked$/, () => "The permission that covered this was withdrawn"],
  [/^Delegation \S+ covers this request but expired at (\S+)$/, (m) => `The permission that covered this expired on ${when(m[1])}`],
  [/^Delegation \S+ covers this request but only starts at (\S+)$/, (m) => `The permission that covers this only starts on ${when(m[1])}`],
  [/^Delegation \S+ covers this request but (.*)$/s, (m) => `The permission that covered this ${m[1]}`],
  [/^Agent is (\w+)$/, (m) => `The agent is ${label(m[1]).toLowerCase()}, so it may not do anything`],
  [/^Invalid request: (.*)$/s, (m) => `The request was malformed: ${m[1]}`],
];
function plainReason(reason) {
  for (const [pattern, say] of REASONS) {
    const match = reason.match(pattern);
    if (match) return say(match);
  }
  return reason;
}
function reasonList(reasons, attrs = {}) {
  return h("ol", attrs, reasons.map((r) => h("li", { title: r }, plainReason(r))));
}

/** Facts only some readers need (IDs, hashes, endpoints), folded away. */
function technical(...rows) {
  return h("details", { class: "technical" }, h("summary", {}, "Technical details"),
    h("dl", { class: "facts" }, rows.flatMap(([term, value]) => [h("dt", {}, term), h("dd", { class: "mono small" }, value)])));
}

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

async function api(method, path, { body, query, signingIn = false } = {}) {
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
    if (response.status === 401 && !signingIn) { signOut("Your admin token was refused; sign in again."); }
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

/** A list input: type a value and press Enter or comma. `.values()` returns the list.
 * `.suggest([[value, shown], ...])` adds a dropdown of values to pick from (those not chosen yet);
 * with `only`, the dropdown is the only way to add one (for fixed lists such as trust states). */
function chipInput(initial = [], placeholder = "type and press Enter", { only = false } = {}) {
  const values = [...initial];
  const box = h("div", { class: "chip-input" });
  const text = h("input", { type: "text", placeholder });
  const pick = h("select", { class: "chip-pick", "aria-label": "Add from the list" });
  const wrap = h("div", { class: "chip-field" }, box, pick);
  text.hidden = only;
  pick.hidden = true;
  let options = [];
  const drawPick = () => {
    clear(pick);
    const left = options.filter(([v]) => !values.includes(v));
    pick.hidden = !left.length;
    if (!left.length) return;
    pick.append(h("option", { value: "" }, only ? "Choose…" : "Or choose from what is already used…"),
      ...left.map(([v, shown]) => h("option", { value: v, title: v }, shown && shown !== v ? `${shown}  (${v})` : v)));
  };
  pick.addEventListener("change", () => {
    if (pick.value && !values.includes(pick.value)) values.push(pick.value);
    draw();
  });
  const draw = () => {
    clear(box);
    values.forEach((v, i) => box.append(h("span", { class: "chip" }, v,
      h("button", { type: "button", "aria-label": `Remove ${v}`, onclick: () => { values.splice(i, 1); draw(); text.focus(); } }, "×"))));
    box.append(text);
    drawPick();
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
  wrap.values = () => { if (text.value.trim()) commit(); return [...values]; };
  wrap.suggest = (list) => { options = list; drawPick(); };
  return wrap;
}

/** Names already in use, for the dropdowns of the tool and rule dialogs: so a tool, a delegation
 * and a rule use the same action and data names (a misspelt name is accepted but never matches). */
async function vocabulary() {
  const [agents, tools, policy] = await Promise.all([loadAgents(), loadTools(), api("GET", "/policy").catch(() => null)]);
  const delegations = (await Promise.all(agents.filter((a) => a.status !== "pending_review")
    .map((a) => api("GET", `/agents/${a.id}/delegations`).catch(() => [])))).flat();
  const rules = (policy && policy.rules) || [];
  const inRules = (key) => rules.flatMap((r) => (r.when && r.when[key]) || []);
  const sorted = (list) => unique(list).sort();
  return {
    agents: sorted(agents.map((a) => a.name)),
    environments: sorted(agents.map((a) => a.environment)),
    delegators: sorted([...delegations.map((d) => d.delegator), ...inRules("delegators")]),
    tools: sorted(tools.map((t) => t.name)),
    actions: sorted([...tools.flatMap((t) => t.capabilities), ...delegations.flatMap((d) => d.actions), ...inRules("actions")]),
    resources: sorted([...tools.flatMap((t) => t.resources), ...delegations.flatMap((d) => d.resources),
      ...((policy && policy.classifications) || []).flatMap((c) => c.resources), ...inRules("resources")]),
  };
}

const TRUST_STATES = ["trusted", "unknown", "suspicious", "blocked"];

// What a tool definition or a delegation accepts (policy rules accept more): exact action names, and
// data that is exact or a prefix ending in /* or :*.
const grantableActions = (actions) => actions.filter((a) => !a.includes("*")).map((a) => [a, actionLabel(a)]);
const grantableResources = (resources) => resources
  .filter((r) => !r.slice(0, -1).includes("*") && (!r.endsWith("*") || /[/:]\*$/.test(r))).map((r) => [r, resourceLabel(r)]);

/** A one-line text box with a dropdown under it that fills it in: `.suggest([...values])`. */
function textWithPicks(text, prompt) {
  const pick = h("select", { "aria-label": prompt });
  pick.hidden = true;
  pick.addEventListener("change", () => { if (pick.value) text.value = pick.value; pick.value = ""; });
  const wrap = h("div", { class: "chip-field" }, text, pick);
  wrap.suggest = (values) => {
    clear(pick);
    pick.hidden = !values.length;
    if (values.length) pick.append(h("option", { value: "" }, prompt), ...values.map((v) => h("option", { value: v }, v)));
  };
  return wrap;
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
      result.sensitivity && result.sensitivity !== "unclassified" ? h("span", { style: "margin-left:auto" }, badge(result.sensitivity, `${label(result.sensitivity)} data`)) : null),
    result.action ? h("p", { class: "decision-ask" }, friendly(actionLabel(result.action), result.action), " · ",
      friendly(resourceLabel(result.resource), result.resource)) : null,
    reasonList(result.reasons || [result.reason]));
}

// --- Sign-in --------------------------------------------------------------------------------

function signOut(message) {
  sessionStorage.removeItem(TOKEN_KEY);
  state.actor = null;
  showLogin(message);
}

function showLogin(message) {
  const token = h("input", { type: "password", autocomplete: "current-password", placeholder: "your admin token" });
  const error = h("p", { class: "small", style: "color: var(--deny); margin: 0" }, message || "");
  const button = h("button", { class: "primary", type: "submit" }, "Sign in");
  const form = h("form", { class: "form", onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    sessionStorage.setItem(TOKEN_KEY, token.value.trim());
    try {
      state.actor = (await api("GET", "/admin/whoami", { signingIn: true })).actor;
      location.hash = location.hash && location.hash !== "#/" ? location.hash : "#/overview";
      await render();
    } catch (err) {
      sessionStorage.removeItem(TOKEN_KEY);
      error.textContent = err.status === 401 ? "That token is not one of the server's admin tokens." : err.message;
    } finally {
      button.disabled = false;
    }
  } }, field("Admin token", token, "your own token, not your name"), error, button);
  clear(document.getElementById("app")).append(h("div", { class: "login" }, card(
    h("div", { class: "login-head" },
      h("div", { class: "brand", style: "padding:0" }, h("div", { class: "brand-mark" }, "S"),
        h("div", {}, h("div", { class: "brand-name" }, "Secentic"), h("div", { class: "brand-sub" }, "AI agent security control plane"))),
      h("p", { class: "muted", style: "margin:0" },
        "Sign in with your admin token. It stays in this browser tab only.")),
    h("div", { class: "card-body" }, form))));
  token.focus();
}

// --- Shell ----------------------------------------------------------------------------------

const PAGES = [
  ["overview", "Overview", "What needs attention"],
  ["agents", "Agents", "Inventory, identity and delegated authority (M1, M2, M3)"],
  ["people", "People", "Who gave agents permission, and how it was used (M3)"],
  ["tools", "Tools", "Tool and MCP server registry (M4)"],
  ["policy", "Policy", "Guardrails and data sensitivity (M6)"],
  ["gateway", "Gateway", "Decisions and the simulator (M5)"],
  ["activity", "Admin log", "Who changed what"],
];

function shell(active, pendingCount, content) {
  return h("div", { class: "shell" },
    h("aside", { class: "sidebar" },
      h("div", { class: "brand" }, h("div", { class: "brand-mark" }, "S"),
        h("div", {}, h("div", { class: "brand-name" }, "Secentic"), h("div", { class: "brand-sub" }, "Control plane"))),
      h("nav", { class: "nav" }, PAGES.map(([id, name, about]) =>
        h("a", { href: `#/${id}`, class: id === active ? "active" : "", title: about }, name,
          id === "agents" && pendingCount ? h("span", { class: "count", title: "waiting for review" }, pendingCount) : null))),
      h("div", { class: "sidebar-foot" },
        state.actor ? h("div", { class: "small muted", title: "Your changes are recorded under this name" }, `Signed in as ${state.actor}`) : null,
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
    if (!state.actor) state.actor = (await api("GET", "/admin/whoami")).actor;
    await Promise.all([loadAgents(), loadTools()]);
    const views = { overview: overviewPage, agents: rest[0] ? agentPage : agentsPage, tools: rest[0] ? toolPage : toolsPage,
      people: peoplePage, policy: policyPage, gateway: gatewayPage, activity: activityPage };
    content = await (views[page] || overviewPage)(...rest);
  } catch (error) {
    if (error.status === 401) return;
    content = card(cardHead("Something went wrong"), h("div", { class: "card-body" }, error.message,
      error.status === 503 ? h("p", { class: "muted" }, "Check the admin tokens in the server's .env and that the database is reachable.") : null));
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
      h("td", {}, badge("pending_review", "New agent")),
      h("td", {}, h("b", {}, agent.name), h("div", { class: "small muted" }, `${agent.environment} · says its owner is ${agent.owner || "—"} · ${ago(agent.first_seen)}`)),
      h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
        h("button", { class: "small", onclick: () => { location.hash = `#/agents/${agent.id}`; } }, "Review"),
        h("button", { class: "small ok", onclick: () => approveDialog(agent) }, "Approve")))));
  }
  for (const tool of unreviewed) {
    attention.push(h("tr", {},
      h("td", {}, badge(tool.trust_state, "Tool to review")),
      h("td", {}, h("b", {}, toolLabel(tool.name)), h("div", { class: "small muted" }, tool.trust_reason || "Not reviewed yet: every use needs a person's approval")),
      h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
        h("button", { class: "small", onclick: () => { location.hash = `#/tools/${tool.name}`; } }, "Review")))));
  }

  return h("div", { class: "stack" },
    pageHead("Overview", "Your agents, what they may do, and what they tried to do."),
    h("div", { class: "grid cols-4" },
      stat("Agents", agents.length, badge("active", `${count(agents, "status", "active")} active`),
        pending.length ? badge("pending_review", `${pending.length} to review`) : null,
        count(agents, "status", "disabled") ? badge("disabled", `${count(agents, "status", "disabled")} disabled`) : null),
      stat("Tools & MCP servers", tools.length, badge("trusted", `${count(tools, "trust_state", "trusted")} trusted`),
        unreviewed.length ? badge("unknown", `${unreviewed.length} unreviewed`) : null,
        count(tools, "trust_state", "blocked") ? badge("blocked", `${count(tools, "trust_state", "blocked")} blocked`) : null),
      stat("Gateway decisions", decisions.length === 500 ? "500+" : decisions.length,
        badge("allow", `${count(decisions, "decision", "allow")} allowed`),
        badge("require_approval", `${count(decisions, "decision", "require_approval")} need approval`),
        badge("deny", `${count(decisions, "decision", "deny")} denied`)),
      stat("Policy rules", policy.rules.length, h("span", { class: "small muted" },
        policy.version ? `version ${policy.version}, saved by ${policy.created_by}` : "no policy saved yet"))),
    card(cardHead("Needs your attention", "New agents wait for your approval; new tools need a review."),
      attention.length ? h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, attention))) : empty("Nothing waiting. Every agent is reviewed and every tool is trusted or blocked.")),
    card(cardHead("How the gateway decides", "Every action an agent wants to take passes these checks in order. The first one that fails stops it."),
      h("div", { class: "card-body" }, h("div", { class: "pipeline" }, [
        ["Agent is active", "approved and switched on", "M1"],
        ["It is really that agent", "signed with its own key", "M2"],
        ["It was given the tool", "", "M4"],
        ["The tool is not blocked", "", "M4"],
        ["The tool can do it", "on this kind of data", "M4"],
        ["A person delegated it", "this action, this data, for now", "M3"],
        ["The tool was reviewed", "otherwise a person approves", "M4"],
        ["Policy allows it", "including how sensitive the data is", "M6"],
      ].map(([title, sub, module], i) => h("div", { class: "step", title: module }, h("span", { class: "num" }, `STEP ${i + 1}`), h("b", {}, title), h("span", {}, sub)))))),
    card(cardHead("Recent decisions", null, h("a", { href: "#/gateway", class: "small" }, "All decisions →")),
      decisionsTable(decisions.slice(0, 8))));
}

/** What the decision meant for the agent, before the reason. */
const OUTCOME = {
  allow: "It may go ahead:",
  require_approval: "It must not go ahead until a person approves:",
  deny: "It was stopped:",
};

/** The one reason that explains a decision best, for the table; every reason is a click away. */
function mainReason(d) {
  if (d.decision === "allow") return d.reasons.find((r) => r.startsWith("Allowed by delegation")) || d.reasons[d.reasons.length - 1];
  if (d.decision === "require_approval") return d.reasons.find((r) => r.includes("must approve") || r.startsWith("Policy rule")) || d.reasons[d.reasons.length - 1];
  return d.reasons.find((r) => r.startsWith("Policy rule") && r.includes("(deny)")) || d.reasons[d.reasons.length - 1];
}

/** How sensitive the data is, whether the gateway made the call itself, and the session it belongs to. */
function decisionContext(d) {
  const parts = [];
  if (d.sensitivity && d.sensitivity !== "unclassified") parts.push(badge(d.sensitivity, `${label(d.sensitivity)} data`));
  if (d.mode === "execute") {
    const called = d.tool_status !== null && d.tool_status !== undefined;
    parts.push(h("span", { class: "chip", title: called ? `The gateway called the tool itself (tool answered HTTP ${d.tool_status})` : "The gateway did not call the tool" },
      called ? "Carried out by the gateway" : "Not carried out"));
  }
  if (d.session_id) {
    parts.push(h("a", { href: `#/gateway/session/${encodeURIComponent(d.session_id)}`, class: "session",
      title: `Session ${d.session_id}: every request in it, in order`, onclick: (e) => e.stopPropagation() }, "View session"));
  }
  return parts.length ? h("div", { class: "context" }, parts) : null;
}

function decisionsTable(decisions) {
  if (!decisions.length) return empty("No decisions yet. They appear here when agents ask the gateway before acting.");
  return h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Result", "Agent", "Wanted to", "Why", "When"].map((t) => h("th", {}, t)))),
    h("tbody", {}, decisions.map((d) => {
      const reasons = reasonList(d.reasons, { class: "reasons", hidden: true });
      const more = h("div", { class: "small muted" }, `▸ Show all ${d.reasons.length} checks`);
      const row = h("tr", { class: "clickable", title: "Click for every check the gateway made",
        onclick: () => { reasons.hidden = !reasons.hidden; more.textContent = `${reasons.hidden ? "▸ Show" : "▾ Hide"} all ${d.reasons.length} checks`; } },
        h("td", {}, badge(d.decision)),
        h("td", {}, agentLink(d.agent_id)),
        h("td", {}, h("b", {}, friendly(actionLabel(d.action), d.action)), " ", friendly(resourceLabel(d.resource), d.resource),
          h("div", { class: "small muted", title: d.tool }, `using the tool “${toolLabel(d.tool)}”`), decisionContext(d)),
        h("td", {}, h("div", { class: "small" }, h("b", {}, OUTCOME[d.decision] || ""), " ", plainReason(mainReason(d)), "."),
          d.task ? h("div", { class: "small muted" }, `The agent said it was working on: “${d.task}”`) : null, more, reasons),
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
  const statuses = [["", "All"], ["pending_review", "Waiting for review"], ["active", "Active"], ["inactive", "Inactive"], ["disabled", "Disabled"]];
  return h("div", { class: "stack" },
    pageHead("Agents", "Every AI agent you know about, who owns it, and what it may do.",
      h("button", { class: "primary", onclick: onboardDialog }, "+ Add agent")),
    card(h("div", { class: "card-head" },
      segmented(statuses, agentFilter.status, (v) => { agentFilter.status = v; render(); }), search),
      list.length ? h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Agent", "Status", "Owner", "Signing key", "Last seen"].map((t) => h("th", {}, t)))),
        h("tbody", {}, list.map((a) => h("tr", { class: "clickable", onclick: () => { location.hash = `#/agents/${a.id}`; } },
          h("td", {}, h("b", {}, a.name), h("div", { class: "small muted" }, a.environment)),
          h("td", {}, badge(a.status)),
          h("td", {}, a.owner || h("span", { class: "muted" }, "—"), a.status === "pending_review" && a.owner ? h("div", { class: "small muted" }, "not confirmed yet") : null),
          h("td", { class: "small" }, a.active_key_id ? friendly("Yes", a.active_key_id) : h("span", { class: "muted" }, "None")),
          h("td", { class: "small muted", title: when(a.last_seen) }, ago(a.last_seen)))))))
        : empty(state.agents.length ? "No agent matches this filter." : "No agents yet. Agents register themselves with the SDK, or you can onboard one.")));
}

function onboardDialog() {
  const name = input({ placeholder: "billing-bot" });
  const owner = input({ placeholder: "the person responsible" });
  const environment = input({ value: "development" });
  dialog({
    title: "Add an agent", subtitle: "Adds an approved agent. Give it a signing key afterwards on its Keys tab.",
    body: h("div", { class: "form" }, field("Name", name), field("Owner", owner), field("Environment", environment, "e.g. prod, staging")),
    submitLabel: "Add agent",
    submit: async (close) => {
      const agent = await api("POST", "/agents", { body: { name: name.value.trim(), owner: owner.value.trim(), environment: environment.value.trim() } });
      close();
      toast(`Added ${agent.name}`);
      location.hash = `#/agents/${agent.id}`;
    },
  });
}

function approveDialog(agent) {
  const owner = input({ value: agent.owner || "", placeholder: "the person responsible" });
  dialog({
    title: `Approve ${agent.name}`,
    subtitle: `It registered itself in ${agent.environment}. Approving switches it on and confirms who owns it.`,
    body: h("div", { class: "form" }, field("Owner", owner, "the person responsible; the agent's own claim is only a suggestion")),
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
    const status = select([["active", "Active"], ["inactive", "Inactive (paused)"], ["disabled", "Disabled (switched off)"]], agent.status);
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
    decisions: async () => card(cardHead("What this agent tried to do"),
      decisionsTable(await api("GET", "/gateway/decisions", { query: { agent_id: agent.id, limit: 100 } }))),
  };
  const tabNames = [["overview", "Overview"], ["delegations", "What it may do"], ["tools", "Tools"],
    ["test", "Try a request"], ["decisions", "History"], ["keys", "Keys"]];

  return h("div", { class: "stack" },
    h("a", { href: "#/agents", class: "small" }, "← All agents"),
    pageHead(agent.name, null, ...actions),
    h("div", { class: "row" }, badge(agent.status), h("span", { class: "muted" }, `${agent.environment} · owned by ${agent.owner || "nobody yet"} · last seen ${ago(agent.last_seen)}`)),
    pending ? h("div", { class: "banner" }, "This agent registered itself and is waiting for your review. Until you approve it, it can do nothing.") : null,
    h("div", {}, tabs(tabNames, agentTab.tab, (t) => { agentTab.tab = t; render(); }), await views[agentTab.tab]()));
}

function agentOverview(agent) {
  return card(cardHead("About this agent", null,
    agent.status !== "pending_review" ? h("button", { class: "small", onclick: () => ownerDialog(agent) }, "Change owner") : null),
  h("div", { class: "card-body" }, h("dl", { class: "facts" },
    h("dt", {}, "Name"), h("dd", {}, agent.name),
    h("dt", {}, "Environment"), h("dd", {}, agent.environment),
    h("dt", {}, "Owner"), h("dd", {}, agent.owner || "—", agent.status === "pending_review" ? h("span", { class: "muted" }, " (not confirmed yet)") : null),
    h("dt", {}, "Status"), h("dd", {}, badge(agent.status)),
    h("dt", {}, "How it joined"), h("dd", {}, label(agent.registration_source)),
    h("dt", {}, "Signing key"), h("dd", {}, agent.active_key_id ? "Yes" : "None"),
    h("dt", {}, "First seen"), h("dd", {}, when(agent.first_seen)),
    h("dt", {}, "Last seen"), h("dd", {}, `${when(agent.last_seen)} (${ago(agent.last_seen)})`)),
    technical(["Agent ID", agent.id], ["Signing key ID", agent.active_key_id || "none"])));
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
  return card(cardHead("Signing keys", "The agent proves who it is by signing every request with its private key, which never leaves the agent.",
    !agent.active_key_id && agent.status !== "pending_review" ? h("button", { class: "small primary", onclick: () => bindKeyDialog(agent) }, "+ Add a key") : null),
  keys.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Key", "Status", "Added", "Ended", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, keys.slice().reverse().map((k) => h("tr", {},
      h("td", { class: "mono small", title: k.key_id }, k.key_id.slice(0, 12) + "…"),
      h("td", {}, badge(k.status), k.revocation_reason ? h("div", { class: "small muted" }, k.revocation_reason) : null),
      h("td", { class: "small" }, when(k.created_at)),
      h("td", { class: "small" }, when(k.revoked_at || k.rotated_at)),
      h("td", {}, k.status === "active" ? h("button", { class: "small danger", onclick: () => revokeKeyDialog(agent, k) }, "Revoke") : null))))))
    : empty("No keys. Without a key the agent cannot prove who it is, so it can do nothing."));
}

function bindKeyDialog(agent) {
  const key = input({ placeholder: "base64 of the raw 32-byte Ed25519 public key", class: "mono" });
  dialog({ title: "Add a signing key", subtitle: "Paste the public key the agent's operator gave you.",
    body: h("div", { class: "form" }, field("Public key", key)), submitLabel: "Add key",
    submit: async (close) => {
      await api("POST", `/agents/${agent.id}/keys`, { body: { public_key: key.value.trim() } });
      close(); toast("Key added"); await render();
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
  return card(cardHead("What it may do", "An agent can do nothing on its own. A person allows specific actions on specific data, for a task, for a limited time.",
    agent.status !== "pending_review" ? h("button", { class: "small primary", onclick: () => delegationDialog(agent) }, "+ Allow something") : null),
  delegations.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Task", "May", "On", "State", "When", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, delegations.map((d) => h("tr", {},
      h("td", {}, h("b", {}, d.task), h("div", { class: "small muted" }, "allowed by ",
        h("a", { href: `#/people/${encodeURIComponent(d.delegator)}`, title: "Everything this person allowed" }, d.delegator))),
      h("td", {}, chips(d.actions, actionLabel)),
      h("td", {}, chips(d.resources, resourceLabel)),
      h("td", {}, badge(d.state), d.revocation_reason ? h("div", { class: "small muted" }, d.revocation_reason) : null),
      h("td", { class: "small" }, when(d.starts_at), h("div", { class: "muted" }, d.state === "active" ? `ends in ${until(d.expires_at)}` : `to ${when(d.expires_at)}`)),
      h("td", {}, d.state === "active" || d.state === "scheduled"
        ? h("button", { class: "small danger", onclick: () => revokeDelegationDialog(agent, d) }, "Revoke") : null))))))
    : empty(agent.status === "pending_review" ? "Approve the agent first." : "Nothing allowed yet: everything this agent asks for is denied."));
}

function delegationDialog(agent) {
  const delegator = input({ placeholder: "the person whose authority this is" });
  const delegatorField = textWithPicks(delegator, "Or choose someone who already delegated…");
  const task = input({ placeholder: "Prepare the monthly sales report" });
  const actions = chipInput([], "read, crm:update …");
  const resources = chipInput([], "crm:accounts/*, crm:reports/2026-09 …");
  // The people are earlier delegators and those named in policy rules, spelt exactly as stored, since a
  // rule on a delegator (e.g. a trainee's authority needs approval) matches the name.
  vocabulary().then((v) => {
    delegatorField.suggest(v.delegators);
    actions.suggest(grantableActions(v.actions));
    resources.suggest(grantableResources(v.resources));
  }, () => {});
  const durations = [["1h", "1 hour", 1 / 24], ["1d", "1 day", 1], ["7d", "7 days", 7], ["30d", "30 days", 30]];
  let days = 7;
  const durationBox = h("div");
  const drawDurations = (current) => { clear(durationBox).append(segmented(durations.map(([v, l]) => [v, l]), current, (v) => {
    days = durations.find((d) => d[0] === v)[2]; drawDurations(v);
  })); };
  drawDurations("7d");
  dialog({
    title: `Allow ${agent.name} to do something`,
    subtitle: "Name exact actions. Data may end in /* to cover everything under it, e.g. crm:accounts/*; a bare * is refused.",
    body: h("div", { class: "form" }, field("Allowed by", delegatorField, "the person whose authority this is; you are recorded separately"), field("Task", task, "what it is for"),
      field("Actions", actions, "exact names, e.g. read"), field("Data", resources, "e.g. crm:accounts/*"),
      field("For", durationBox, "starting now; at most 30 days")),
    submitLabel: "Allow",
    submit: async (close) => {
      const expires = new Date(Date.now() + days * 86400000 - (days === 30 ? 60000 : 0)).toISOString();
      await api("POST", `/agents/${agent.id}/delegations`, { body: {
        delegator: delegator.value.trim(), task: task.value.trim(), actions: actions.values(), resources: resources.values(), expires_at: expires } });
      close(); toast("Allowed"); await render();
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
  const picker = select([["", available.length ? "Choose a tool…" : "No other tools"], ...available.map((t) => [t.name, `${toolLabel(t.name)} (${label(t.trust_state).toLowerCase()})`])], "");
  picker.style.width = "auto";
  const assign = h("button", { class: "small primary", disabled: !available.length, onclick: () => {
    if (!picker.value) return toast("Choose a tool first", true);
    act(api("PUT", `/agents/${agent.id}/tools/${picker.value}`), `${toolLabel(picker.value)} given`);
  } }, "Give tool");
  return card(cardHead("Tools this agent may use", "The gateway refuses every tool the agent was not given.",
    agent.status !== "pending_review" ? h("div", { class: "row" }, picker, assign) : null),
  assigned.length ? h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Tool", "Review", "Can do", "Works on", ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, assigned.map((t) => h("tr", {},
      h("td", {}, h("a", { href: `#/tools/${encodeURIComponent(t.name)}`, title: t.name }, toolLabel(t.name)), h("div", { class: "small muted" }, label(t.kind))),
      h("td", {}, badge(t.trust_state)),
      h("td", {}, chips(t.capabilities, actionLabel)),
      h("td", {}, chips(t.resources, resourceLabel)),
      h("td", {}, h("button", { class: "small danger", onclick: () => act(api("DELETE", `/agents/${agent.id}/tools/${t.name}`), `${toolLabel(t.name)} taken away`) }, "Take away")))))))
    : empty("No tools given yet."));
}

async function agentTest(agent) {
  if (agent.status === "pending_review") return card(cardHead("Try a request"), empty("Approve the agent first."));
  return simulator({ agent });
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
    pageHead("Tools", "The tools and MCP servers agents can use, and whether you have reviewed them. A reviewed tool that changes needs a new review.",
      h("button", { class: "primary", onclick: () => toolDialog() }, "+ Add tool")),
    card(h("div", { class: "card-head" }, segmented([["", "All"], ["trusted", "Trusted"], ["unknown", "Not reviewed"], ["suspicious", "Suspicious"], ["blocked", "Blocked"]],
      toolFilter.trust, (v) => { toolFilter.trust = v; render(); })),
    list.length ? h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Tool", "Review", "Can do", "Works on", "Used by"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((t) => h("tr", { class: "clickable", onclick: () => { location.hash = `#/tools/${encodeURIComponent(t.name)}`; } },
        h("td", {}, h("b", { title: t.name }, toolLabel(t.name)), h("div", { class: "small muted" }, `${label(t.kind)} · ${t.provider}`)),
        h("td", {}, badge(t.trust_state)),
        h("td", {}, chips(t.capabilities, actionLabel)),
        h("td", {}, chips(t.resources, resourceLabel)),
        h("td", { class: "small" }, `${users.get(t.name) || 0} agent${users.get(t.name) === 1 ? "" : "s"}`))))))
      : empty(tools.length ? "No tool matches this filter." : "No tools yet.")));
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
  vocabulary().then((v) => { capabilities.suggest(grantableActions(v.actions)); resources.suggest(grantableResources(v.resources)); },
    () => {});
  const description = input({ value: tool && tool.description ? tool.description : "", placeholder: "optional" });
  dialog({
    title: editing ? `Edit ${toolLabel(tool.name)}` : "Add a tool or MCP server",
    subtitle: editing ? (tool.trust_state === "trusted" ? "Changing it means it must be reviewed again before agents can use it freely." : null)
      : "New tools start as not reviewed: every use needs a person's approval until you trust them.",
    body: h("div", { class: "form" },
      h("div", { class: "two" }, field("Name", name, "short, lowercase"), field("Kind", kind)),
      field("Display name", description, "shown in the console, e.g. Customer database"),
      h("div", { class: "two" }, field("Provider", provider), field("Version", version)),
      field("Endpoint", endpoint, "a URL, or how it is reached"),
      field("Can do", capabilities, "action names, e.g. read"),
      field("Works on", resources, "data, e.g. crm:*")),
    submitLabel: editing ? "Save" : "Add tool",
    submit: async (close) => {
      const body = { kind: kind.value, provider: provider.value.trim(), endpoint: endpoint.value.trim(), version: version.value.trim(),
        capabilities: capabilities.values(), resources: resources.values() };
      if (description.value.trim()) body.description = description.value.trim();
      if (editing) await api("PUT", `/tools/${tool.name}`, { body });
      else await api("POST", "/tools", { body: { name: name.value.trim(), ...body } });
      close();
      toast(editing ? "Saved" : "Tool added");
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
        target === "trusted" ? h("p", { class: "small muted" }, "You approve the tool exactly as shown on this page. If it changed since, the review is refused.") : null),
      submit: async (close) => {
        const body = { trust_state: target, reason: reason.value.trim() || undefined };
        if (target === "trusted") body.reviewed_definition = tool.definition_hash;
        await api("POST", `/tools/${tool.name}/trust`, { body });
        close(); toast(`${toolLabel(tool.name)}: ${label(target).toLowerCase()}`); await render();
      } });
  };
  const reviews = [
    tool.trust_state !== "trusted" ? h("button", { class: "ok", onclick: () => trustDialog("trusted", "Trust", "Agents assigned this tool can then use it without approval, within their delegations.") }, "Trust") : null,
    tool.trust_state !== "suspicious" ? h("button", { onclick: () => trustDialog("suspicious", "Mark suspicious", "Every use needs a person's approval while you investigate.") }, "Mark suspicious") : null,
    tool.trust_state !== "unknown" ? h("button", { onclick: () => trustDialog("unknown", "Undo review", "Every use needs approval until it is reviewed again.") }, "Undo review") : null,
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
    pageHead(toolLabel(tool.name), tool.description ? tool.name : null, h("button", { onclick: () => toolDialog(tool) }, "Edit")),
    h("div", { class: "grid cols-2" },
      card(cardHead("Review", effect),
        h("div", { class: "card-body stack" },
          h("div", { class: "row" }, badge(tool.trust_state), h("span", { class: "muted small" }, `since ${when(tool.trust_changed_at)}`)),
          tool.trust_reason ? h("p", { style: "margin:0" }, tool.trust_reason) : null,
          h("div", { class: "row" }, reviews))),
      card(cardHead("What it is", "What a reviewer approves when trusting it."),
        h("div", { class: "card-body" }, h("dl", { class: "facts" },
          h("dt", {}, "Kind"), h("dd", {}, label(tool.kind)),
          h("dt", {}, "Provider"), h("dd", {}, tool.provider),
          h("dt", {}, "Version"), h("dd", {}, tool.version),
          h("dt", {}, "Can do"), h("dd", {}, chips(tool.capabilities, actionLabel)),
          h("dt", {}, "Works on"), h("dd", {}, chips(tool.resources, resourceLabel)),
          h("dt", {}, "Added"), h("dd", {}, when(tool.created_at)),
          h("dt", {}, "Last changed"), h("dd", {}, when(tool.updated_at))),
          technical(["Name", tool.name], ["Endpoint", tool.endpoint], ["Definition hash", tool.definition_hash])))));
}

// --- Policy ---------------------------------------------------------------------------------

// [condition, label, hint, how its values read in a sentence]
const CONDITIONS = [
  ["agents", "Agents", "agent names", null],
  ["environments", "Environments", "e.g. prod", null],
  ["delegators", "Allowed by", "people who delegated the authority", null],
  ["tools", "Tools", "tool names", toolLabel],
  ["tool_trust", "Tool review", "trusted, unknown, suspicious, blocked", label],
  ["actions", "Actions", "e.g. crm:update, payments:*", actionLabel],
  ["resources", "Data", "e.g. crm:accounts/*", resourceLabel],
  ["sensitivity", "Data sensitivity", "unclassified, public, internal, confidential, restricted", label],
];
const SENSITIVITIES = ["public", "internal", "confidential", "restricted"];

const policyDraft = { base: null, rules: null, classifications: null };

function ruleSentence(rule) {
  const parts = CONDITIONS.filter(([key]) => rule.when && rule.when[key]).map(([key, name, , format]) =>
    h("span", {}, `${name.toLowerCase()} `, chips(rule.when[key], format)));
  return h("p", { class: "rule-sentence" }, rule.effect === "deny" ? "Deny" : "Ask a person", " ",
    parts.length ? ["when ", parts.flatMap((p, i) => (i ? [" and ", p] : [p]))] : "for every request");
}

async function policyPage() {
  const [policy, versions] = await Promise.all([api("GET", "/policy"), api("GET", "/policy/versions")]);
  if (policyDraft.base !== policy.version) { policyDraft.base = policy.version; policyDraft.rules = null; policyDraft.classifications = null; }
  const rules = policyDraft.rules || policy.rules;
  const classifications = policyDraft.classifications || policy.classifications || [];
  const dirty = policyDraft.rules !== null || policyDraft.classifications !== null;
  const setRules = (next) => { policyDraft.rules = next; render(); };
  const setClassifications = (next) => { policyDraft.classifications = next; render(); };
  const discard = () => { policyDraft.rules = null; policyDraft.classifications = null; render(); };

  return h("div", { class: "stack" },
    pageHead("Policy", "Rules that apply to every agent, on top of what people allowed. Rules can only stop an action or ask a person first; they never allow anything.",
      h("button", { class: "primary", onclick: () => ruleDialog(null, rules, setRules) }, "+ Add rule")),
    dirty ? h("div", { class: "banner" }, "You have unsaved changes. They take effect only when you save them.",
      h("div", { class: "row" }, h("button", { class: "small", onclick: discard }, "Discard"),
        h("button", { class: "small primary", onclick: () => savePolicyDialog(rules, classifications) }, "Save"))) : null,
    card(cardHead(dirty ? "Rules (not saved yet)" : "Rules", dirty ? null : policy.comment),
      rules.length ? h("div", {}, rules.map((rule, index) => h("div", { class: "rule" },
        badge(rule.effect === "deny" ? "deny" : "require_approval", rule.effect === "deny" ? "Deny" : "Ask a person"),
        h("div", {}, h("b", { title: rule.id }, rule.description), ruleSentence(rule)),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => ruleDialog(index, rules, setRules) }, "Edit"),
          h("button", { class: "small danger", onclick: () => setRules(rules.filter((_, i) => i !== index)) }, "Delete")))))
        : empty("No rules: everything people allowed goes through (unreviewed tools still need approval).")),
    card(cardHead("Data sensitivity", "Label sensitive data so rules can protect it. When labels overlap, the most sensitive one counts.",
      h("button", { class: "small", onclick: () => classificationDialog(null, classifications, setClassifications) }, "+ Label data")),
      classifications.length ? h("div", {}, classifications.map((c, index) => h("div", { class: "rule" },
        badge(c.sensitivity),
        h("div", {}, h("b", {}, c.description || `${label(c.sensitivity)} data`), h("p", { class: "rule-sentence" }, chips(c.resources, resourceLabel))),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => classificationDialog(index, classifications, setClassifications) }, "Edit"),
          h("button", { class: "small danger", onclick: () => setClassifications(classifications.filter((_, i) => i !== index)) }, "Delete")))))
        : empty("No data labelled: all data counts as unclassified.")),
    card(cardHead("History", "Every save is kept. Restoring an old version saves it again as the newest."),
      versions.length ? h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Version", "Why", "Saved by", "When", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, versions.map((v) => h("tr", {},
          h("td", {}, h("b", {}, `${v.version}`), v.version === policy.version ? h("span", { class: "small muted" }, " · current") : null),
          h("td", {}, v.comment, h("div", { class: "small muted" }, `${v.rule_count} rule${v.rule_count === 1 ? "" : "s"}, ${v.classification_count} label${v.classification_count === 1 ? "" : "s"}`)),
          h("td", {}, v.created_by),
          h("td", { class: "small", title: when(v.created_at) }, ago(v.created_at)),
          h("td", {}, h("div", { class: "row", style: "justify-content:flex-end" },
            h("button", { class: "small", onclick: () => viewVersion(v.version) }, "View"),
            v.version !== policy.version ? h("button", { class: "small", onclick: () => restoreDialog(v.version) }, "Restore") : null)))))))
        : empty("No policy saved yet.")));
}

function ruleDialog(index, rules, setRules) {
  const rule = index === null ? { id: "", description: "", effect: "require_approval", when: {} } : rules[index];
  const id = input({ value: rule.id, placeholder: "crm-updates-need-approval", class: "mono" });
  const description = input({ value: rule.description, placeholder: "Changes to customer records need a person" });
  const effect = select([["require_approval", "Ask a person first"], ["deny", "Deny"]], rule.effect);
  const fixed = { tool_trust: TRUST_STATES, sensitivity: ["unclassified", ...SENSITIVITIES] };
  const conditions = Object.fromEntries(CONDITIONS.map(([key, , hint]) =>
    [key, chipInput((rule.when || {})[key] || [], hint, { only: key in fixed })]));
  for (const [key, list] of Object.entries(fixed)) conditions[key].suggest(list.map((v) => [v, label(v)]));
  vocabulary().then((v) => {
    for (const [key, , , format] of CONDITIONS) {
      if (!(key in fixed)) conditions[key].suggest(v[key].map((value) => [value, format ? format(value) : value]));
    }
  }, () => {});
  dialog({
    title: index === null ? "Add a rule" : "Edit rule",
    subtitle: "The rule applies when every condition you fill in matches. Leave a condition empty to match anything.",
    body: h("div", { class: "form" },
      field("Why", description, "shown with every decision the rule affects"),
      h("div", { class: "two" }, field("Then", effect), field("Short ID", id, "lowercase letters, digits, -")),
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

function classificationDialog(index, classifications, setClassifications) {
  const entry = index === null ? { resources: [], sensitivity: "confidential", description: "" } : classifications[index];
  const resources = chipInput(entry.resources, "e.g. crm:accounts/*");
  const sensitivity = select(SENSITIVITIES.map((s) => [s, label(s)]), entry.sensitivity);
  const description = input({ value: entry.description || "", placeholder: "Customer account records" });
  dialog({
    title: index === null ? "Label data" : "Edit label",
    subtitle: "Name the data exactly, or end with /* to cover everything under it.",
    body: h("div", { class: "form" }, field("Data", resources), field("Sensitivity", sensitivity), field("Description", description, "optional")),
    submitLabel: index === null ? "Add to draft" : "Update draft",
    submit: async (close) => {
      const next = { resources: resources.values(), sensitivity: sensitivity.value };
      if (description.value.trim()) next.description = description.value.trim();
      if (!next.resources.length) throw new Error("Name at least one resource");
      const updated = [...classifications];
      if (index === null) updated.push(next); else updated[index] = next;
      close();
      setClassifications(updated);
    },
  });
}

function savePolicyDialog(rules, classifications) {
  const comment = input({ placeholder: "why the policy changed" });
  dialog({ title: "Save the policy", subtitle: "It applies immediately.",
    body: h("div", { class: "form" }, field("Why", comment, "what changed and why")), submitLabel: "Save",
    submit: async (close) => {
      const saved = await api("PUT", "/policy", { body: { rules, classifications, comment: comment.value.trim() } });
      policyDraft.rules = null;
      policyDraft.classifications = null;
      close(); toast(`Policy saved (version ${saved.version})`); await render();
    } });
}

async function viewVersion(version) {
  try {
    const saved = await api("GET", `/policy/versions/${version}`);
    const body = h("div", { class: "stack" }, h("p", { class: "muted", style: "margin:0" }, `${saved.comment} · saved by ${saved.created_by}`),
      saved.rules.length ? saved.rules.map((rule) => h("div", {}, badge(rule.effect === "deny" ? "deny" : "require_approval", rule.effect === "deny" ? "Deny" : "Ask a person"),
        " ", h("b", {}, rule.description), ruleSentence(rule))) : h("p", {}, "No rules."),
      (saved.classifications || []).map((c) => h("div", {}, badge(c.sensitivity), " ", chips(c.resources, resourceLabel))));
    dialog({ title: `Policy version ${version}`, body, submitLabel: "Close", submit: async (close) => close() });
  } catch (error) { toast(error.message, true); }
}

function restoreDialog(version) {
  const comment = input({ value: `Restored version ${version}` });
  dialog({ title: `Go back to version ${version}?`, subtitle: "Its rules and labels apply again immediately.",
    body: h("div", { class: "form" }, field("Why", comment)), submitLabel: "Restore",
    submit: async (close) => {
      const saved = await api("POST", `/policy/versions/${version}/restore`, { body: { comment: comment.value.trim() || undefined } });
      policyDraft.rules = null;
      policyDraft.classifications = null;
      close(); toast(`Version ${version} restored as version ${saved.version}`); await render();
    } });
}

// --- Gateway --------------------------------------------------------------------------------

const decisionFilter = { decision: "", agent: "", limit: 100 };
const simulation = { agent: "", tool: "" };

/** A dropdown of suggestions in groups, plus "Type another…". Options marked as a prefix (e.g.
 * crm:accounts/) open a second dropdown of the known values under it (`fill`'s `known`, shown with
 * `labelOf`), whose "Type another…" opens a text box with the start filled in; with none known, the
 * text box opens directly. `.value()` is what to send. */
function choice(placeholder, labelOf = (v) => v) {
  const pick = h("select", {});
  const under = h("select", {});
  const text = input({ placeholder, class: "mono" });
  under.hidden = true;
  text.hidden = true;
  const box = h("div", { class: "choice" }, pick, under, text);
  let known = [];
  const syncText = (focus) => {
    const v = pick.value;
    text.hidden = v.startsWith("value:") || (v.startsWith("prefix:") && !under.hidden && under.value !== "other:");
    if (v.startsWith("prefix:")) text.value = v.slice(7);
    else if (v === "other:") text.value = "";
    if (focus && !text.hidden) text.focus();
  };
  const sync = (focus) => {
    const v = pick.value;
    const prefix = v.startsWith("prefix:") ? v.slice(7) : null;
    const items = prefix === null ? [] : known.filter((k) => k.startsWith(prefix) && k !== prefix);
    clear(under);
    if (items.length) {
      under.append(h("optgroup", { label: "Seen before" }, items.map((k) => h("option", { value: k, title: k }, labelOf(k)))),
        h("option", { value: "other:" }, "Type another…"));
    }
    under.hidden = !items.length;
    syncText(focus);
    if (focus && !under.hidden) under.focus();
  };
  pick.addEventListener("change", () => sync(true));
  under.addEventListener("change", () => syncText(true));
  box.fill = (groups, keep, knownValues = []) => {
    known = unique(knownValues).sort();
    const previous = keep ? pick.value : null;
    clear(pick);
    for (const [title, options] of groups) {
      if (!options.length) continue;
      pick.append(h("optgroup", { label: title }, options.map(([value, shown, prefix]) =>
        h("option", { value: (prefix ? "prefix:" : "value:") + value, title: value }, shown))));
    }
    pick.append(h("option", { value: "other:" }, "Type another…"));
    if (previous && [...pick.options].some((o) => o.value === previous)) pick.value = previous;
    sync(false);
  };
  box.value = () => {
    if (pick.value.startsWith("value:")) return pick.value.slice(6);
    if (!under.hidden && under.value !== "other:") return under.value;
    return text.value.trim();
  };
  return box;
}

function unique(values) { return [...new Set(values)]; }

/** The simulator, with dropdowns built from what the agent was given, what was delegated to it and
 * what it tried before. With `agent`, it is fixed to that agent (the agent's "Try a request" tab). */
function simulator({ agent: fixed } = {}) {
  const agents = state.agents.filter((a) => a.status !== "pending_review");
  if (!agents.length) return card(cardHead("Try a request"), empty("Approve an agent first."));
  const known = new Map();  // agent id -> {assigned, delegations, decisions}
  const about = (id) => {
    if (!known.has(id)) {
      known.set(id, Promise.all([
        api("GET", `/agents/${id}/tools`),
        api("GET", `/agents/${id}/delegations`, { query: { state: "active" } }),
        api("GET", "/gateway/decisions", { query: { agent_id: id, limit: 200 } }),
      ]).then(([assigned, delegations, decisions]) => ({ assigned, delegations, decisions })));
    }
    return known.get(id);
  };

  const agentPick = select(agents.map((a) => [a.id, `${a.name} (${a.environment})`]),
    fixed ? fixed.id : (agents.some((a) => a.id === simulation.agent) ? simulation.agent : agents[0].id));
  const toolPick = h("select", {});
  const action = choice("e.g. read");
  const resource = choice("e.g. crm:accounts/42", resourceLabel);
  // Data any agent was decided on: what the second Data dropdown offers under an area.
  let everyTried = null;
  const triedByAnyone = () => (everyTried ??= api("GET", "/gateway/decisions", { query: { limit: 500 } })
    .then((decisions) => decisions.map((d) => d.resource), () => []));
  const at = h("input", { type: "datetime-local" });
  const result = h("div", {}, h("div", { class: "empty" }, "Pick a request and press Try it."));

  const fillChoices = async () => {
    const info = await about(agentPick.value);
    const tool = state.tools.find((t) => t.name === toolPick.value);
    const can = tool ? tool.capabilities : [];
    const delegatedActions = info.delegations.flatMap((d) => d.actions);
    const otherActions = unique([...delegatedActions, ...state.tools.flatMap((t) => t.capabilities)]).filter((a) => !can.includes(a));
    action.fill([
      ["This tool can", can.map((a) => [a, actionLabel(a)])],
      ["Other actions (to see a refusal)", otherActions.map((a) => [a, actionLabel(a)])],
    ]);
    const exact = (patterns) => patterns.filter((p) => !p.endsWith("*"));
    const prefixes = (patterns) => patterns.filter((p) => p.endsWith("*") && p !== "*").map((p) => p.slice(0, -1));
    const tried = unique(info.decisions.filter((d) => !tool || d.tool === tool.name).map((d) => d.resource)).slice(0, 15);
    const delegated = unique(info.delegations.flatMap((d) => d.resources));
    const known = [...await triedByAnyone(), ...exact(delegated), ...exact(tool ? tool.resources : [])];
    resource.fill([
      ["Tried before", tried.map((r) => [r, resourceLabel(r)])],
      ["Allowed to this agent", [...exact(delegated).map((r) => [r, resourceLabel(r)]),
        ...prefixes(delegated).map((p) => [p, `${resourceLabel(p + "*")} (choose or type the rest)`, true])]],
      ["This tool works on", prefixes(tool ? tool.resources : []).filter((p) => !prefixes(delegated).includes(p))
        .map((p) => [p, `${resourceLabel(p + "*")} (choose or type the rest)`, true])],
    ], false, known);
  };
  const fillTools = async () => {
    const info = await about(agentPick.value);
    const given = info.assigned.map((t) => t.name);
    const others = state.tools.map((t) => t.name).filter((n) => !given.includes(n));
    const previous = toolPick.value || simulation.tool;
    clear(toolPick);
    for (const [title, names] of [["Given to this agent", given], ["Not given (to see a refusal)", others]]) {
      if (names.length) toolPick.append(h("optgroup", { label: title }, names.map((n) => h("option", { value: n, title: n }, toolLabel(n)))));
    }
    if ([...toolPick.options].some((o) => o.value === previous)) toolPick.value = previous;
    await fillChoices();
  };
  agentPick.addEventListener("change", () => { simulation.agent = agentPick.value; toolPick.value = ""; fillTools(); });
  toolPick.addEventListener("change", () => { simulation.tool = toolPick.value; fillChoices(); });
  fillTools().catch((error) => toast(error.message, true));

  const run = async (delegationOnly) => {
    const body = { action: action.value(), resource: resource.value() };
    if (!body.action || !body.resource) { clear(result).append(h("div", { class: "banner" }, "Choose an action and the data first.")); return; }
    if (at.value) body.at = new Date(at.value).toISOString();
    try {
      if (delegationOnly) {
        const check = await api("POST", `/agents/${agentPick.value}/check-authority`, { body });
        clear(result).append(decisionCard({ decision: check.allowed ? "allow" : "deny", reasons: [check.reason], ...body }));
      } else {
        clear(result).append(decisionCard(await api("POST", "/gateway/simulate", { body: { ...body, agent_id: agentPick.value, tool: toolPick.value } })));
      }
    } catch (error) { clear(result).append(h("div", { class: "banner" }, error.message)); }
  };

  return h("div", { class: "grid cols-2" },
    card(cardHead("Try a request", "What the gateway would decide. Nothing is carried out or recorded."),
      h("div", { class: "card-body form" },
        fixed ? null : field("Agent", agentPick),
        field("Tool", toolPick),
        h("div", { class: "two" }, field("Action", action), field("Data", resource)),
        h("details", { class: "technical" }, h("summary", {}, "More options"),
          h("div", { class: "form", style: "margin-top:10px" }, field("At another time", at, "past times use the rules in force then"),
            h("button", { type: "button", onclick: () => run(true) }, "Check only what people allowed"))),
        h("div", {}, h("button", { class: "primary", onclick: () => run(false) }, "Try it")))),
    h("div", {}, result));
}

/** #/gateway, or #/gateway/session/<id> for one session's requests (a link the scenario prints). */
async function gatewayPage(kind, value) {
  const session = kind === "session" && value ? value : "";
  const decisions = await api("GET", "/gateway/decisions", { query: { decision: decisionFilter.decision, agent_id: decisionFilter.agent,
    session_id: session, limit: decisionFilter.limit } });
  const agentPick = select([["", "All agents"], ...state.agents.map((a) => [a.id, `${a.name} (${a.environment})`])], decisionFilter.agent);
  agentPick.style.width = "auto";
  agentPick.addEventListener("change", () => { decisionFilter.agent = agentPick.value; render(); });

  return h("div", { class: "stack" },
    pageHead("Gateway", "Every action an agent tries is checked here first. Try a request yourself, or see what agents tried."),
    session ? null : simulator(),
    card(h("div", { class: "card-head" },
      segmented([["", "All"], ["allow", "Allowed"], ["require_approval", "Needs approval"], ["deny", "Denied"]], decisionFilter.decision,
        (v) => { decisionFilter.decision = v; render(); }),
      h("div", { class: "row" }, agentPick, h("button", { class: "small", onclick: () => render() }, "↻ Refresh"))),
    session ? h("div", { class: "banner" }, "One session: everything the agent tried during one run, newest first.",
      h("button", { class: "small", onclick: () => { location.hash = "#/gateway"; } }, "Show everything")) : null,
    decisionsTable(decisions)));
}

// --- Admin log ------------------------------------------------------------------------------

const activityFilter = { actor: "" };

const ADMIN_ACTIONS = {
  "agent.onboard": "Added an agent", "agent.approve": "Approved an agent", "agent.reject": "Rejected a registration",
  "agent.owner": "Changed an owner", "agent.status": "Changed a status", "key.bind": "Added a key",
  "key.revoke": "Revoked a key", "delegation.create": "Allowed an action", "delegation.revoke": "Withdrew an allowed action",
  "tool.register": "Added a tool", "tool.update": "Edited a tool", "tool.trust": "Reviewed a tool",
  "tool.assign": "Gave a tool", "tool.unassign": "Took a tool away", "policy.update": "Saved the policy",
  "policy.restore": "Restored an old policy",
};

const joinWith = (values, format) => (values || []).map(format).join(", ");
const grantText = (d) => `“${joinWith(d.actions, (a) => actionLabel(a).toLowerCase())}” on ${joinWith(d.resources, resourceLabel)}`;

const STATUS_MEANS = {
  active: "Switched it on: it can make requests again",
  inactive: "Paused it: every request it makes is refused until it is switched back on",
  disabled: "Disabled it: every request it makes is refused",
};
const TRUST_MEANS = {
  trusted: "Marked it as trusted: agents that were given it can use it, subject to their delegations and the policy",
  unknown: "Reset it to not reviewed: every use now needs a person's approval",
  suspicious: "Marked it as suspicious: every use now needs a person's approval",
  blocked: "Blocked it: every use is refused",
};

/** What an entry did, as a sentence a newcomer can follow. `entries` lets a withdrawal name what it withdrew. */
function actionDetails(entry, entries = []) {
  const d = entry.details || {};
  const was = "previous" in d ? ` (it was ${label(d.previous ?? "—").toLowerCase()})` : "";
  const why = d.reason ? ` Reason given: “${d.reason}”.` : "";
  switch (entry.action) {
    case "agent.onboard":
      return `Added the agent “${d.name}” in ${d.environment}, owned by ${d.owner}. It is active straight away.`;
    case "agent.approve":
      return `Approved the agent and confirmed ${d.owner} as its owner${d.claimed_owner && d.claimed_owner !== d.owner
        ? ` (it had claimed ${d.claimed_owner})` : ""}. It can now prove who it is and ask the gateway.`;
    case "agent.reject":
      return `Rejected the registration of “${d.name}” (${d.environment}) and deleted it. Its key can never be used again.`;
    case "agent.owner":
      return `Changed the owner from ${d.previous || "nobody"} to ${d.owner}.`;
    case "agent.status":
      return `${STATUS_MEANS[d.status] || label(d.status)}${was}.`;
    case "key.bind":
      return "Gave the agent a new key: it must sign every request with it.";
    case "key.revoke":
      return `Revoked one of the agent's keys: requests signed with it are refused from now on.${why}`;
    case "delegation.create":
      return `${d.delegator} allowed it to do ${grantText(d)}, for the task “${d.task}”, until ${when(d.expires_at)}.`;
    case "delegation.revoke": {
      const made = entries.find((e) => e.action === "delegation.create" && e.target_id === entry.target_id);
      const grant = made ? ` what ${made.details.delegator} had allowed for “${made.details.task}”` : " a delegation";
      return `Withdrew${grant}: the agent can no longer use that authority.${why}`;
    }
    case "tool.register":
      return `Registered ${d.kind === "mcp_server" ? "the MCP server" : "the tool"} “${d.description || entry.target_id}”` +
        `${d.provider ? ` from ${d.provider}` : ""}, which can do ${joinWith(d.capabilities, (a) => `“${actionLabel(a).toLowerCase()}”`)} ` +
        `on ${joinWith(d.resources, resourceLabel)}. Not reviewed yet: every use needs a person's approval until someone trusts it.`;
    case "tool.update":
      return d.trust_reset ? "Changed what the tool is or does. It was trusted, so it must be reviewed again before agents can use it freely."
        : "Changed the tool's details.";
    case "tool.trust":
      return `${TRUST_MEANS[d.trust_state] || label(d.trust_state)}${was}.${why}`;
    case "tool.assign":
      return `Gave the agent the tool “${toolLabel(d.tool)}”. It still needs a delegation before it may use it for anything.`;
    case "tool.unassign":
      return `Took the tool “${toolLabel(d.tool)}” away from the agent.`;
    case "policy.update":
      return `Saved policy version ${entry.target_id}: ${d.rules} rule${d.rules === 1 ? "" : "s"} and ${d.classifications} data ` +
        `label${d.classifications === 1 ? "" : "s"}, in force from now.${d.comment ? ` Why: “${d.comment}”.` : ""}`;
    case "policy.restore":
      return `Put the rules of policy version ${d.restored} back in force, saved as version ${entry.target_id}.` +
        `${d.comment ? ` Why: “${d.comment}”.` : ""}`;
    default:
      return Object.entries(d).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ");
  }
}

function targetLink(entry) {
  if (entry.target_type === "agent") return agentLink(entry.target_id);
  if (entry.target_type === "tool") return h("a", { href: `#/tools/${encodeURIComponent(entry.target_id)}`, title: entry.target_id }, toolLabel(entry.target_id));
  if (entry.target_type === "policy") return h("a", { href: "#/policy" }, `Policy version ${entry.target_id}`);
  if (entry.details && entry.details.agent_id) return agentLink(entry.details.agent_id);
  return h("span", { class: "small muted", title: entry.target_id }, entry.target_type);
}

async function activityPage() {
  const entries = await api("GET", "/admin/actions", { query: { actor: activityFilter.actor, limit: 500 } });
  const actors = [...new Set([state.actor, activityFilter.actor, ...entries.map((e) => e.actor)].filter(Boolean))].sort();
  const actorPick = select([["", "Everyone"], ...actors.map((a) => [a, a])], activityFilter.actor);
  actorPick.style.width = "auto";
  actorPick.addEventListener("change", () => { activityFilter.actor = actorPick.value; render(); });
  return h("div", { class: "stack" },
    pageHead("Admin log", "Every change an administrator made, and who made it. Looking around and trying requests are not listed."),
    card(h("div", { class: "card-head" }, h("h2", {}, `${entries.length === 500 ? "500+" : entries.length} change${entries.length === 1 ? "" : "s"}`),
      h("div", { class: "row" }, actorPick, h("button", { class: "small", onclick: () => render() }, "↻ Refresh"))),
    entries.length ? h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Who", "Did", "To", "What happened", "When"].map((t) => h("th", {}, t)))),
      h("tbody", {}, entries.map((e) => h("tr", {},
        h("td", {}, h("b", {}, e.actor)),
        h("td", { title: e.action }, ADMIN_ACTIONS[e.action] || e.action),
        h("td", {}, targetLink(e)),
        h("td", { class: "small" }, actionDetails(e, entries)),
        h("td", { class: "small muted", title: when(e.at) }, ago(e.at)))))))
      : empty("No changes recorded yet.")));
}

// --- People ---------------------------------------------------------------------------------

const peopleFilter = { show: "active" };

/** #/people, or #/people/<name> for one person: everyone whose authority agents act on (the
 * delegators of M3), what they allowed, to which agents, and how often agents relied on it. */
async function peoplePage(person) {
  const agents = state.agents.filter((a) => a.status !== "pending_review");
  const [perAgent, decisions] = await Promise.all([
    Promise.all(agents.map((a) => api("GET", `/agents/${a.id}/delegations`))),
    api("GET", "/gateway/decisions", { query: { limit: 500 } }),
  ]);
  const uses = new Map();  // delegation id -> {total, allowed}
  for (const d of decisions) {
    if (!d.delegation_id) continue;
    const u = uses.get(d.delegation_id) || { total: 0, allowed: 0 };
    u.total += 1;
    if (d.decision === "allow") u.allowed += 1;
    uses.set(d.delegation_id, u);
  }
  const inForce = (d) => d.state === "active" || d.state === "scheduled";
  const all = perAgent.flat().filter((d) => !person || d.delegator === person);
  const shown = all.filter((d) => peopleFilter.show === "all" || inForce(d));
  const byPerson = new Map();
  for (const d of shown) byPerson.set(d.delegator, [...(byPerson.get(d.delegator) || []), d]);
  const people = [...byPerson.keys()].sort((a, b) => a.localeCompare(b));

  const usedText = (d) => {
    const u = uses.get(d.id);
    if (!u) return "Not used yet";
    return `${u.total} request${u.total === 1 ? "" : "s"}, ${u.allowed} allowed`;
  };
  const personCard = (name) => {
    const list = byPerson.get(name).sort((a, b) => (inForce(b) - inForce(a)) || b.created_at.localeCompare(a.created_at));
    const active = list.filter(inForce);
    const agentCount = new Set(active.map((d) => d.agent_id)).size;
    return card(cardHead(name, active.length
      ? `${active.length} permission${active.length === 1 ? "" : "s"} in force, given to ${agentCount} agent${agentCount === 1 ? "" : "s"}`
      : "Nothing in force right now", person ? null : h("a", { href: `#/people/${encodeURIComponent(name)}`, class: "small" }, "Only this person →")),
    h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Agent", "For the task", "It may", "State", "Until", "Used by the agent"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((d) => h("tr", {},
        h("td", {}, agentLink(d.agent_id)),
        h("td", {}, d.task),
        h("td", { class: "small" }, chips(d.actions, actionLabel), h("span", { class: "muted" }, " on "), chips(d.resources, resourceLabel)),
        h("td", {}, badge(d.state), d.revocation_reason ? h("div", { class: "small muted" }, `“${d.revocation_reason}”`) : null),
        h("td", { class: "small", title: when(d.revoked_at || d.expires_at) }, d.revoked_at ? `withdrawn ${ago(d.revoked_at)}` : when(d.expires_at)),
        h("td", { class: "small" }, usedText(d))))))));
  };

  return h("div", { class: "stack" },
    pageHead(person ? `People › ${person}` : "People",
      "Everyone who gave an agent permission to act on their behalf, what they allowed and how often it was used. " +
      "The administrator who recorded a permission is in the Admin log.",
      person ? h("a", { href: "#/people", class: "small" }, "← Everyone") : null),
    h("div", { class: "row" }, segmented([["active", "In force"], ["all", "Including expired and withdrawn"]], peopleFilter.show,
      (v) => { peopleFilter.show = v; render(); })),
    people.length ? people.map(personCard)
      : card(cardHead(person || "Nobody yet"), empty(all.length ? "Nothing in force: choose “Including expired and withdrawn”."
        : "Nobody has given an agent permission yet. Do it from an agent's “What it may do” tab.")),
    h("p", { class: "small muted" }, "“Used by the agent” counts the latest 500 gateway decisions."));
}

// --- Start ----------------------------------------------------------------------------------

window.addEventListener("hashchange", () => render());
document.addEventListener("DOMContentLoaded", () => render());
