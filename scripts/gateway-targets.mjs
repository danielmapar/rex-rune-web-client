// Gateway-side adapter. Call only after authorizing the inventory for the
// signed-in user. Keep SSH aliases, listener paths and tags server-side.
import { filterTargets } from "../dist/transport.js";

export async function discoverTargets(authorized, probe) {
  const targets = [];
  for (const target of filterTargets(authorized)) {
    const { id, label } = target;
    if (typeof id !== "string") continue;
    let available = false;
    try { available = (await probe(target)) === true; } catch { /* offline */ }
    targets.push({ id, label: typeof label === "string" ? label : id, available });
  }
  return targets;
}

// Create once per authorized inventory, with immutable target records.
// Keep successful and failed results briefly. Concurrent calls share a
// pending check. Replacing the record invalidates it without a global cache.
export function createTargetDiscovery(probe, ttlMs = 5000) {
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > 60000) throw new RangeError("Invalid probe TTL");
  const cache = new WeakMap();
  const cached = target => {
    const hit = cache.get(target);
    if (hit && performance.now() < hit.expires) return hit.result;
    const entry = { expires: Infinity };
    entry.result = Promise.resolve().then(() => probe(target))
      .finally(() => { entry.expires = performance.now() + ttlMs; });
    cache.set(target, entry);
    return entry.result;
  };
  return authorized => discoverTargets(authorized, cached);
}
