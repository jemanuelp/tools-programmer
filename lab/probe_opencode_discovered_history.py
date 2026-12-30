"""Verify discovered reviews with real OpenCode and a shared disposable user database."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.error import HTTPError

from probe_opencode_report_delivery import Lab, fake_github_cli, fake_provider, wait_for


def probe(binary, executable, temp_root, *, lose_record_ack=False):
    with tempfile.TemporaryDirectory(prefix="tp-discovered-", dir=temp_root) as folder, fake_provider() as (url, calls):
        root = Path(folder)
        state = root / "state"
        db = state / "tools-programmer" / "history.db"
        plugin = Path(__file__).resolve().parents[1] / "integrations/opencode/review-opencode-owned-plugin"

        def cli(lab, args, payload=None):
            out = subprocess.check_output(
                [str(executable), *args], text=True,
                input=json.dumps(payload) if payload is not None else None,
                env={**lab.env, "XDG_STATE_HOME": str(state)}, cwd=lab.root, timeout=10,
            )
            return json.loads(out)["data"]

        completed_sessions = []
        for index, repository in enumerate(("first/shared", "second/shared")):
            checkout = root / str(index)
            checkout.mkdir()
            lab = Lab(binary, checkout, url)
            github = fake_github_cli(checkout, lab.env, repository=repository)
            Path(github["executable"]).rename(checkout / "gh")
            lab.env["PATH"] = f"{checkout}:{lab.env['PATH']}"
            config_path = checkout / "opencode.json"
            config = json.loads(config_path.read_text())
            options = {"discoverProjects": True, "discoveredReviewStorage": {
                "executable": str(executable), "db": str(db),
            }}
            config["plugins"] = [{"package": str(plugin), "options": options}]
            if index == 0:
                assert cli(lab, ["project", "list"]) == []
            if index == 0 and lose_record_ack:
                wrapper = checkout / "storage-fixture"
                wrapper.write_text(
                    "#!/usr/bin/python3\nimport subprocess, sys\n"
                    f"command = [{str(executable)!r}, *sys.argv[1:]]\n"
                    "record = sys.argv[5] == 'record'\n"
                    "result = subprocess.run(command, stdout=subprocess.DEVNULL if record else None)\n"
                    "sys.exit(result.returncode or int(record))\n"
                )
                wrapper.chmod(0o700)
                fault_options = {**options, "discoveredReviewStorage": {
                    **options["discoveredReviewStorage"], "executable": str(wrapper),
                }}
                config_path.write_text(json.dumps({**config, "plugins": [{"package": str(plugin), "options": fault_options}]}))
            elif index == 0:
                # Interrupt only delivery, not resolution, dispatch or writes.
                # The second startup uses the same production plugin unwrapped.
                fault = checkout / "fixture-plugin"
                fault.mkdir()
                (fault / "package.json").write_text('{"name":"tp-discovered-fault","main":"index.mjs","type":"module"}')
                (fault / "index.mjs").write_text(
                    f'import plugin from {json.dumps(str(plugin / "index.mjs"))};\n'
                    'export default { ...plugin, setup(ctx) { return plugin.setup({ ...ctx, session: { ...ctx.session,\n'
                    'synthetic: (message, ...args) => { if (message.text.startsWith("## Review report")) '
                    'throw Error("Fixture delivery interrupted"); return ctx.session.synthetic(message, ...args); },\n'
                    '} }); } };\n'
                )
                config_path.write_text(json.dumps({**config, "plugins": [{"package": str(fault), "options": options}]}))
            else:
                config_path.write_text(json.dumps(config))

            def storage(action, **payload):
                return cli(lab, ["review", "discovered", action], payload)

            def recover(session):
                lab.api(session + "/command", {"name": "tp-review-recover", "text": ""})

            def reports(session):
                return [msg for msg in lab.messages(session) if msg.get("text", "").startswith("## Review report")]

            def open_selector(session):
                lab.api(session + "/command", {"name": "tp-review", "text": "83"})
                form, = lab.api(session + "/form")
                assert {o["value"].split("/")[0] for o in form["fields"][0]["options"]} == {"review"}
                assert "Submitting starts" in json.dumps(form)
                return f"{session}/form/{form['id']}"

            with lab.running():
                origin = lab.session(f"Origin {repository}")
                session_id = origin.rsplit("/", 1)[1]
                control = lab.session("Unrelated session")
                cancelled = open_selector(control)
                assert storage("list", session=control.rsplit("/", 1)[1], repository=repository) == []
                lab.api(cancelled, method="DELETE")
                recover(control)
                assert storage("list", session=control.rsplit("/", 1)[1], repository=repository) == []
                selector = open_selector(origin)
                assert calls.count("reviewer") == index
                assert storage("list", session=session_id, repository=repository) == []
                reviewers = ["review/risk" if index == 0 else "review/issue-fit"]
                if index == 0 and lose_record_ack:
                    reviewers.append("review/issue-fit")
                answer = {"answer": {"reviewers": reviewers}}
                lab.api(selector + "/reply", answer)
                try:
                    lab.api(selector + "/reply", answer)
                except HTTPError as exc:
                    assert exc.code in (400, 404, 409), exc

                def saved_result():
                    rows = storage("list", session=session_id, repository=repository)
                    return len(rows) == 1 and len(storage("read", repository=repository, binding=rows[0])["results"]) == 1

                wait_for(saved_result, f"Review for {repository} did not persist")
                if index == 0:
                    wait_for(lambda: any(
                        "stopped while" in msg.get("text", "") for msg in lab.messages(origin)
                    ), "The fixture did not interrupt the stored result's delivery")
                    assert reports(origin) == []
                else:
                    wait_for(lambda: len(reports(origin)) == 1, "The review was not delivered")
                    recover(origin)
                    assert len(reports(origin)) == 1
                assert reports(control) == []
                assert calls.count("reviewer") == index + 1
                for previous_repo, previous_session in completed_sessions:
                    assert storage("list", session=session_id, repository=previous_repo) == []
                    assert storage("list", session=previous_session, repository=repository) == []

            if index == 0:
                config_path.write_text(json.dumps(config))
                marker = checkout / "unexpected-github-request"
                (checkout / "gh").write_text(
                    f"#!/usr/bin/python3\nfrom pathlib import Path\nPath({str(marker)!r}).touch()\n"
                    "raise SystemExit('Fixture: GitHub unavailable')\n"
                )
                with lab.running():
                    recover(control)
                    recover(origin)
                    wait_for(lambda: len(reports(origin)) == 1, "Recovery did not deliver the stored review")
                    recover(origin)
                    report, = reports(origin)
                    binding, = storage("list", session=session_id, repository=repository)
                    assert binding["candidate_sha"] in report["text"]
                    assert "not to the current PR state" in report["text"]
                    if lose_record_ack:
                        assert "Partial: no saved result for selected reviewer: review/issue-fit." in report["text"]
                        assert "Saved snapshot only" in report["text"]
                    else:
                        assert "required reviewer not selected: review/issue-fit" in report["text"]
                    assert reports(control) == [] and not marker.exists()
                    assert calls.count("reviewer") == 1
            completed_sessions.append((repository, session_id))

        for repository, session_id in completed_sessions:
            binding, = storage("list", session=session_id, repository=repository)
            assert binding["project"] == repository and binding["pr"] == 83
            saved, = storage("read", repository=repository, binding=binding)["results"]
            assert saved["report"]["issue"] == repository + "#1"
        assert cli(lab, ["project", "list"]) == []
        scenario = "partial snapshot after lost record acknowledgment" if lose_record_ack else "complete saved report"
        print(f"Offline restart recovery verified: {scenario}; cancellation, duplicate submission and repository/session isolation verified.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", type=Path, required=True)
    parser.add_argument("--tools-programmer", type=Path, required=True)
    parser.add_argument("--temp-root", type=Path, required=True)
    args = parser.parse_args()
    binary, executable = args.opencode.resolve(strict=True), args.tools_programmer.resolve(strict=True)
    probe(binary, executable, args.temp_root)
    probe(binary, executable, args.temp_root, lose_record_ack=True)
