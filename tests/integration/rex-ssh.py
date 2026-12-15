"""Run only in the disposable offline container documented in RELEASE-COVERAGE."""
import json
import os
import sys
from pathlib import Path
import socket
import subprocess as sp
import tempfile
import time


def wait_for(process, condition):
    for _ in range(200):
        if process.poll() is not None:
            raise RuntimeError("fixture process exited early")
        if condition():
            return
        time.sleep(0.05)
    raise TimeoutError("fixture did not become ready")


def status(*args):
    return json.loads(sp.check_output(["rex", *args, "server", "status", "--json", "--autostart=false"], timeout=12))


def run(base):
    for key in ["host", "client"]:
        sp.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", base / key], check=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    (base / "known_hosts").write_text(f"[127.0.0.1]:{port} " + (base / "host.pub").read_text())
    (base / "status").write_text("""#!/bin/sh
[ "$SSH_ORIGINAL_COMMAND" = 'rex server status --json --autostart=false' ] || exit 1
exec /usr/local/bin/rex server status --json --autostart=false
""")
    (base / "status").chmod(0o700)
    (base / "server").write_text(f"""Port {port}
ListenAddress 127.0.0.1
PidFile {base}/pid
HostKey {base}/host
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AuthorizedKeysFile {base}/client.pub
ForceCommand {base}/status
PermitTTY no
AllowTcpForwarding local
AllowStreamLocalForwarding local
X11Forwarding no
AllowAgentForwarding no
""")
    (base / "config").write_text(f"""Host local-test
 HostName 127.0.0.1
 Port {port}
 IdentitiesOnly yes
 IdentityAgent none
 IdentityFile {base}/client
 UserKnownHostsFile {base}/known_hosts
 GlobalKnownHostsFile /dev/null
""")
    (base / "ssh").write_text(f'#!/bin/sh\nexec /usr/bin/ssh -F {base}/config "$@"\n')
    (base / "ssh").chmod(0o700)
    processes = []
    try:
        rex = sp.Popen(["rex", "server", "run", "--no-fs", "--restore=false"], stderr=sp.DEVNULL,
                       env={**os.environ, "REX_CONFIG": str(Path(__file__).with_name("init.lua").resolve())})
        processes.append(rex)
        wait_for(rex, (Path.home() / ".local/state/rex/run/server.sock").exists)
        direct = status()
        server = sp.Popen(["/usr/sbin/sshd", "-e", "-D", "-f", base / "server"])
        processes.append(server)
        wait_for(server, (base / "pid").exists)
        dest = base / "local.sock"
        child = sp.Popen(["node", "scripts/forward-rex.mjs", "local-test", dest],
                         env={**os.environ, "PATH": str(base) + ":" + os.environ["PATH"]})
        processes.append(child)
        wait_for(child, dest.is_socket)
        forwarded = status("--server", "unix://" + str(dest))
        assert direct["instance_id"] == forwarded["instance_id"]
        sp.run(["node", "tests/integration/server.mjs"], timeout=45, check=True)
        timeout = 660 if os.environ.get("REX_TEST_HOLDS") == "1" else 25
        sp.run(["node", "tests/integration/control.mjs"], timeout=timeout, check=True)
        assert dest.stat().st_mode & 0o077 == 0
        # Confirm a different user cannot connect, even with the path.
        sp.run([sys.executable, "-c", """
import socket, sys
with socket.socket(socket.AF_UNIX) as sock:
    try:
        sock.connect(sys.argv[1])
    except PermissionError:
        sys.exit(0)
    sys.exit("forwarded socket accessible to another user")
""", dest], user="nobody", group="nogroup", extra_groups=[], check=True, timeout=5)
        print("PASS Rex", forwarded["rex_version"], "revision", forwarded["api_revision"],
              "command-only SSH discovery and server identity over forwarded Unix socket")
    finally:
        for process in reversed(processes):
            process.terminate()
            process.wait(timeout=8)


if __name__ == "__main__":
    if os.geteuid() != 0 or set(os.listdir("/sys/class/net")) != {"lo"} or not Path("/run/rex-test").exists():
        raise SystemExit("Use an isolated container with --network=none")
    with tempfile.TemporaryDirectory(dir="/run/rex-test") as directory:
        run(Path(directory))
