#!/usr/bin/env python3
"""Run one global OpenCode review plugin with two isolated storage services."""
import argparse
import contextlib
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlencode

from probe_opencode_report_delivery import (
    Lab, fake_github_cli, fake_provider, review_storage_service, wait_for,
)


def probe(binary, executable, temp_root):
    with tempfile.TemporaryDirectory(prefix="tp-multi-", dir=temp_root) as folder, \
            fake_provider() as (provider, calls), contextlib.ExitStack() as stack:
        root = Path(folder).resolve()
        lab = Lab(binary, root, provider)
        module = Path(__file__).resolve().parents[1] / "integrations/opencode/review-opencode-owned-plugin"
        projects = []
        databases = {}
        for name in ("alpha", "beta"):
            checkout = root / name
            checkout.mkdir(mode=0o700)
            repository = f"lab/{name}"
            profile = checkout / "gh-profile"
            profile.mkdir(mode=0o700)
            account = fake_github_cli(checkout, lab.env, repository, f"fixture-{name}", profile)
            database = checkout / "history.db"
            subprocess.run([
                executable, "--db", database, "project", "add", "--name", name,
                "--repo", f"github.com/{repository}", "--github-login", account["login"],
                "--git-name", "Synthetic", "--git-email", "synthetic@example.invalid",
            ], cwd=checkout, env=lab.env, stdout=subprocess.DEVNULL, check=True)
            socket = stack.enter_context(review_storage_service(checkout, lab, executable, database, name, repository))
            projects.append({"checkout": str(checkout), "project": name, "repository": repository,
                             "executable": str(executable), "storageSocket": str(socket), "githubCLI": account})
            databases[name] = database

        default_config = root / "opencode.json"
        config = json.loads(default_config.read_text())
        default_config.unlink()
        global_config = Path(lab.env["XDG_CONFIG_HOME"]) / "opencode" / "opencode.json"
        global_config.parent.mkdir(parents=True)
        global_config.write_text(json.dumps({**config, "plugins": [{
            "package": str(module), "options": {"projects": projects, "installedEntry": True},
        }]}))
        unknown = root / "unregistered"
        unknown.mkdir()

        def command_names(checkout):
            query = urlencode({"location[directory]": str(checkout)})
            return {entry["name"] for entry in lab.api(f"/api/command?{query}")}

        def read(name, action, payload):
            output = subprocess.check_output(
                [executable, "--db", databases[name], "review", "native", action],
                input=json.dumps(payload), text=True, env=lab.env, timeout=5,
            )
            return json.loads(output)["data"]

        with lab.running():
            sessions = {}
            for entry in projects:
                name = entry["project"]
                checkout = entry["checkout"]
                wait_for(lambda: "tp-review" in command_names(checkout), f"Commands not loaded for {name}")
                origin = lab.api("/api/session", {"title": f"Fixture {name}", "location": {"directory": checkout},
                                                 "model": {"providerID": "lab", "id": "lab-model"}})
                assert origin["location"]["directory"] == checkout
                session = origin["id"]
                sessions[name] = session
                path = f"/api/session/{session}"
                lab.api(path + "/command", {"name": "tp-review", "text": "83"})
                form, = lab.api(path + "/form")
                assert form["sessionID"] == session
                lab.api(f"{path}/form/{form['id']}/reply", {"answer": {"reviewers": ["v1fintech/issue-fit"]}})
                wait_for(lambda: any(msg["text"].startswith("## Review report") for msg in lab.messages(path)
                                     if msg.get("type") == "synthetic"), f"Report not delivered for {name}")
                binding, = read(name, "list", {"session": session})
                assert binding["project"] == name and binding["issue"] == f"lab/{name}#1"
                assert binding["run"] == form["id"]
                report, = read(name, "read", {"binding": binding})["results"]
                assert report["reviewer"] == "v1fintech/issue-fit"
                assert report["report"]["issue"] == f"lab/{name}#1"
            assert "tp-review" not in command_names(unknown)
            assert read("alpha", "list", {"session": sessions["beta"]}) == []
            assert read("beta", "list", {"session": sessions["alpha"]}) == []
            assert calls.count("reviewer") == 2, calls
    print("One global plugin delivered one result per registered checkout; accounts, repositories and databases stayed separate.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", required=True, type=Path)
    parser.add_argument("--tools-programmer", required=True, type=Path)
    parser.add_argument("--temp-root", type=Path)
    args = parser.parse_args()
    probe(args.opencode.resolve(strict=True), args.tools_programmer.resolve(strict=True), args.temp_root)
