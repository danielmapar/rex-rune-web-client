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
