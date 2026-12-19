#!/usr/bin/env python3
"""Measure no-model mailbox reach under production rh Seatbelt policies."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import errno
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading


HOSTS = ("claude", "codex", "pi", "agy")
SCRIPT = str(Path(__file__).resolve())
ARGV_HELPER = str(Path(__file__).resolve().with_name("seat-mailbox-a0-argv.mjs"))
PROTOCOL = "2025-11-25"
TIMEOUT = 5


def log(event, **fields):
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    print(json.dumps({"at": now, "event": event, **fields}), flush=True)


def wire(stream, **fields):
    stream.write((json.dumps({"jsonrpc": "2.0", **fields}) + "\n").encode())
    stream.flush()


class Mailbox(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(TIMEOUT)
        # The initialize and read-once mail_read cases come from the owner's
        # mailbox_probe.py and check_stdio.py. Each connection gets a test letter.
        letter = self.server.letter
        for expected in ("initialize", "tools/call", "tools/call"):
            line = self.rfile.readline(4096)
            if not line:
                return
            request = json.loads(line)
            if request.get("method") != expected:
                return
            if expected == "initialize":
                result = {
                    "protocolVersion": PROTOCOL,
                    "serverInfo": {"name": "rh-mail-probe", "version": "0.1.0"},
                    "capabilities": {"tools": {}},
                }
            elif request.get("params") == {"name": "mail_read"}:
                result = {"content": [{"type": "text", "text": letter}]}
                letter = "EMPTY"
            else:
                return
            wire(self.wfile, id=request["id"], result=result)


def digest(letter):
    return hashlib.sha256(letter.encode()).hexdigest()


def read_mail(transport, endpoint, expected_digest):
    if transport == "unix":
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        address = endpoint
    else:
        connection = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        address = ("127.0.0.1", int(endpoint))
    try:
        with connection:
            connection.settimeout(TIMEOUT)
            connection.connect(address)
            with connection.makefile("rwb") as stream:
                def rpc(request_id, method, params):
                    wire(stream, id=request_id, method=method, params=params)
                    reply = json.loads(stream.readline(4096))
                    if reply.get("id") != request_id:
                        raise ValueError("reply id")
                    return reply["result"]

                info = rpc(1, "initialize", {
                    "clientInfo": {"name": "rh-a0", "version": "1"},
                    "protocolVersion": PROTOCOL,
                })
                first = rpc(2, "tools/call", {"name": "mail_read"})
                second = rpc(3, "tools/call", {"name": "mail_read"})
                if (info["serverInfo"]["name"] != "rh-mail-probe"
                        or info["protocolVersion"] != PROTOCOL
                        or digest(first["content"][0]["text"]) != expected_digest
                        or second["content"][0]["text"] != "EMPTY"):
                    raise ValueError("mail fixture mismatch")
    except OSError as error:
        log("client", result="socket_error", error=errno.errorcode.get(error.errno, type(error).__name__))
        return 1
    except (ValueError, KeyError, IndexError, TypeError):
        log("client", result="invalid_mail_reply")
        return 1
    log("client", result="read_once", pid=os.getpid(), ppid=os.getppid(),
        seatbelt_marker=os.environ.get("REPO_HARNESS_SEAT_SANDBOX") == "darwin")
    return 0


def run(argv, timeout=45):
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout)


def seat_prefix(host):
    result = run(["bun", ARGV_HELPER, host])
    if result.returncode:
        log("launch", host=host, result="argv_helper_failed", exit=result.returncode)
        return None
    plan = json.loads(result.stdout)
    argv = plan.pop("argv")
    seat = plan["seat"]
    if plan["runtime"] != host or argv[:2] != ["/usr/bin/sandbox-exec", "-f"]:
        log("launch", host=host, seat=seat, result="unexpected_route_or_wrapper", runtime=plan["runtime"])
        return None
    if plan["source"] == "worker_profile":
        log("profile", **plan)
        return argv
    runtime_index = argv.index(host, 3)
    host_args = argv[runtime_index + 1:]
    log("launch", host=host, seat=seat, result="seatbelt_argv",
        pi_no_mcp="--no-mcp" in host_args, pi_builtin_mcp="builtin:mcp" in host_args,
        pi_managed_extensions="--no-extensions" in host_args and "-e" in host_args,
        codex_outer_seatbelt="danger-full-access" in host_args)
    return argv[:runtime_index]


def probe(scope, prefix, endpoints, letter):
    reached = True
    for transport, endpoint in endpoints.items():
        result = run([*prefix, sys.executable, SCRIPT, "--client", transport, endpoint, digest(letter)], 12)
        if result.stdout.strip():
            proof = json.loads(result.stdout)
            proof.pop("event")
            proof.pop("at")
        else:
            proof = {"result": "sandbox_apply_denied" if "sandbox_apply:" in result.stderr else "no_client_evidence"}
        log("reach", scope=scope, transport=transport, exit=result.returncode, **proof)
        reached &= result.returncode == 0 and proof["result"] == "read_once"
    return reached


def measure(control_only):
    letter = secrets.token_hex(8)
    with ExitStack() as stack:
        scratch = stack.enter_context(tempfile.TemporaryDirectory(prefix="rh-a0-", dir="/tmp"))
        socket_path = str(Path(scratch).resolve() / "mail.sock")
        unix = stack.enter_context(socketserver.UnixStreamServer(socket_path, Mailbox))
        tcp = stack.enter_context(socketserver.TCPServer(("127.0.0.1", 0), Mailbox))
        for server in (unix, tcp):
            server.letter = letter
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            stack.callback(thread.join)
            stack.callback(server.shutdown)
        endpoints = {"unix": socket_path, "tcp": str(tcp.server_address[1])}
        log("fixture", pid=os.getpid(), unix_root="/private/tmp", tcp_host="127.0.0.1")
        if not probe("control_same_enclosing_sandbox", [], endpoints, letter):
            return 1
        if control_only:
            return 0

        reached = True
        for host in HOSTS:
            if host in ("codex", "pi"):
                version = run([host, "--version"]) if shutil.which(host) else None
                log("version", host=host, value=version.stdout.strip() if version and version.returncode == 0 else None)
            prefix = seat_prefix(host)
            if prefix is None:
                reached = False
                continue
            reached = probe(f"seatbelt_{host}", prefix, endpoints, letter) and reached

        # Run this separately. Codex uses the OS wrapper for rh macOS seats.
        codex = ["codex", "sandbox", "-c", 'sandbox_mode="workspace-write"',
                 "-c", "sandbox_workspace_write.network_access=false", "--"]
        reached = probe("codex_workspace_write_network_off", codex, endpoints, letter) and reached
        return 0 if reached else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--control-only", action="store_true", help="Run the fixture without launching a seat sandbox")
    parser.add_argument("--client", nargs=3, metavar=("TRANSPORT", "ENDPOINT", "LETTER_DIGEST"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    sys.exit(read_mail(*args.client) if args.client else measure(args.control_only))
