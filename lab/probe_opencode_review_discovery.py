"""Exercise the production discovery preview with a disposable OpenCode server."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.error import HTTPError

from probe_opencode_report_delivery import Lab, fake_provider, wait_for


def probe(binary, temp_root):
    modules = Path(__file__).resolve().parents[1] / "integrations" / "opencode"
    plugin = modules / "review-opencode-owned-plugin"
    for repo, ambiguous in (("fixture/alpha", False), ("fixture/beta", False), ("fixture/ambiguous", True)):
        with tempfile.TemporaryDirectory(dir=temp_root) as folder, fake_provider() as (url, calls):
            root = Path(folder)
            lab = Lab(binary, root, url)

            def git(*args):
                return subprocess.check_output(
                    ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
                    cwd=root, env=lab.env, text=True,
                ).strip()

            git("init", "-q", "--template=")
            git("remote", "add", "origin", f"https://github.com/{repo}.git")
            if ambiguous:
                git("config", "--add", "remote.origin.url", "https://github.com/fixture/other.git")
            sample = root / "sample.txt"
            sample.write_text("Fixture base\n")
            git("add", "sample.txt")
            git("commit", "-qm", "Fixture base")
            base = git("rev-parse", "HEAD")
            sample.write_text(f"{repo} revision\n")
            git("commit", "-qam", "Fixture change")
            head = git("rev-parse", "HEAD")
            fixture = {
                f"repos/{repo}/pulls/12": {
                    "number": 12, "base": {"repo": {"full_name": repo}, "sha": base},
                    "head": {"sha": head}, "body": "Closes #34",
                },
                f"repos/{repo}/issues/34": {
                    "number": 34, "repository_url": f"https://api.github.com/repos/{repo}",
                    "body": f"## Acceptance criteria\n- Verify {repo}.",
                },
            }
            trace = root / "requests"
            fake = root / "gh"
            fake.write_text(
                "#!/usr/bin/python3\nimport json, sys\nfrom pathlib import Path\n"
                f"fixture = {fixture!r}\n"
                "args = sys.argv[1:]\n"
                "if args == ['config', 'get', 'user', '--host', 'github.com']:\n"
                "    print('fixture-user')\n"
                "elif args[:5] == ['api', '--hostname', 'github.com', '--method', 'GET'] and len(args) == 6:\n"
                f"    with Path({str(trace)!r}).open('a') as out:\n"
                "        print(args[5], file=out)\n"
                "    print(json.dumps(fixture[args[5]]))\n"
                "else:\n    sys.exit('Unexpected GitHub CLI operation')\n"
            )
            fake.chmod(0o700)
            lab.env["PATH"] = f"{root}:{lab.env['PATH']}"
            config = root / "opencode.json"
            config.write_text(json.dumps({**json.loads(config.read_text()), "plugins": [{
                "package": str(plugin), "options": {"discoverProjects": True},
            }]}))
            with lab.running():
                session = lab.session(repo)
                wait_for(lambda: any(c["name"] == "tp-review" for c in lab.api("/api/command")),
                         "Review command was not registered")
                if ambiguous:
                    try:
                        lab.api(session + "/command", {"name": "tp-review", "text": "12"})
                    except HTTPError as exc:
                        assert b"exactly one supported github.com origin URL" in exc.read()
                    else:
                        raise AssertionError("Ambiguous origin did not produce an error")
                    assert not trace.exists() and lab.api(session + "/form") == []
                else:
                    lab.api(session + "/command", {"name": "tp-review", "text": "12"})
                    wait_for(lambda: lab.api(session + "/form"), "Discovery selector was not created")
                    form, = lab.api(session + "/form")
                    assert form["title"] == "Review PR #12"
                    assert base in json.dumps(form) and head in json.dumps(form)
                    assert "Submitting does not start reviewers" in json.dumps(form)
                    reviewer_ids = [option["value"] for option in form["fields"][0]["options"]]
                    assert "review/issue-fit" in reviewer_ids
                    assert all(reviewer.startswith("review/") for reviewer in reviewer_ids), reviewer_ids
                    assert trace.read_text().splitlines() == list(fixture)
                    lab.api(f'{session}/form/{form["id"]}/reply', {"answer": {"reviewers": ["review/issue-fit"]}})
                    wait_for(lambda: not lab.api(session + "/form"), "Preview selection did not settle")
                    assert trace.read_text().splitlines() == list(fixture)
                assert "reviewer" not in calls
                print(f"{repo}: {'ambiguous origin refused' if ambiguous else 'correct selector preview without dispatch'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", required=True)
    parser.add_argument("--temp-root", required=True)
    args = parser.parse_args()
    probe(args.opencode, args.temp_root)
