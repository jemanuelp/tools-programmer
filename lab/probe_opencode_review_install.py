"""Install once in a disposable profile and review from two unregistered checkouts."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

import pexpect

from probe_opencode_report_delivery import Lab, fake_github_cli, fake_provider, wait_for


def probe(binary, executable, temp_root):
    with tempfile.TemporaryDirectory(prefix="tp-review-install-", dir=temp_root) as folder, fake_provider() as (url, calls):
        root = Path(folder)
        config_home, state_home = root / "config", root / "state"
        config_dir = config_home / "opencode"
        db = state_home / "tools-programmer/history.db"
        saved = []
        for index, repo in enumerate(("first/shared", "second/shared")):
            checkout = root / str(index)
            checkout.mkdir()
            lab = Lab(binary, checkout, url)
            lab.env.update(XDG_CONFIG_HOME=str(config_home), XDG_STATE_HOME=str(state_home))
            fixture = fake_github_cli(checkout, lab.env, repository=repo)
            Path(fixture["executable"]).rename(checkout / "gh")
            lab.env["PATH"] = f"{checkout}:{lab.env['PATH']}"

            def cli(*args, payload=None):
                result = subprocess.run(
                    [str(executable), *args], env=lab.env, cwd=checkout, text=True,
                    input=json.dumps(payload) if payload is not None else None, timeout=20, capture_output=True,
                )
                assert result.returncode == 0, result.stdout + result.stderr
                return json.loads(result.stdout)["data"]

            if index == 0:
                result = cli("sync", "opencode-v2", "--opencode-bin", str(binary))["review"]
                paths = [config_dir / "opencode.jsonc", config_dir / "cli.json"]
                assert set(result["updated"]) == {str(path) for path in paths}
                assert Path(result["database"]) == db and not db.exists()
                before = [path.read_bytes() for path in paths]
                assert cli("sync", "opencode-v2", "--opencode-bin", str(binary))["review"]["updated"] == []
                assert [path.read_bytes() for path in paths] == before
            # The project config contains a fake model only, never a plugin.
            assert set(json.loads((checkout / "opencode.json").read_text())) == {"providers"}
            with lab.running():
                origin = lab.session("Review install fixture")
                control = lab.session("Unrelated session")
                session_id = origin.rsplit("/", 1)[1]
                if index == 0:
                    lab.api(origin + "/command", {"name": "tp-review-recover", "text": ""})
                    wait_for(lambda: any("No saved reviews" in msg.get("text", "") for msg in lab.messages(origin)),
                             "First-use recovery did not report empty history")
                    assert not db.exists()
                terminal = pexpect.spawn(
                    str(binary), ["--server", lab.url, "--session", session_id], cwd=checkout,
                    env={**lab.env, "TERM": "xterm-256color"}, encoding="utf-8", dimensions=(48, 140), timeout=8,
                )
                try:
                    terminal.expect("Review install fixture")
                    terminal.send("/tp-review 83\r")
                    terminal.expect("Select reviewers")
                    form, = lab.api(origin + "/form")
                    assert lab.api(control + "/form") == [] and calls.count("reviewer") == index
                    assert db.exists() == bool(index)
                    lab.api(f"{origin}/form/{form['id']}/reply", {"answer": {"reviewers": ["review/issue-fit"]}})
                    wait_for(lambda: any(msg.get("text", "").startswith("## Review report") for msg in lab.messages(origin)),
                             f"Review was not delivered for {repo}")
                    assert not lab.messages(control)
                finally:
                    terminal.close(force=True)
            saved.append((repo, session_id))

        assert db.is_file() and calls.count("reviewer") == 2
        for repo, session in saved:
            binding, = cli("review", "discovered", "list", payload={"repository": repo, "session": session})
            result, = cli("review", "discovered", "read", payload={"repository": repo, "binding": binding})["results"]
            assert result["report"]["issue"] == repo + "#1"
            other_session = next(other for _, other in saved if other != session)
            assert cli("review", "discovered", "list", payload={"repository": repo, "session": other_session}) == []
        assert cli("project", "list") == []
    print("One user install: visible selectors, scoped reports and one SQLite database for two unregistered repos; reinstall unchanged.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", type=Path, required=True)
    parser.add_argument("--tools-programmer", type=Path, required=True)
    parser.add_argument("--temp-root", type=Path)
    args = parser.parse_args()
    probe(args.opencode.resolve(strict=True), args.tools_programmer.resolve(strict=True), args.temp_root)
