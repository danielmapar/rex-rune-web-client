// Isolated Rex instance launched by rex-ssh.py inside the disposable container.
// Exercise the shipped browser payload builders against the local control API.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getSessionWindows, getWindowId, rexRpc } from "../../dist/rex-schema.js";
import { closePolicy } from "../../dist/ui/closing.js";

function rpc({ method, payload }) {
  const result = execFileSync("rex", ["--autostart=false", "api", "call", method, JSON.stringify(payload)],
    { timeout: 8000, encoding: "utf8" });
  return result.trim() ? JSON.parse(result) : {};
}

const { api_revision: revision } = rpc({ method: "server.version", payload: {} });
assert.ok(revision >= 31);
const { session_id: src } = rpc(rexRpc.createSession("first"));
const { session_id: dst } = rpc(rexRpc.createSession("next"));
function windows(session_id) {
  return getSessionWindows(rpc({ method: "session.view", payload: { session_id } })).map(getWindowId);
}
const { window_id: moved } = rpc(rexRpc.newWindow(src, "move"));
const original = windows(dst);
rpc(rexRpc.transferWindow(src, moved, dst, null, false));
assert.ok(!windows(src).includes(moved));
assert.deepEqual(windows(dst), [...original, moved]);
for (const skip of [false, true]) {
  const policy = closePolicy(revision, 120, skip);
  assert.deepEqual(policy, revision >= 33 ? { undoable_for_secs: skip ? 600 : 120 } : { undoable: true });
  const { window_id: tab } = rpc(rexRpc.newWindow(src, "close"));
  rpc(rexRpc.closeWindow(src, tab, policy));
  assert.ok(!windows(src).includes(tab));
}
console.log("PASS Rex API", revision, "tab transfer, normal and idle-shell close fields");
const [last] = windows(src);
assert.equal(windows(src).length, 1);
rpc(rexRpc.transferWindow(src, last, dst, null, false));
assert.equal(windows(dst).at(-1), last);
console.log("PASS Rex API", revision, "last tab transfer");
assert.ok(rpc(rexRpc.listSessions()).sessions.some(s => s.session_id === src));
assert.ok(!windows(src).includes(last));
