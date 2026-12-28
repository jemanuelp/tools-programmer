#!/usr/bin/env python3
"""Probe native transcript delivery with disposable OpenCode and a fake provider."""

import argparse
import base64
import contextlib
import http.server
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request


DIFF = "diff --git a/demo.txt b/demo.txt\n-old\n+new"
REPORT = "Synthetic review report: one required reviewer completed; no findings."


@contextlib.contextmanager
def fake_provider(observed_tools=None, observed_results=None):
    calls = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            offered = {
                tool.get("function", {}).get("name") for tool in payload.get("tools", [])
                if isinstance(tool, dict)
            }
            if observed_tools is not None:
                observed_tools.update(offered)
            reviewer_input = next((
                message["content"] for message in payload["messages"]
                if message["role"] == "user" and DIFF.splitlines()[0] in str(message.get("content"))
            ), None)
            reviewer = reviewer_input is not None
            reply = REPORT if reviewer else "Received."
            if isinstance(reviewer_input, str) and "\nLAB_REPORT_JSON=" in reviewer_input:
                reply = reviewer_input.split("\nLAB_REPORT_JSON=", 1)[1]
            elif reviewer and "Return only JSON: an array" in str(reviewer_input):
                if payload.get("tools") or payload.get("functions"):
                    self.send_error(400, "Reviewer generation must be tool-free")
                    return
                invalid = ("LAB_EMPTY_EVIDENCE" in str(reviewer_input) or
                           ("LAB_PARTIAL_REVIEW" in str(reviewer_input) and
                            "as review/risk." in str(reviewer_input)))
                evidence = [] if invalid else ["Synthetic diff inspected"]
                reply = json.dumps([{"id": "C1", "status": "met", "evidence": evidence, "checks": []}])
            calls.append("reviewer" if reviewer else "origin")
            last = payload["messages"][-1]
            last_text = last.get("content")
            if observed_results is not None and last["role"] == "tool":
                observed_results.append(last_text)
            requested_tool, arguments = None, {}
            if last["role"] == "user" and isinstance(last_text, str):
                if last_text == "LAB_RECOVER":
                    requested_tool = "tools_programmer_review_status"
                elif last_text.startswith("LAB_OPEN_REVIEW "):
                    requested_tool = "tools_programmer_chat_review"
                    arguments = {"pr": int(last_text.split()[-1])}
            delta, finish = {"role": "assistant", "content": reply}, "stop"
            if requested_tool is not None and requested_tool in offered:
                delta = {"role": "assistant", "tool_calls": [{
                    "index": 0, "id": "call_" + secrets.token_hex(6), "type": "function",
                    "function": {"name": requested_tool, "arguments": json.dumps(arguments)},
                }]}
                finish = "tool_calls"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, finish in (
                (delta, None),
                ({}, finish),
            ):
                chunk = {
                    "id": "chatcmpl-lab",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "lab-model",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                }
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", calls
        finally:
            server.shutdown()
            thread.join()


class Lab:
    def __init__(self, binary, root, provider_url):
        self.binary = binary
        self.root = root
        self.password = secrets.token_hex(24)
        self.env = {
            "HOME": str(root),
            "TMPDIR": str(root),
            "PATH": os.defpath,
            "OPENCODE_SERVER_PASSWORD": self.password,
            "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_DISABLE_AUTOUPDATE": "1",
            "HTTP_PROXY": "http://127.0.0.1:1",
            "HTTPS_PROXY": "http://127.0.0.1:1",
            "NO_PROXY": "127.0.0.1",
            **{f"XDG_{key}_HOME": str(root / key) for key in ("CONFIG", "DATA", "CACHE", "STATE")},
        }
        (root / "opencode.json").write_text(json.dumps({
            "providers": {
                "lab": {
                    "name": "Synthetic provider",
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {"baseURL": provider_url, "apiKey": "synthetic"},
                    "models": {"lab-model": {"name": "Synthetic model"}},
                },
            },
        }))
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(self, route, body=None, *, method=None):
        request = urllib.request.Request(
            self.url + route,
            data=None if body is None else json.dumps(body).encode(),
            method=method,
            headers={
                "Authorization": "Basic " + base64.b64encode(
                    f"opencode:{self.password}".encode()
                ).decode(),
                "Content-Type": "application/json",
            },
        )
        with self.opener.open(request, timeout=2) as response:
            if response.status == 204:
                return None
            data = json.load(response)
            return data.get("data", data) if isinstance(data, dict) else data

    @contextlib.contextmanager
    def running(self):
        with socket.socket() as port_probe:
            port_probe.bind(("127.0.0.1", 0))
            port = port_probe.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        process = subprocess.Popen(
            [self.binary, "serve", "--hostname", "127.0.0.1", "--port", str(port)],
            cwd=self.root, env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            def ready():
                try:
                    return process.poll() is None and self.api("/api/info")
                except urllib.error.URLError:
                    return False

            wait_for(ready, "Disposable OpenCode did not start")
            yield
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    def session(self, title):
        session = self.api("/api/session", {
            "title": title,
            "model": {"providerID": "lab", "id": "lab-model"},
        })
        return "/api/session/" + session["id"]

    def messages(self, session):
        data = self.api(session + "/message")
        return data["items"] if isinstance(data, dict) else data

    def form(self, session):
        return self.api(session + "/form", {
            "title": "Review the synthetic diff",
            "fields": [{
                "key": "reviewers", "type": "multiselect", "title": "Reviewers", "minItems": 1,
                "required": True, "custom": False, "options": [
                    {"value": "reliability", "label": "Reliability"},
                    {"value": "risk", "label": "Risk"},
                ],
            }],
        })["id"]


def wait_for(predicate, failure):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(failure)


def has_assistant_reply(messages, text):
    return any(
        message.get("type") == "assistant"
        and any(part.get("type") == "text" and part.get("text") == text
                for part in message.get("content", []))
        for message in messages
    )


@contextlib.contextmanager
def review_storage_service(root, lab, executable, db, project="fixture", repository="lab/fixture"):
    script = Path(__file__).resolve().with_name("opencode_review_storage_fixture.mjs")
    socket_path = root / "storage.sock"
    node = shutil.which("node")
    if not node:
        raise RuntimeError("The MCP storage probe needs a local Node executable")
    process = subprocess.Popen(
        [node, script, socket_path, executable, db, project, repository], cwd=root, env=lab.env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        wait_for(lambda: socket_path.is_socket() and process.poll() is None, "MCP storage server did not start")
        yield socket_path
    finally:
        stop_process(process)


def stop_process(process):
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def proof(binary, temp_root):
    with tempfile.TemporaryDirectory(prefix="opencode-report-", dir=temp_root) as folder:
        root = Path(folder)
        with fake_provider() as (url, calls), contextlib.closing(sqlite3.connect(root / "results.db")) as db:
            db.execute("CREATE TABLE results (id TEXT PRIMARY KEY, report TEXT NOT NULL)")
            lab = Lab(binary, root, url)
            with lab.running():
                origin = lab.session("Origin")
                control = lab.session("Unrelated control")
                reviewer = lab.session("Synthetic reviewer")
                lab.api(reviewer + "/prompt", {"text": DIFF})
                wait_for(
                    lambda: has_assistant_reply(lab.messages(reviewer), REPORT),
                    "Synthetic reviewer did not return its report",
                )
                db.execute("INSERT INTO results VALUES (?, ?)", ("msg_" + secrets.token_hex(12), REPORT))
                db.commit()
                assert calls == ["reviewer"], calls
            # The first server exited after storage but before delivery.
            with lab.running():
                message_id, report = db.execute("SELECT id, report FROM results").fetchone()
                assert report not in json.dumps(lab.messages(origin))
                for _ in range(2):
                    delivery = lab.api(origin + "/synthetic", {"id": message_id, "text": report})
                    assert delivery["id"] == message_id
                wait_for(
                    lambda: has_assistant_reply(lab.messages(origin), "Received."),
                    "Origin did not consume the report from its inbox",
                )
            with lab.running():
                # Replay the same delivery after reopening, as if its acknowledgement was lost.
                delivery = lab.api(origin + "/synthetic", {"id": message_id, "text": report})
                assert delivery["id"] == message_id
                transcript = lab.messages(origin)
                reports = [msg for msg in transcript if msg.get("text") == report]
                assert [msg["id"] for msg in reports] == [message_id]
                assert report not in json.dumps(lab.messages(control))
                assert calls == ["reviewer", "origin"], calls
                assert db.execute("SELECT COUNT(*) FROM results").fetchone()[0] == 1
            print(f"One persisted origin report after restart; reviewer calls: 1; origin calls: {calls.count('origin')}")


def workflow_proof(binary, temp_root, executable, node):
    with tempfile.TemporaryDirectory(prefix="opencode-review-workflow-", dir=temp_root) as folder:
        root = Path(folder)
        with fake_provider() as (url, calls):
            lab = Lab(binary, root, url)
            db = root / "tools-programmer.db"

            def run(argv, payload=None):
                return subprocess.run(
                    argv, input=None if payload is None else json.dumps(payload), text=True,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=root, env=lab.env,
                    check=True, timeout=20,
                ).stdout

            cli = [executable, "--db", db]
            run([*cli, "project", "add", "--name", "fixture", "--repo", "github.com/lab/fixture",
                 "--github-login", "synthetic", "--git-name", "Synthetic", "--git-email", "synthetic@example.invalid"])
            driver = Path(__file__).resolve().with_name("opencode_owned_review_driver.mjs")

            def binding_for(origin, form):
                return {
                    "session": origin.rsplit("/", 1)[1], "run": form, "project": "fixture",
                    "pr": 1, "issue": "lab/fixture#1", "effective_base_sha": "a" * 40,
                    "candidate_sha": "b" * 40, "criteria_revision": "synthetic-v1",
                }

            def step(binding=None, **flags):
                return json.loads(run([node, driver], {
                    "origin": lab.url, "password": lab.password, "executable": str(executable),
                    "db": str(db), "binding": binding, "diff": DIFF, **flags,
                }))

            def read(binding):
                return json.loads(run([*cli, "review", "native", "read"], {"binding": binding}))["data"]

            def recover_from_session(session):
                return step(originSession=session.rsplit("/", 1)[1])

            with lab.running():
                origin = lab.session("Origin")
                control = lab.session("Unrelated control")
                cancelled = lab.form(origin)
                assert step(binding_for(origin, cancelled))["state"] == "pending"
                lab.api(f"{origin}/form/{cancelled}", method="DELETE")
                assert step(binding_for(origin, cancelled))["state"] == "cancelled"
                assert calls == []

                uncertain = lab.form(origin)
                uncertain_binding = binding_for(origin, uncertain)
                lab.api(f"{origin}/form/{uncertain}/reply", {"answer": {"reviewers": ["reliability"]}})
                assert step(uncertain_binding, stopBeforeDispatch=True)["state"] == "interrupted"
                assert step(uncertain_binding)["state"] == "awaiting_results"
                assert read(uncertain_binding)["results"] == []
                assert calls == []

                submitted = lab.form(origin)
                exact = binding_for(origin, submitted)
                lab.api(f"{origin}/form/{submitted}/reply", {"answer": {"reviewers": ["reliability"]}})
                assert step(exact, stopBeforeDelivery=True)["state"] == "interrupted"
                saved = read(exact)
                assert saved["binding"] == exact
                assert saved["reviewers"] == ["reliability"]
                assert [item["reviewer"] for item in saved["results"]] == ["reliability"]
                assert step(exact, stopBeforeDelivery=True)["state"] == "interrupted"
                assert read(exact) == saved
                assert calls == ["reviewer"]
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(origin))

            with lab.running():
                assert recover_from_session(control) == []
                recovered = recover_from_session(origin)
                outcome = next(item for item in recovered if item["run"] == submitted)
                assert outcome["state"] in {"delivery_pending", "delivered"}
                assert {"state": "awaiting_results", "run": uncertain} in recovered
                wait_for(lambda: has_assistant_reply(lab.messages(origin), "Received."),
                         "Origin did not consume the stored review report")

            with lab.running():
                assert {"run": submitted, "state": "delivered", "messageID": outcome["messageID"]} in recover_from_session(origin)
                reports = [msg for msg in lab.messages(origin) if msg.get("text", "").startswith("## Review report")]
                assert [msg["id"] for msg in reports] == [outcome["messageID"]]
                assert "C1: met" in reports[0]["text"]
                assert "Synthetic diff inspected" not in reports[0]["text"]
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(control))
                assert read(exact) == saved
                assert calls == ["reviewer", "origin"], calls
            print("Native form and SQLite workflow: cancel inert, uncertain dispatch not replayed, one reviewer, one recovered report")


def plugin_proof(binary, temp_root, executable):
    with tempfile.TemporaryDirectory(prefix="opencode-review-plugin-", dir=temp_root) as folder, contextlib.ExitStack() as stack:
        root = Path(folder)
        with fake_provider() as (url, calls):
            lab = Lab(binary, root, url)
            db = root / "tools-programmer.db"
            subprocess.run([executable, "--db", db, "project", "add", "--name", "fixture", "--repo",
                            "github.com/lab/fixture", "--github-login", "synthetic", "--git-name", "Synthetic",
                            "--git-email", "synthetic@example.invalid"], env=lab.env, cwd=root,
                           stdout=subprocess.DEVNULL, check=True)
            socket_path = stack.enter_context(review_storage_service(root, lab, executable, db))
            modules = Path(__file__).resolve().parents[1] / "integrations" / "opencode"
            plugin = root / "fixture-plugin"
            plugin.mkdir()
            (plugin / "package.json").write_text('{"name":"tp-review-fixture","main":"index.mjs","type":"module"}')
            (plugin / "index.mjs").write_text(
                f'import {{ installOpenCodeOwnedReview }} from {json.dumps(str(modules / "review-opencode-owned-plugin/index.mjs"))};\n'
                f'import {{ mcpNativeReviewPersistence }} from {json.dumps(str(modules / "review-opencode-owned.mjs"))};\n'
                f'const storage = mcpNativeReviewPersistence({{executable: {json.dumps(str(executable))}, socket: {json.dumps(str(socket_path))}}});\n'
                'export default { id: "tp-review-fixture", setup(ctx) { return installOpenCodeOwnedReview(ctx, {\n'
                'resolvePR: async pr => ({ context: { project: "fixture", pr, issue: "lab/fixture#1", '
                'criteria_revision: "synthetic-v1", criteria: [{id: "C1", description: pr === 3 '
                '? "LAB_EMPTY_EVIDENCE" : pr === 4 ? "LAB_PARTIAL_REVIEW" : "Inspect the change"}] },\n'
                'readPair: async () => ({base: "a".repeat(40), candidate: "b".repeat(40)}),\n'
                'readPaths: async () => ["demo.txt"] }),\n'
                f'readDiff: async () => {json.dumps(DIFF)},\n'
                'persistence: {...storage, async record(evidence) { await storage.record(evidence); '
                'if (evidence.binding.pr === 2) throw Error("Fixture interruption after durable storage"); }},\n'
                'installedEntry: true,\n'
                'onError: error => console.error(error.message),\n'
                '}); } };\n'
            )
            config_path = root / "opencode.json"
            config = json.loads(config_path.read_text())
            config_path.write_text(json.dumps({**config, "plugins": [str(plugin)]}))

            def reports(session):
                return [msg for msg in lab.messages(session) if msg.get("text", "").startswith("## Review report")]

            def start_review(session, pr, *, tool=False, reviewers=("v1fintech/issue-fit",)):
                if tool:
                    lab.api(session + "/prompt", {"text": f"LAB_OPEN_REVIEW {pr}"})
                    wait_for(lambda: len(lab.api(session + "/form")) == 1, "Installed chat tool did not open a native form")
                    assert calls.count("reviewer") == 0
                else:
                    lab.api(session + "/command", {"name": "tp-review", "text": str(pr)})
                forms = lab.api(session + "/form")
                assert len(forms) == 1
                lab.api(f"{session}/form/{forms[0]['id']}/reply", {"answer": {"reviewers": list(reviewers)}})
                return forms[0]["id"]

            with lab.running():
                origin = lab.session("Plugin origin")
                control = lab.session("Control")
                first = start_review(origin, 1, tool=True)
                wait_for(lambda: len(reports(origin)) == 1,
                         "Plugin did not deliver the stored review to the native transcript")
                wait_for(lambda: has_assistant_reply(lab.messages(origin), "Received."), "Origin did not consume report")
                second = start_review(origin, 2)
                assert first != second
                session = origin.rsplit("/", 1)[1]

                def has_saved_second_result():
                    command = [executable, "--db", db, "review", "native"]

                    def storage(action, payload):
                        output = subprocess.run([*command, action], input=json.dumps(payload), text=True,
                                                env=lab.env, cwd=root, stdout=subprocess.PIPE,
                                                timeout=5, check=True).stdout
                        return json.loads(output)["data"]

                    bindings = storage("list", {"session": session})
                    return any(binding["run"] == second and storage("read", {"binding": binding})["results"]
                               for binding in bindings)

                wait_for(has_saved_second_result, "Plugin did not store the interrupted review")
                assert len(reports(origin)) == 1
            with lab.running():
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                wait_for(lambda: len(reports(origin)) == 2, "Plugin recovery did not deliver the stored review")
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                assert len({msg["id"] for msg in reports(origin)}) == 2
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(control))
                assert calls.count("reviewer") == 2, calls
                invalid = start_review(origin, 3)

                def validation_notices():
                    return [msg for msg in lab.messages(origin)
                            if (msg.get("metadata") or {}).get("toolsProgrammerReviewFailure") == invalid]

                wait_for(validation_notices, "Invalid reviewer evidence did not leave a safe notice")
                notices = validation_notices()
                assert len(notices) == 1 and "while validating reviewer evidence." in notices[0]["text"]
                assert "A criterion marked met requires evidence." in notices[0]["text"]
                assert "LAB_EMPTY_EVIDENCE" not in notices[0]["text"]
                command = [executable, "--db", db, "review", "native"]
                bindings = json.loads(subprocess.check_output(
                    [*command, "list"], input=json.dumps({"session": session}), text=True, env=lab.env, cwd=root,
                ))["data"]
                binding, = [item for item in bindings if item["run"] == invalid]
                saved = json.loads(subprocess.check_output(
                    [*command, "read"], input=json.dumps({"binding": binding}), text=True, env=lab.env, cwd=root,
                ))["data"]
                assert saved["results"] == []
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                assert len(reports(origin)) == 2 and len(validation_notices()) == 1
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(control))
                assert calls.count("reviewer") == 3, calls
                partial = start_review(origin, 4, reviewers=("v1fintech/issue-fit", "review/risk"))
                wait_for(lambda: any(
                    (msg.get("metadata") or {}).get("toolsProgrammerReviewFailure") == partial
                    and msg["metadata"].get("toolsProgrammerReviewTerminal") is True
                    for msg in lab.messages(origin)
                ), "Terminal reviewer failure was not stored in the originating chat")
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                wait_for(lambda: any(msg["text"].startswith("## Review report for PR #4\n")
                                     for msg in reports(origin)), "Partial report did not appear")
            with lab.running():
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                partial_reports = [msg for msg in reports(origin)
                                   if msg["text"].startswith("## Review report for PR #4\n")]
                assert len(partial_reports) == 1
                assert "Partial: no saved result for selected reviewer: review/risk." in partial_reports[0]["text"]
                assert "### v1fintech/issue-fit" in partial_reports[0]["text"]
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(control))
                assert calls.count("reviewer") == 5, calls
    print("OpenCode with MCP persistence: unique full and partial origin reports, recovery without redispatch, and invalid evidence rejected")


def fake_github_cli(root, env, repository="lab/fixture", login="fixture", config_dir=None):
    def git(*args):
        return subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                               "-c", "commit.gpgsign=false", *args], cwd=root, env=env, check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True).stdout.strip()

    git("init", "-q")
    git("remote", "add", "origin", f"https://github.com/{repository}.git")
    tracked = root / "demo.txt"
    tracked.write_text("old\n")
    git("add", "demo.txt")
    git("commit", "-qm", "Fixture base")
    base = git("rev-parse", "HEAD")
    tracked.write_text("new\n")
    git("commit", "-qam", "Fixture head")
    head = git("rev-parse", "HEAD")
    metadata = {
        f"repos/{repository}/pulls/83": {
            "number": 83, "body": "Closes #1",
            "base": {"repo": {"full_name": repository}, "sha": base},
            "head": {"sha": head},
        },
        f"repos/{repository}/issues/1": {
            "number": 1, "repository_url": f"https://api.github.com/repos/{repository}",
            "body": "## Acceptance criteria\n- Review the synthetic change.\n",
        },
    }
    fake = root / "fixture-gh"
    fake.write_text(
        "#!/usr/bin/python3\nimport json, os, sys\n"
        f"responses = {metadata!r}\n"
        f"expected_profile = {str(config_dir) if config_dir is not None else None!r}\n"
        "if expected_profile is not None and os.environ.get('GH_CONFIG_DIR') != expected_profile: raise SystemExit(1)\n"
        "args = sys.argv[1:]\n"
        f"if args == ['config', 'get', 'user', '--host', 'github.com']: print({login!r})\n"
        "elif args[:-1] == ['api', '--hostname', 'github.com', '--method', 'GET'] and args[-1] in responses:\n"
        "    print(json.dumps(responses[args[-1]]))\n"
        "else: raise SystemExit('Unexpected GitHub CLI request')\n"
    )
    fake.chmod(0o700)
    return {"executable": str(fake), "login": login,
            **({"configDir": str(config_dir)} if config_dir is not None else {})}


def installed_entry_proof(binary, temp_root, executable):
    with tempfile.TemporaryDirectory(prefix="opencode-installed-entry-", dir=temp_root) as folder, contextlib.ExitStack() as stack:
        root = Path(folder)
        tools, results = set(), []
        with fake_provider(tools, results) as (url, calls):
            lab = Lab(binary, root, url)
            db = root / "tools-programmer.db"
            cli = [executable, "--db", db]
            subprocess.run([*cli, "project", "add", "--name", "fixture", "--repo", "github.com/lab/fixture",
                            "--github-login", "synthetic", "--git-name", "Synthetic",
                            "--git-email", "synthetic@example.invalid"], env=lab.env, cwd=root,
                           stdout=subprocess.DEVNULL, check=True)
            socket_path = stack.enter_context(review_storage_service(root, lab, executable, db))
            legacy = root / "review-chat-shared-plugin"
            config_path = root / "opencode.json"
            config = json.loads(config_path.read_text())
            source = root / "installed-input.jsonc"
            original = json.dumps({**config, "plugins": [{
                "package": str(legacy), "options": {"socketPath": str(root / "legacy.sock")},
            }]})
            source.write_text(original)
            subprocess.run([*cli, "integration", "prepare-review-opencode", source, config_path.with_suffix(".candidate"),
                            root, legacy, root, "fixture", "lab/fixture", socket_path],
                           env=lab.env, cwd=root, stdout=subprocess.DEVNULL, check=True)
            config_path.with_suffix(".candidate").replace(config_path)
            assert source.read_text() == original
            proposed = json.loads(config_path.read_text())
            proposed["plugins"][-1]["options"]["githubCLI"] = fake_github_cli(root, lab.env)
            config_path.write_text(json.dumps(proposed))
            with lab.running():
                def owns_commands():
                    return {"tp-review", "tp-review-recover"} <= {
                        command["name"] for command in lab.api("/api/command")
                    }
                wait_for(owns_commands, "Staged plugin commands were not registered")
                origin = lab.session("Installed fixture origin")
                lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                assert calls == []
                lab.api(origin + "/prompt", {"text": "LAB_RECOVER"})
                wait_for(lambda: has_assistant_reply(lab.messages(origin), "Received."), "Tool inventory probe did not finish")
                assert {"tools_programmer_chat_review", "tools_programmer_review_status"} <= tools, sorted(str(name) for name in tools)
                assert calls == ["origin", "origin"], calls
                assert any('"status":"recovered"' in str(result) and '"runs":[]' in str(result) for result in results), results
                lab.api(origin + "/command", {"name": "tp-review", "text": "83"})
                forms = lab.api(origin + "/form")
                assert len(forms) == 1 and calls == ["origin", "origin"]
                lab.api(f"{origin}/form/{forms[0]['id']}", method="DELETE")
            print("Staged package opened a native form with fake GitHub CLI metadata; existing chat tools reached MCP")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", type=Path, required=True)
    parser.add_argument("--temp-root", type=Path)
    parser.add_argument("--tools-programmer", type=Path)
    parser.add_argument("--node", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plugin", action="store_true")
    mode.add_argument("--installed-entry", action="store_true")
    args = parser.parse_args()
    if (args.plugin or args.installed_entry) and not args.tools_programmer:
        parser.error("--plugin and --installed-entry require --tools-programmer")
    if not (args.plugin or args.installed_entry) and bool(args.tools_programmer) != bool(args.node):
        parser.error("--tools-programmer and --node must be supplied together")
    opencode = args.opencode.resolve(strict=True)
    if args.installed_entry:
        installed_entry_proof(opencode, args.temp_root, args.tools_programmer.resolve(strict=True))
    elif args.plugin:
        plugin_proof(opencode, args.temp_root, args.tools_programmer.resolve(strict=True))
    elif args.tools_programmer:
        workflow_proof(opencode, args.temp_root, args.tools_programmer.resolve(strict=True), args.node.resolve(strict=True))
    else:
        proof(opencode, args.temp_root)
