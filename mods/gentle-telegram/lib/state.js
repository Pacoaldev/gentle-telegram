// What the bridge remembers (S2, S7): the Telegram offset, the blockers it already sent, a bounded
// log for the view and the counters it shows. Plain JSON, so it can live in `shared` and survive a
// mod reload — and pure, so the bounds are testable instead of hoped for.

export const SEEN_MAX = 256;
export const EVENTS_MAX = 100;

/** How long a poller claim stays valid without a heartbeat. One long poll is 25 s. */
export const POLLER_TTL_MS = 45000;

const COUNTER_BY_KIND = { blocker: "seen", answered: "answered", order: "orders", error: "errors" };

export function createState() {
  return {
    offset: /** @type {number | null} */ (null),
    tokenKey: /** @type {string | null} */ (null),
    chatId: /** @type {number | null} */ (null),
    rateLimitUntil: /** @type {number | null} */ (null),
    bridges: /** @type {any[]} */ ([]),
    seen: /** @type {string[]} */ ([]),
    // Questions the session refused to take from the desktop: only its terminal answers them.
    terminalOnly: /** @type {string[]} */ ([]),
    events: /** @type {any[]} */ ([]),
    counters: { seen: 0, answered: 0, orders: 0, errors: 0 },
  };
}

/** A compact non-secret fingerprint of a bot token (its numeric bot id, or its head+tail). */
export function tokenFingerprint(token) {
  const t = typeof token === "string" ? token.trim() : "";
  if (!t) return null;
  const colon = t.indexOf(":");
  if (colon > 0) return `${t.slice(0, colon)}:${t.slice(-4)}`;
  return t.slice(0, 8);
}

/**
 * When the configured bot token changes, reset the previous bot's offset and rate-limit cooldown
 * so a new bot never inherits a stale 429 lockout or an incompatible update_id offset.
 */
export function syncTokenScope(state, token) {
  if (!state || typeof state !== "object") return false;
  const next = tokenFingerprint(token);
  if (!next || state.tokenKey === next) return false;
  const changed = state.tokenKey !== null && state.tokenKey !== undefined;
  state.tokenKey = next;
  if (changed) {
    state.offset = null;
    state.rateLimitUntil = null;
    state.chatId = null;
    if (Array.isArray(state.bridges)) state.bridges = [];
  }
  return changed;
}

/** True the first time a signature is seen; false every time after, until the memory evicts it. */
export function noteSeen(state, signature) {
  const sig = typeof signature === "string" ? signature : "";
  if (!sig) return false;
  if (state.seen.includes(sig)) return false;
  state.seen.push(sig);
  if (state.seen.length > SEEN_MAX) state.seen.splice(0, state.seen.length - SEEN_MAX);
  return true;
}

/** Newest first, bounded, and counted by kind for the header. */
export function pushEvent(state, event) {
  const ev = { at: new Date().toISOString(), ...event };
  state.events.unshift(ev);
  if (state.events.length > EVENTS_MAX) state.events.length = EVENTS_MAX;
  const kind = ev && typeof ev === "object" ? ev.kind : null;
  const counter = kind && kind in COUNTER_BY_KIND ? COUNTER_BY_KIND[/** @type {keyof typeof COUNTER_BY_KIND} */ (kind)] : null;
  if (counter) state.counters[counter] += 1;
  return ev;
}

/** The offset of the next update, so Telegram never hands the same one twice. */
export function advanceOffset(state, updates) {
  const ids = (Array.isArray(updates) ? updates : [])
    .map((update) => (Number.isInteger(update?.update_id) ? update.update_id : null))
    .filter((id) => id !== null);
  if (!ids.length) return state.offset;
  const next = Math.max(...ids) + 1;
  if (state.offset === null || next > state.offset) state.offset = next;
  return state.offset;
}

export function counters(state) {
  return { ...createState().counters, ...state?.counters };
}

/**
 * The log rows a saved state may carry back into a view: newest first, bounded, and only rows that
 * still say something. The log lives in the shared state because two views of the same bridge (the
 * dock card and the floating window) must show the same rows, and only one of them polls.
 */
export function sanitizeEvents(list, max = EVENTS_MAX) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const text = typeof row.text === "string" ? row.text : "";
    if (!text) continue;
    out.push({ ...row, at: typeof row.at === "string" ? row.at : "" });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The open question as it travels through the shared state: the view that polls writes it, and the
 * other view of the same bridge (the dock card next to the floating window) draws the same one.
 * Anything that cannot be drawn as a card with buttons is no pending question at all.
 */
export function sanitizePending(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const toolCallId = typeof value.toolCallId === "string" ? value.toolCallId : "";
  const question = typeof value.question === "string" ? value.question : "";
  if (!toolCallId || !question) return null;
  const options = (Array.isArray(value.options) ? value.options : [])
    .filter((option) => option && typeof option === "object" && typeof option.label === "string" && option.label.trim())
    .map((option) => ({ label: option.label, description: typeof option.description === "string" ? option.description : "" }));
  if (!options.length) return null;
  return {
    sessionId: typeof value.sessionId === "string" ? value.sessionId : "",
    sessionName: typeof value.sessionName === "string" ? value.sessionName : null,
    cwd: typeof value.cwd === "string" ? value.cwd : null,
    agentDir: typeof value.agentDir === "string" ? value.agentDir : null,
    toolCallId,
    question,
    header: typeof value.header === "string" ? value.header : null,
    state: typeof value.state === "string" ? value.state : null,
    options,
    terminalOnly: value.terminalOnly === true,
  };
}

/** A saved counter that is not a non-negative integer is not a count: the header keeps its zero. */
export function sanitizeCounters(value, base = createState().counters) {
  const saved = value && typeof value === "object" ? value : {};
  const out = { ...base };
  for (const key of Object.keys(base)) {
    const n = saved[key];
    if (Number.isInteger(n) && n >= 0) out[key] = n;
  }
  return out;
}

/**
 * Who may run the one `getUpdates` long poll Telegram allows: the holder of the claim, refreshed
 * every cycle, or whoever takes it over once the heartbeat goes quiet (a stranded loop from a
 * reloaded view never releases cleanly, so the TTL is the release). Returns the new claim, or null
 * when another live view owns the poll. Pure: the runtime stores the claim in `shared`.
 */
export function takePollerClaim(current, ownerId, now, ttlMs = POLLER_TTL_MS) {
  const owner = typeof ownerId === "string" && ownerId ? ownerId : null;
  if (!owner) return null;
  const held = current && typeof current === "object" ? current : null;
  const mine = held?.owner === owner;
  const at = Number.isFinite(held?.at) ? held.at : -Infinity;
  const stale = now - at > ttlMs;
  if (!mine && !stale) return null;
  return { owner, at: now };
}
