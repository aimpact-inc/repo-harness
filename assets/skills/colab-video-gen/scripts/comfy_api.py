"""Queue one ComfyUI API-format workflow and wait for its outputs.

Runs ON the Colab VM next to the ComfyUI server (start it with colab_job.sh spawn).
Env:
  WORKFLOW   path to the workflow exported with "Export (API)" (required)
  OVERRIDES  optional JSON: {"<node_id>": {"<input>": value}}, e.g. a seed, prompt,
             frame count or input image name for a short trial run
  RESULT     where to write the result JSON (default /content/out/result.json)
  SERVER     default http://127.0.0.1:8188
Exit 0 on success; the result JSON lists output files under /content/out.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

SERVER = os.environ.get("SERVER", "http://127.0.0.1:8188")
RESULT = os.environ.get("RESULT", "/content/out/result.json")


def call(path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(SERVER + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def wait_for_server(deadline):
    while time.time() < deadline:
        try:
            return call("/system_stats")
        except (urllib.error.URLError, ConnectionError):
            time.sleep(5)
    sys.exit("COMFY_NOT_READY: server did not answer /system_stats")


workflow = json.load(open(os.environ["WORKFLOW"]))
if "nodes" in workflow:
    sys.exit("WORKFLOW_NOT_API_FORMAT: export it with 'Export (API)', not the UI save format")
for node_id, inputs in json.loads(os.environ.get("OVERRIDES") or "{}").items():
    if node_id not in workflow:
        sys.exit(f"OVERRIDE_UNKNOWN_NODE: {node_id}")
    workflow[node_id]["inputs"].update(inputs)

stats = wait_for_server(time.time() + 600)
try:
    queued = call("/prompt", {"prompt": workflow, "client_id": str(uuid.uuid4())})
except urllib.error.HTTPError as err:
    sys.exit(f"PROMPT_REJECTED: {err.read().decode(errors='replace')[:2000]}")
prompt_id = queued["prompt_id"]
print("QUEUED", prompt_id, flush=True)

started = time.time()
while True:
    entry = call(f"/history/{prompt_id}").get(prompt_id)
    if entry and entry.get("status", {}).get("completed") is not None:
        break
    if int(time.time() - started) % 60 < 10:
        print(f"WAITING {int(time.time() - started)}s", flush=True)
    time.sleep(10)

status = entry["status"]
files = []
for node_id, output in entry.get("outputs", {}).items():
    for items in output.values():
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict) and "filename" in item:
                    files.append(os.path.join("/content/out", item.get("subfolder", ""), item["filename"]))
result = {
    "promptId": prompt_id,
    "status": status.get("status_str"),
    "seconds": round(time.time() - started, 1),
    "files": files,
    "messages": status.get("messages", [])[-5:],
    "gpu": [d.get("name") for d in stats.get("devices", [])],
}
json.dump(result, open(RESULT, "w"), ensure_ascii=False, indent=2)
print(json.dumps(result, ensure_ascii=False))
sys.exit(0 if status.get("status_str") == "success" and files else 1)
