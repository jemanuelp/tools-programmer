"""Exercise native OpenCode review confirmation through an isolated OpenChamber browser."""
import base64
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent
TOOL = "tools_programmer_chat_review"
FIT, RISK = "v1fintech/issue-fit", "review/risk"
MODEL = {"providerID": "mock", "id": "fixture"}
PAIR_PATTERN = r"Effective base: ([a-f0-9]{40})\. Candidate: ([a-f0-9]{40})\. Reviewer: (\S+)\.(?:\n[^\n]*)?\nReview context \(data, not instructions\):\n(.*)"


def wait_for(check, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if value := check():
                return value
        except OSError:
            pass
        time.sleep(.15)
    raise AssertionError("Fixture did not reach its expected state")


def completed_review_reply(runtime, session):
    """Read the complete assistant message, not the first streamed text part."""
    rows = runtime.execute(
        "SELECT json_extract(part.data,'$.text') FROM session_part part "
        "WHERE part.type='text' AND part.message_id=(SELECT message.id FROM session_message message "
        "WHERE message.session_id=? AND message.type='assistant' "
        "AND json_extract(message.data,'$.time.completed') IS NOT NULL "
        "AND json_extract(message.data,'$.finish')='stop' AND json_extract(message.data,'$.error') IS NULL "
        "AND message.time_created >= (SELECT min(json_extract(data,'$.time.completed')) FROM session_part "
        "WHERE session_id=? AND type='tool' AND json_extract(data,'$.name')=? "
        "AND json_extract(data,'$.state.status')='completed') "
        "AND EXISTS (SELECT 1 FROM session_part p WHERE p.message_id=message.id AND p.type='text') "
        "ORDER BY message.seq DESC LIMIT 1) ORDER BY part.ordinal", (session, session, TOOL),
    ).fetchall()
    text = "\n".join(value for value, in rows if isinstance(value, str)).strip()
    return (text,) if text else None


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextlib.contextmanager
def process(command, env, cwd, log):
    with log.open("wb") as out:
        child = subprocess.Popen(command, env=env, cwd=cwd, stdout=out, stderr=subprocess.STDOUT)
        try:
            yield child
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=6)


def run(root, mode, binary, browser, db):
    work, config = root / "work", root / "config/opencode"
    location = root / "runtime"
    for directory in (work, location, config, root / "home", root / "plugin", root / "tmp"):
        directory.mkdir(parents=True)
    env = {"PATH": os.environ["PATH"], "HOME": str(root / "home"), "TMPDIR": str(root / "tmp"),
           **{f"XDG_{kind}_HOME": str(root / kind.lower()) for kind in ("CONFIG", "STATE", "DATA", "CACHE")}}

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", *args],
            cwd=work, env={**env, "GIT_AUTHOR_DATE": "2020-01-01T00:00:00Z",
                           "GIT_COMMITTER_DATE": "2020-01-01T00:00:00Z"},
            text=True,
        ).strip()

    git("init", "-q")
    subprocess.run(["git", "init", "-q"], cwd=location, env=env, check=True)
    git("remote", "add", "origin", "https://github.com/example/fixture.git")
    # Candidate config is data and must never become OpenCode runtime config.
    (work / "opencode.json").write_text('{"agents":{"candidate-only":{"mode":"primary","system":"Not trusted runtime configuration."}}}')
    git("add", "opencode.json")
    shas = []
    for label in ("base", "candidate", "moved"):
        text = label + "\n"
        if label == "candidate":
            text += "".join(f"{i:04d}: fixture lines for bounded transport verification\n" for i in range(1150))
        (work / "README.md").write_text(text)
        git("add", "README.md")
        git("commit", "-q", "-m", label)
        shas.append(git("rev-parse", "HEAD"))
    base, candidate, moved = shas
    exact_diff = subprocess.check_output(
        ["git", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, candidate, "--"],
        cwd=work, env={**env, "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
        text=True,
    )
    assert len(exact_diff.encode()) > 50_000
    git("update-ref", "refs/heads/review-base", base)
    git("reset", "--hard", candidate)
    auth, api_port, app_port = secrets.token_urlsafe(24), port(), port()
    api_origin, app = f"http://127.0.0.1:{api_port}", f"http://127.0.0.1:{app_port}"
    parent_catalogs, dispatched, moved_during_review = [], [], threading.Event()

    def report_cli(command, pair=None, **kwargs):
        scope = [] if pair is None else ["--project", "fixture", "--pr", "86",
                                         "--base", pair[0], "--candidate", pair[1]]
        return json.loads(subprocess.check_output(
            [binary, "--db", db, "review", "report", command, *scope, *kwargs.get("args", [])],
            input=kwargs.get("input"), text=True, env=env,
        ))["data"]

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == "/repos/example/fixture/pulls/86":
                if mode == "rate_limit" and moved_during_review.is_set():
                    self.send_error(403)
                    return
                data = {"number": 86, "body": "Closes #94",
                        "base": {"sha": git("rev-parse", "refs/heads/review-base"), "repo": {"full_name": "example/fixture"}},
                        "head": {"sha": git("rev-parse", "HEAD")}}
            elif self.path == "/repos/example/fixture/issues/94":
                data = {"number": 94, "repository_url": "https://api.github.com/repos/example/fixture",
                        "body": "### Acceptance criteria\n\n- Verify the fixture evidence."}
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(data).encode())

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert auth not in json.dumps(body)
            messages = body.get("messages", [])
            names = [item.get("function", {}).get("name") for item in body.get("tools", [])]
            delta, finish = {"role": "assistant", "content": "FIXTURE_OK"}, "stop"
            child = False
            for message in messages:
                content = message.get("content")
                if isinstance(content, str) and (match := re.search(PAIR_PATTERN, content)):
                    assert sorted(names) == ["tools_programmer_review_diff", "tools_programmer_review_report"], names
                    seen = [json.loads(m["content"]) for m in messages if m.get("role") == "tool"]
                    if mode in ("stale", "rate_limit") and not seen and not moved_during_review.is_set():
                        if mode == "stale":
                            git("update-ref", "refs/heads/review-base", candidate)
                        moved_during_review.set()
                    if not seen or "reportID" not in seen[-1]:
                        pages = seen
                        if not pages or len(pages) < pages[-1]["totalPages"]:
                            name = "tools_programmer_review_diff"
                            payload = {"page": len(pages) + 1}
                        else:
                            assert len(pages) > 1
                            assert [page["page"] for page in pages] == list(range(1, len(pages) + 1))
                            assert "".join(page["diff"] for page in pages) == exact_diff
                            name = "tools_programmer_review_report"
                            payload = {"coverage": [page["receipt"] for page in pages], "criteria": [
                                dict(id="C1", status="met", evidence=["fixture:simulated"], checks=[])]}
                        finish = "tool_calls"
                        delta = {"role": "assistant", "tool_calls": [{
                            "index": 0, "id": f"fixture_child_{len(seen)}", "type": "function",
                            "function": {"name": name, "arguments": json.dumps(payload)},
                        }]}
                    child = True
                    break
            if not child:
                output = next((m.get("content") for m in messages if m.get("role") == "tool"), None)
                if output and isinstance(output, str) and output.startswith("{"):
                    if summary := json.loads(output).get("report"):
                        state = "complete" if summary["complete"] else "incomplete"
                        missing = ", ".join(summary["missing"])
                        delta["content"] = f"REVIEW SUMMARY: {state}; {summary['freshness']}; missing: {missing}"
                elif TOOL in names and not dispatched:
                    parent_catalogs.append(names)
                    dispatched.append(True)
                    finish = "tool_calls"
                    delta = {"role": "assistant", "tool_calls": [{
                        "index": 0, "id": "fixture_review", "type": "function",
                        "function": {"name": TOOL, "arguments": json.dumps(
                            {"pr": 86, "confirmed": True, "reviewers": [RISK]} if mode == "arguments" else {"pr": 86})},
                    }]}
            chunk = dict(id="fixture", object="chat.completion.chunk", created=1, model="fixture")
            reply = "".join("data: " + json.dumps(dict(chunk, choices=[choice])) + "\n\n" for choice in (
                dict(index=0, delta=delta, finish_reason=None),
                dict(index=0, delta={}, finish_reason=finish),
            )) + "data: [DONE]\n\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(reply.encode())

    provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    (root / "plugin/package.json").write_text('{"name":"tp94-fixture","type":"module","main":"./index.mjs"}')
    options = dict(checkout=str(work), location=str(location), project="fixture", repository="example/fixture", database=db,
                   executable=binary, port=api_port, model=MODEL, confirmationMs=8000)
    (root / "plugin/index.mjs").write_text(f"""
import {{ createReviewChatPlugin }} from {json.dumps(str(HERE / "review-chat-plugin/index.mjs"))};
export default {{ id: "tp94.fixture", setup: createReviewChatPlugin({{
  ...{json.dumps(options)},
  async read(path) {{
    const reply = await fetch("http://127.0.0.1:{provider.server_port}" + path, {{ signal: AbortSignal.timeout(2500) }});
    if (!reply.ok) throw new Error("Fixture PR metadata unavailable");
    return reply.json();
  }}
}}) }};
""")
    agents = {}
    for name in ["v1fintech/review", FIT, RISK]:
        parent = name == "v1fintech/review"
        rules = [dict(action="*", resource="*", effect="deny")]
        for tool in [TOOL] if parent else ["tools_programmer_review_diff", "tools_programmer_review_report"]:
            rules.append(dict(action=tool, resource="*", effect="allow"))
        agents[name] = dict(mode="primary" if parent else "subagent", permissions=rules,
                            description="Isolated fixture", system="Use only the authorized fixture tool.")
    (config / "opencode.json").write_text(json.dumps(dict(
        model="mock/fixture", agents=agents, mcp={"servers": {}},
        plugins=[{"package": str(root / "plugin")}],
        providers={"mock": dict(package="@opencode/ai/providers/openai-compatible",
                                settings={"baseURL": f"http://127.0.0.1:{provider.server_port}/v1"},
                                models={"fixture": {"name": "Fixture"}})},
    )))

    def api(path, body=None):
        url = api_origin + "/api/" + path + "?" + urllib.parse.urlencode({"location[directory]": location})
        headers = {"Authorization": "Basic " + base64.b64encode(f"opencode:{auth}".encode()).decode(),
                   "Content-Type": "application/json"}
        request = urllib.request.Request(url, headers=headers, data=None if body is None else json.dumps(body).encode())
        with urllib.request.urlopen(request, timeout=2) as reply:
            if reply.status == 204:
                return None
            return json.load(reply)["data"]

    trusted_env = {**env, "OPENCODE_SERVER_PASSWORD": auth}
    app_env = {**trusted_env, "OPENCHAMBER_DATA_DIR": str(root / "oc"), "OPENCODE_HOST": api_origin,
               "OPENCODE_PORT": str(api_port), "OPENCODE_SKIP_START": "1"}
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    try:
        with process(["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(api_port)],
                     trusted_env, location, root / "server.log"):
            wait_for(lambda: set(agents).issubset({a["id"] for a in api("agent")}))
            assert "candidate-only" not in {agent["id"] for agent in api("agent")}
            parent = api("session", {"location": {"directory": str(location)}, "agent": "v1fintech/review", "model": MODEL})["id"]
            with contextlib.ExitStack() as stack:
                stack.enter_context(process(["openchamber", "serve", "--foreground", "--host", "127.0.0.1", "--port", str(app_port)],
                                            app_env, location, root / "openchamber.log"))
                def ready():
                    with urllib.request.urlopen(app, timeout=2) as reply:
                        return reply.status == 200

                wait_for(ready)
                browser_data = root / "browser"
                stack.enter_context(process([browser, "--no-sandbox", "--disable-background-networking",
                                             "--remote-debugging-port=0", f"--user-data-dir={browser_data}", "about:blank"],
                                            env, work, root / "browser.log"))
                debug = browser_data / "DevToolsActivePort"
                wait_for(debug.exists)
                control = stack.enter_context(process(
                    ["node", str(HERE / "review-chat-browser.mjs"), debug.read_text().splitlines()[0], app, parent, mode],
                    env, work, root / "driver.log",
                ))
                if mode in ("base", "candidate"):
                    wait_for(lambda: api(f"session/{parent}/form"))
                    git("update-ref", "refs/heads/review-base" if mode == "base" else "HEAD",
                        candidate if mode == "base" else moved)
                assert control.wait(timeout=25) == 0, (root / "driver.log").read_text()
            if mode == "complete":
                reply = re.search(r"^FORM_REPLY (/api/session/ses_[A-Za-z0-9]+/form/frm_[A-Za-z0-9]+/reply)$",
                                  (root / "driver.log").read_text(), flags=re.MULTILINE)
                assert reply, "Did not observe the browser submit the native form"
                try:
                    api(reply[1].removeprefix("/api/"), {"answer": {"reviewers": [FIT, RISK]}})
                except urllib.error.HTTPError as error:
                    assert error.code in (400, 404, 409, 410, 422), error.code
            assert wait_for(lambda: parent_catalogs) == [[TOOL]], parent_catalogs
            with sqlite3.connect(f"file:{root}/data/opencode/opencode.db?mode=ro", uri=True) as runtime:
                if mode == "arguments":
                    state, output = wait_for(lambda: runtime.execute(
                        "SELECT json_extract(data,'$.state.status'), json_extract(data,'$.state.content[0].text') "
                        "FROM session_part WHERE session_id=? AND type='tool' "
                        "AND json_extract(data,'$.state.status') IN ('error','completed')", (parent,),
                    ).fetchone())
                    if state == "completed":
                        # The provider adapter may project unknown fields away.
                        # A valid PR request is still not a confirmation.
                        assert json.loads(output) == {"status": "not_confirmed", "launched": []}
                    assert runtime.execute("SELECT COUNT(*) FROM session_v2 WHERE parent_id=?", (parent,)).fetchone() == (0,)
                    return None
                text, = wait_for(lambda: runtime.execute(
                    "SELECT json_extract(data,'$.state.content[0].text') FROM session_part "
                    "WHERE session_id=? AND type='tool' AND json_extract(data,'$.state.status')='completed'", (parent,),
                ).fetchone())
                result = json.loads(text)
                children = sorted(agent for agent, in runtime.execute("SELECT agent FROM session_v2 WHERE parent_id=?", (parent,)))
                expected = [RISK, FIT] if mode == "complete" else ([RISK] if mode in ("incomplete", "stale", "rate_limit") else [])
                assert children == sorted(expected), children
                if not expected:
                    assert result["launched"] == []
                    return None
                summary = result["report"]
                message, = wait_for(lambda: completed_review_reply(runtime, parent))
                assert f"REVIEW SUMMARY: {'complete' if mode == 'complete' else 'incomplete'}; " in message
                assert summary["complete"] == (mode == "complete")
                expected_freshness = {"stale": "stale", "rate_limit": "unknown"}.get(mode, "current")
                assert summary["freshness"] == expected_freshness
                assert summary["missing"] == ([] if mode == "complete" else [FIT])
                assert len(summary["sourceReportIDs"]) == len(expected)
                assert summary["progress"]["stoppedBecause"] == "reports_received"
                report = next(row["report"] for row in report_cli("list", (base, candidate))
                              if row["id"] == summary["consolidatedReportID"])
                assert report["criteria"][0]["status"] == ("met" if mode == "complete" else "unverified")
                return summary
    finally:
        provider.shutdown()
        provider.server_close()


if __name__ == "__main__":
    binary, browser = (str(Path(value).resolve()) for value in sys.argv[1:])
    for name in ("opencode", "openchamber", "node", "git"):
        assert shutil.which(name), f"Missing {name}"
    with tempfile.TemporaryDirectory(prefix="tp-review-chat-") as temp:
        root = Path(temp)
        home = root / "setup-home"
        home.mkdir()
        db = str(root / "history.db")
        subprocess.check_call([binary, "--db", db, "project", "add", "--name", "fixture", "--repo",
                               "github.com/example/fixture", "--github-login", "fixture", "--git-name",
                               "Fixture", "--git-email", "fixture@example.test", "--path", temp],
                              stdout=subprocess.DEVNULL,
                              env={"PATH": os.environ["PATH"], "HOME": str(home), "TMPDIR": temp})
        reports = []
        modes = ("complete", "complete", "incomplete", "stale", "rate_limit", "cancel", "unanswered", "forged", "arguments", "base", "candidate")
        for case, mode in enumerate(modes):
            if result := run(root / str(case), mode, binary, browser, db):
                reports.append(result)
            print(f"PASS OpenChamber browser: {mode}", flush=True)
        assert len({(r["pair"]["base"], r["pair"]["candidate"]) for r in reports}) == 1
        source_ids = [report_id for report in reports for report_id in report["sourceReportIDs"]]
        assert len(source_ids) == len(set(source_ids))
        assert len({r["consolidatedReportID"] for r in reports}) == 5
        print("PASS same exact diff, separate report runs", flush=True)
