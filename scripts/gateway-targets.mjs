// One instance per authorization scope. Always pass the currently authorized
// records. Unversioned targets are keyed by immutable object identity.
import { filterTargets } from "../dist/transport.js";

const MAX_PROBES = 4;
const MAX_WAITING = 64;
const MAX_ENTRIES = 256;

// Timers can wake just before a high-resolution deadline. Both the
// worker and any earlier callers joining its probe must wait until due.
function atDeadline(deadline, expire) {
  let timer;
  function check() {
    const remaining = deadline - performance.now();
    if (remaining > 0) timer = setTimeout(check, Math.ceil(remaining));
    else expire();
  }
  check();
  return () => clearTimeout(timer);
}

function cacheKey(target) {
  const version = target.endpointVersion;
  return (typeof version === "string" && version.length > 0 && version.length <= 128) || Number.isSafeInteger(version)
    ? JSON.stringify([target.id, version]) : target;
}

export function createTargetDiscovery(probe, ttlMs = 5000, timeoutMs = 3000) {
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > 60000) throw new RangeError("Invalid probe TTL");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new RangeError("Invalid probe timeout");
  const cache = new Map();
  const pending = new Map();
  const queue = new Set();
  const running = new Set();
  let generation = 0;

  function finish(job, available) {
    if (pending.get(job.key) !== job) return;
    pending.delete(job.key);
    queue.delete(job);
    job.cancel?.();
    if (ttlMs && running.has(job) && !job.signal.aborted) {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(job.key, { available, expires: performance.now() + ttlMs });
    }
    job.resolve(available);
  }

  function pump() {
    while (queue.size && running.size < MAX_PROBES) {
      const [job] = queue;
      queue.delete(job);
      if (performance.now() >= job.deadline) {
        job.controller.abort();
        finish(job, false);
        continue;
      }
      running.add(job);
      Promise.resolve().then(() => job.signal.aborted ? false : probe(job.target, job.signal))
        .then(ok => complete(job, ok === true), () => complete(job, false));
    }
  }

  function complete(job, ok) {
    if (!running.has(job)) return;
    if (performance.now() >= job.deadline) job.controller.abort();
    finish(job, ok && !job.signal.aborted);
    running.delete(job);
    pump();
  }

  function lookup(target, deadline) {
    const key = cacheKey(target);
    const hit = cache.get(key);
    if (hit && performance.now() < hit.expires) return hit.available;
    cache.delete(key);
    const owner = pending.get(key);
    if (owner) {
      if (owner.deadline === deadline) return owner.result;
      if (owner.deadline > deadline) {
        // The worker may have joined a probe from a newer inventory.
        // Stop waiting at our deadline without cancelling that owner's work.
        return new Promise(resolve => {
          const cancel = atDeadline(deadline, () => resolve(false));
          owner.result.then(value => {
            cancel();
            resolve(performance.now() < deadline && value);
          });
        });
      }
      const epoch = generation;
      return owner.result.then(available => {
        if (!available && owner.signal.aborted && epoch === generation && performance.now() < deadline) {
          return lookup(target, deadline);
        }
        return available;
      });
    }
    if (queue.size >= MAX_WAITING) return false;
    const controller = new AbortController();
    const { promise: result, resolve } = Promise.withResolvers();
    const job = { target, key, deadline, result, resolve, controller, signal: controller.signal };
    pending.set(key, job);
    queue.add(job);
    job.cancel = atDeadline(deadline, () => {
      // Retain the slot until a non-cooperative probe has actually stopped.
      controller.abort();
      finish(job, false);
    });
    pump();
    return result;
  }

  async function discover(authorized) {
    const epoch = generation;
    const deadline = performance.now() + timeoutMs;
    const targets = filterTargets(authorized).filter(target => typeof target.id === "string" && target.id);
    const output = targets.map(({ id, label }) => ({ id, label: typeof label === "string" ? label : id, available: false }));
    let next = 0;
    async function worker() {
      while (epoch === generation && next < targets.length && performance.now() < deadline) {
        const index = next++;
        output[index].available = await lookup(targets[index], deadline);
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_PROBES, targets.length) }, worker));
    return output;
  }

  // A timed-out probe still occupies a slot until its worker stops.
  Object.defineProperty(discover, "stalled", {
    get: () => [...running].filter(job => job.signal.aborted).length,
  });

  // For the gateway supervisor after it terminates unresponsive probe workers.
  // Old callbacks must never resolve or populate an entry in a new generation.
  discover.reset = () => {
    generation++;
    for (const job of pending.values()) {
      job.controller.abort();
      finish(job, false);
    }
    running.clear();
    cache.clear();
  };
  return discover;
}

export function discoverTargets(authorized, probe) {
  return createTargetDiscovery(probe, 0)(authorized);
}
