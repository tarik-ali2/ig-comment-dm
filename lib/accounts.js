// Multi-account base: webhook ka entry.id -> kaunsa Instagram account. Token yahan se kabhi bahar (UI/API) nahi jata.
const tokenKind = (t) => (String(t || "").startsWith("EAA") ? "EAA" : "IGAA");

// EAA (Unified/Facebook login) -> graph.facebook.com v27.0 | IGAA (Instagram login) -> graph.instagram.com v21.0
function graphTarget(kind, env = process.env) {
  const fb = kind === "EAA";
  return {
    base: env.GRAPH_BASE || (fb ? "https://graph.facebook.com" : "https://graph.instagram.com"),
    version: env.GRAPH_VERSION || (fb ? "v27.0" : "v21.0"),
  };
}

// entry.id = account ka IG user ID. Match na ho aur sirf ek hi account ho to wahi (purana single-account behaviour).
function resolveAccount(accounts, entryId) {
  const live = accounts.filter((a) => a && a.enabled !== false);
  const id = entryId == null ? "" : String(entryId);
  const exact = id ? live.find((a) => String(a.ig_user_id) === id) : null;
  if (exact) return { account: exact, matched: true };
  if (live.length === 1) return { account: live[0], matched: false };
  return { account: null, matched: false };
}

// UI/API ke liye safe shape: token / token_enc kabhi nahi
const publicAccount = (a, primaryId) => ({
  id: a.id, username: a.username || "", ig_user_id: a.ig_user_id, token_kind: a.token_kind || a.kind || "",
  enabled: a.enabled !== false, primary: a.id === primaryId, created_at: a.created_at || null,
});

module.exports = { tokenKind, graphTarget, resolveAccount, publicAccount };
