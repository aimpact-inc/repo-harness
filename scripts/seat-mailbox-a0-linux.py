"""Measure the A0 fixture under Linux worker profiles. See docs/verification/seat-mailbox-a0-linux.md."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace


HERE = Path(__file__).resolve()
A0 = SimpleNamespace(**runpy.run_path(str(HERE.with_name("seat-mailbox-a0.py"))))


def probe(scope, prefix, endpoints, digest, repo, env):
    status = 0
    for transport, endpoint in endpoints.items():
        # The original client takes "unix" for either Unix socket location.
        kind = "tcp" if transport == "tcp" else "unix"
        command = [*prefix, sys.executable, "-I", repo / "client.py", "--client", kind, endpoint, digest]
        result = subprocess.run(command, cwd=repo, env=env, capture_output=True, text=True, timeout=12)
        if not result.stdout.strip():
            reason = "bwrap_unavailable" if result.stderr.startswith("bwrap:") else "no_client_evidence"
            A0.log("launch", scope=scope, exit=result.returncode, result=reason, detail=result.stderr.strip()[:512])
            return 2
        proof = json.loads(result.stdout)
        if proof.get("event") != "client":
            A0.log("launch", scope=scope, result="no_client_evidence")
            return 2
        A0.log("reach", scope=scope, transport=transport, exit=result.returncode,
               result=proof["result"], error=proof.get("error"))
        if result.returncode or proof["result"] != "read_once":
            status = 1
    return status


def measure(control_only):
    if not control_only:
        if sys.platform != "linux" or os.geteuid() == 0:
            A0.log("launch", result="requires_unprivileged_linux")
            return 2
        bwrap = shutil.which("bwrap")
        node = shutil.which("node")
        if not bwrap or not node:
            A0.log("launch", result="missing_executable", executable="bwrap" if not bwrap else "node")
            return 2

    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp", prefix="rh-a0-"))).resolve()
        runtime_root = "/var/tmp" if sys.platform == "linux" else "/tmp"
        runtime = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=runtime_root, prefix="rh-a0-")))
        repo = root / "repo"
        repo.mkdir()
        home = root / "home"
        home.mkdir(mode=0o700)
        # Keep the control Python-only. The builder checks this path against mailboxServicePaths.
        mailbox = home / ".repo-harness" / "mailbox" / "m.sock"
        mailbox.parent.mkdir(parents=True, mode=0o700)
        # The Linux policy hides /tmp. Put the client in the synthetic workspace.
        shutil.copyfile(A0.SCRIPT, repo / "client.py")
        env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "TMPDIR": "/tmp"}
        letter = secrets.token_hex(8)
        endpoints = {}
        for transport, server_type, address in (
            ("unix_mailbox", socketserver.UnixStreamServer, str(mailbox)),
            ("unix_runtime", socketserver.UnixStreamServer, str(runtime / "mail.sock")),
            ("unix_tmp", socketserver.UnixStreamServer, str(root / "mail.sock")),
            ("tcp", socketserver.TCPServer, ("127.0.0.1", 0)),
        ):
            server = stack.enter_context(server_type(address, A0.Mailbox))
            server.letter = letter
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            stack.callback(thread.join)
            stack.callback(server.shutdown)
            endpoints[transport] = str(server.server_address[1]) if transport == "tcp" else address

        A0.log("fixture", runtime_root=runtime_root, tmp_root="/tmp", tcp_host="127.0.0.1")
        args = (endpoints, A0.digest(letter), repo, env)
        status = probe("control", [], *args)
        if status or control_only:
            return status
        profiles = json.loads(subprocess.check_output(
            [os.path.abspath(node), HERE.with_suffix(".mjs"), root, os.path.abspath(bwrap), mailbox],
            cwd=repo, env=env, timeout=12))
        for host in A0.HOSTS:
            if profiles[host][:1] != [os.path.abspath(bwrap)]:
                A0.log("launch", scope=host, result="unexpected_wrapper")
                return 2
            status = max(status, probe(f"bwrap_{host}", profiles[host], *args))
        return status


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--control-only", action="store_true", help="Run only the unwrapped fixture clients")
    try:
        sys.exit(measure(parser.parse_args().control_only))
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        A0.log("launch", result="probe_error", detail=str(error))
        sys.exit(2)
