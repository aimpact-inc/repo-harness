#!/usr/bin/env python3
"""Observe Claude Channel consent or Pi MCP inventory in a disposable rh seat."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time


SCRIPT = Path(__file__).resolve()
ARGV_HELPER = SCRIPT.with_name("seat-mailbox-a0-argv.mjs")
PI_OBSERVER = """
import { writeFileSync } from 'node:fs';

export default function (pi) {
  pi.on('session_start', () => {
    setTimeout(() => {
      const all = pi.getAllTools();
      const active = new Set(pi.getActiveTools());
      const isMcp = name => /^mcp__|^(list|read)_mcp_/.test(name);
      const mcp = all.filter(tool => isMcp(tool.name) || tool.sourceInfo?.path?.startsWith('builtin:mcp'));
      writeFileSync(new URL('./pi-inventory.json', import.meta.url), JSON.stringify({
        pid: process.pid, seatbelt_marker: process.env.REPO_HARNESS_SEAT_SANDBOX === 'darwin',
        registered: all.length, active: active.size,
        mcp_registered: mcp.length,
        mcp_active: [...active].filter(name => isMcp(name) || mcp.some(tool => tool.name === name)).length,
      }));
    }, 1000);
  });
}
"""


def log(event, **fields):
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    print(json.dumps({"at": now, "event": event, **fields}), flush=True)


def run(argv, timeout=15):
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=True).stdout


def channel_client(marker):
    Path(marker).write_text("started")
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        response = {"jsonrpc": "2.0", "id": request["id"]}
        if method == "initialize":
            response["result"] = {
                "protocolVersion": request["params"]["protocolVersion"],
                "serverInfo": {"name": "rh-a0-channel", "version": "1"},
                "capabilities": {"experimental": {"claude/channel": {}}, "tools": {}},
            }
            Path(marker).write_text("initialized")
        elif method == "tools/list":
            response["result"] = {"tools": []}
        elif method == "ping":
            response["result"] = {}
        else:
            response["error"] = {"code": -32601, "message": "Method not found"}
        print(json.dumps(response), flush=True)


def launch_args(host, scratch):
    options = ["--startup"] if host == "claude" else []
    plan = json.loads(run(["bun", str(ARGV_HELPER), host, *options], 30))
    if not isinstance(plan, dict):
        raise ValueError("expected an argv plan object")
    seat = plan.get("seat")
    argv = plan.get("argv")
    if (not isinstance(seat, str) or plan.get("source") != "seat_argv" or plan.get("runtime") != host
            or not isinstance(argv, list) or not all(isinstance(value, str) for value in argv)
            or argv[:2] != ["/usr/bin/sandbox-exec", "-f"]):
        raise ValueError("expected the production macOS seat argv")
    runtime = argv.index(host, 3)
    args = argv[runtime + 1:]
    if host == "claude":
        consent_options = {"--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode"}
        fixed_options = {"--mcp-config", "--dangerously-load-development-channels"}
        if "--strict-mcp-config" not in args or (consent_options | fixed_options).intersection(args):
            raise ValueError("Claude probe requires strict MCP and the default permission mode")
        server = {"command": sys.executable, "args": [str(SCRIPT), "--channel-client", str(scratch / "channel.state")]}
        args.extend(["--permission-mode", "default", "--mcp-config", json.dumps({"mcpServers": {"rh-a0-channel": server}}),
                     "--dangerously-load-development-channels", "server:rh-a0-channel"])
    else:
        if args.count("builtin:mcp") > 1:
            raise ValueError("unexpected Pi MCP argument")
        if "builtin:mcp" in args:
            index = args.index("builtin:mcp")
            if index == 0 or args[index - 1] != "-e":
                raise ValueError("unexpected Pi MCP argument")
            del args[index - 1:index + 1]
        if "--no-mcp" not in args:
            args.append("--no-mcp")
        if "--no-approve" in args or "--session-dir" in args:
            raise ValueError("unexpected Pi probe argument")
        observer = scratch / "pi-observer.mjs"
        observer.write_text(PI_OBSERVER)
        args.extend(["--no-approve", "--session-dir", str(scratch / "sessions"), "-e", str(observer)])
    log("launch", host=host, seat=seat, source="seat_argv",
        probe_flag="default_permission_development_channel" if host == "claude" else "--no-mcp")
    return [*argv[:runtime + 1], *args]


def claude_observation(terminal, scratch, state):
    screen = run(["hc", "read", terminal]).lower()
    marker = scratch / "channel.state"
    client = marker.read_text() if marker.exists() else "not_started"
    if "i am using this for local development" in screen:
        return {"result": "development_channel_confirmation", "client": client}
    if "trust this folder" in screen or "trust the files in this folder" in screen:
        return {"result": "folder_trust_confirmation", "client": client}
    if "new mcp server found" in screen:
        return {"result": "mcp_consent_confirmation", "client": client}
    if "blocked by org policy" in screen:
        return {"result": "organization_policy_block", "client": client}
    if state == "idle" and client == "initialized":
        return {"result": "channel_client_ready", "client": client}
    return None


def observe(host):
    with tempfile.TemporaryDirectory(prefix="rh-a0-start-", dir="/tmp") as directory:
        scratch = Path(directory).resolve()
        argv = launch_args(host, scratch)
        name = f"a0-{host}-{secrets.token_hex(4)}"
        started = json.loads(run(["hc", "run", "--bg", "--json", "--no-parent", "--no-notify", "--name", name,
                                  "--cwd", os.getcwd(), "/usr/bin/env", f'PATH={os.environ["PATH"]}', *argv]))
        terminal = started["address"]
        try:
            state = None
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                pane = json.loads(run(["hc", "get", terminal, "--json"]))
                state = (pane.get("status") or {}).get("state")
                if pane["turn"] or pane["state"] == "finished":
                    log("startup", host=host, result="unexpected_turn" if pane["turn"] else "seat_exited",
                        turn=pane["turn"], exit=pane.get("exit_code"))
                    return 1
                inventory = scratch / "pi-inventory.json"
                if host == "claude":
                    observation = claude_observation(terminal, scratch, state)
                elif inventory.exists() and state == "idle":
                    observation = {"result": "inventory", **json.loads(inventory.read_text())}
                else:
                    observation = None
                if observation is not None:
                    log("startup", host=host, terminal=terminal, status=state, turn=pane["turn"], **observation)
                    return 0
                time.sleep(0.4)
            log("startup", host=host, result="no_startup_evidence", status=state, turn=pane["turn"])
            return 1
        finally:
            stopped = json.loads(run(["hc", "kill", terminal, "--json"]))
            log("closed", host=host, terminal=terminal, state=stopped["state"], turn=stopped["turn"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", choices=("claude", "pi"), nargs="?")
    parser.add_argument("--channel-client", metavar="MARKER", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.channel_client is not None:
        channel_client(args.channel_client)
    elif args.host is not None:
        try:
            sys.exit(observe(args.host))
        except (subprocess.SubprocessError, ValueError, OSError, KeyError) as error:
            log("probe_error", host=args.host, error=type(error).__name__)
            sys.exit(1)
    else:
        parser.error("a host is required")
