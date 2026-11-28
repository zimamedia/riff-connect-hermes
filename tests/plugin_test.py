"""Plugin 0.3.0: riff_connect_pair sends the name Riff gave this agent, saves the agent it paired
as, and reports this agent's own link (Worker 0.4.0 lists agents). Runs against a stand-in
Worker on 127.0.0.1; no Hermes needed.

    python3 tests/plugin_test.py
"""
import importlib.util
import json
import os
import pathlib
import stat
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HOME = tempfile.mkdtemp()
os.environ["HERMES_HOME"] = HOME
os.environ.pop("RIFF_CONNECT_URL", None)
os.environ.pop("RIFF_CONNECT_CODE", None)

spec = importlib.util.spec_from_file_location("riff_connect_hermes", pathlib.Path(__file__).resolve().parents[1] / "__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
plugin.time.sleep = lambda s: None  # the wait for the link is not what this tests

passed = failed = 0


def eq(name, got, want):
    global passed, failed
    if got == want:
        passed += 1
    else:
        failed += 1
        print("FAIL", name, json.dumps(got), "want", json.dumps(want))


bodies = []
agents = []


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        bodies.append(body)
        if self.path != "/pair/hermes":
            return self._send(404, {"error": "Not found."})
        if body.get("code") != "K7QM-4AGT":
            return self._send(403, {"error": "That code is not right or has expired."})
        slug = "hermes-office" if body.get("agent") == "Hermes (office)" else "hermes"
        return self._send(200, {"protocol": 1, "hermesKey": "hk_test_" + slug, "agent": slug, "name": body.get("agent") or "Hermes"})

    def do_GET(self):
        return self._send(200, {"name": "riff-inbox", "version": "0.4.0", "hermes": {"connected": True}, "agents": agents})


srv = HTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = "http://127.0.0.1:%d" % srv.server_address[1]

# The schema asks for the name, and only address and code are required.
pair = next(s for s in plugin.SCHEMAS if s["name"] == "riff_connect_pair")
eq("schema", [sorted(pair["parameters"]["properties"]), pair["parameters"]["required"]], [["address", "code", "name"], ["address", "code"]])

# A second agent on the connector: the name goes to the Worker; the agent and name are saved.
agents[:] = [{"slug": "mini", "connected": True}, {"slug": "hermes-office", "connected": True}]
out = json.loads(plugin._connect_pair({"address": URL, "code": "K7QM-4AGT", "name": "Hermes (office)"}))
eq("sends the name as the agent it wants", bodies[-1].get("agent"), "Hermes (office)")
eq("says it is connected, by name", out.get("result", "").startswith('Paired and connected as "Hermes (office)"'), True)
saved = json.loads((pathlib.Path(HOME) / "riff-connect-hermes.json").read_text())
eq("saves the agent and name with the key", [saved["agent"], saved["name"], saved["key"], saved["url"]], ["hermes-office", "Hermes (office)", "hk_test_hermes-office", URL])
eq("the saved file is private", stat.S_IMODE(os.stat(pathlib.Path(HOME) / "riff-connect-hermes.json").st_mode), 0o600)

# This agent's own link counts, not another agent's.
agents[:] = [{"slug": "mini", "connected": True}, {"slug": "hermes-office", "connected": False}]
out = json.loads(plugin._connect_pair({"address": URL, "code": "K7QM-4AGT", "name": "Hermes (office)"}))
eq("another agent being up isn't this one being up", out.get("result", "").startswith("Paired with"), True)

# No name (Riff 1.1.1 messages): nothing extra is sent.
out = json.loads(plugin._connect_pair({"address": URL, "code": "K7QM-4AGT"}))
eq("no name: no agent field", "agent" in bodies[-1], False)

# A wrong code: the hint to ask Riff for a new one.
out = json.loads(plugin._connect_pair({"address": URL, "code": "WRONG-CODE", "name": "x"}))
eq("wrong code", "New code" in out.get("error", ""), True)

# Missing parts and a plain-http address are refused before anything is sent.
n = len(bodies)
eq("needs both", "Give both" in json.loads(plugin._connect_pair({"address": URL}))["error"], True)
eq("https only", json.loads(plugin._connect_pair({"address": "http://example.com", "code": "x"}))["error"], "The address must start with https://")
eq("nothing sent for those", len(bodies), n)

srv.shutdown()
print("plugin: %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
