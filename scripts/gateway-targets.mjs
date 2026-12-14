// Call only after authorizing the inventory for the signed-in user. Keep SSH
// aliases, listener paths and tags server-side. The probe gets an AbortSignal.
import { filterTargets } from "../dist/transport.js";

async function available(probe, target, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      resolve(false);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return (await Promise.race([deadline, probe(target, controller.signal)])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Create once per authorized inventory with immutable records. Replacing a
// record invalidates its entry. Each lookup retains the caller's target order.
export function createTargetDiscovery(probe, ttlMs = 5000, timeoutMs = 3000) {
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > 60000) throw new RangeError("Invalid probe TTL");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new RangeError("Invalid probe timeout");
  const cache = new WeakMap();
  const cached = target => {
    const hit = cache.get(target);
    if (hit && performance.now() < hit.expires) return hit.result;
    const entry = { expires: Infinity };
    entry.result = available(probe, target, timeoutMs)
      .finally(() => { entry.expires = performance.now() + ttlMs; });
    cache.set(target, entry);
    return entry.result;
  };
  return async authorized => {
    const targets = filterTargets(authorized).filter(target => typeof target.id === "string");
    const output = new Array(targets.length);
    let next = 0;
    async function worker() {
      while (next < targets.length) {
        const index = next++;
        const target = targets[index];
        const { id, label } = target;
        output[index] = { id, label: typeof label === "string" ? label : id, available: await cached(target) };
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    return output;
  };
}

export function discoverTargets(authorized, probe) {
  return createTargetDiscovery(probe, 0)(authorized);
}
