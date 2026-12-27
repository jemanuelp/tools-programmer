"""Check selector visibility in a disposable native OpenCode terminal."""

import argparse
import json
from pathlib import Path
import shutil
import tempfile

import pexpect

from probe_opencode_report_delivery import Lab, fake_provider, wait_for


def probe(binary, temp_root, modules=None):
    modules = modules or Path(__file__).resolve().parents[1] / "integrations" / "opencode"
    with tempfile.TemporaryDirectory(dir=temp_root) as folder, fake_provider() as (url, calls):
        root = Path(folder)
        lab = Lab(binary, root, url)
        server_plugin = root / "server-plugin"
        server_plugin.mkdir()
        shutil.copyfile(modules / "review-opencode-owned-plugin" / "package.json", server_plugin / "package.json")
        (server_plugin / "index.mjs").write_text(
            f'import {{installOpenCodeReviewCommands as install}} from {json.dumps(str(modules / "review-opencode-entry.mjs"))};\n'
            f'import {{reviewStage, NativeReviewReportRejected}} from {json.dumps(str(modules / "review-opencode-owned.mjs"))};\n'
            """export default {id:'fixture-selector',setup(ctx){return install(ctx,{
              timeoutMs:6500,intervalMs:50,
              resolve:async(session,run,pr)=>({session,run,pr,allowed:['review/risk']}),
               workflow:{async run(binding){
                 if (binding.pr !== 1) throw Error('Unexpected dispatch');
                 await reviewStage('record', () => { throw new NativeReviewReportRejected() });
               }}
            })}}"""
        )
        for name in ("tui.mjs", "form-sync.mjs"):
            shutil.copyfile(modules / "review-opencode-owned-plugin" / name, server_plugin / name)
        config = root / "opencode.json"
        config.write_text(json.dumps({**json.loads(config.read_text()), "plugins": [str(server_plugin)]}))
        cli_dir = Path(lab.env["XDG_CONFIG_HOME"]) / "opencode"
        cli_dir.mkdir(parents=True)
        (cli_dir / "cli.json").write_text(json.dumps({"plugins": [{
            "package": str(server_plugin), "options": {"checkout": folder, "terminalFormSync": True},
        }]}))
        with lab.running():
            origin = lab.session("Selector fixture")
            control = lab.session("Selector control")
            wait_for(lambda: any(c["name"] == "tp-review" for c in lab.api("/api/command")), "Command not loaded")
            terminal = pexpect.spawn(str(binary), ["--server", lab.url, "--session", origin.rsplit("/", 1)[1]],
                                     env={**lab.env, "TERM": "xterm-256color"}, cwd=folder,
                                     dimensions=(48, 140), encoding="utf-8", timeout=5)
            try:
                terminal.expect("Selector fixture")
                terminal.send("/tp-review 83\r")
                terminal.expect("Select reviewers")
                assert len(lab.api(origin + "/form")) == 1
                assert lab.api(control + "/form") == []
                wait_for(lambda: lab.api(origin + "/form") == [] and any(
                    msg.get("type") == "synthetic" and "expired" in msg.get("text", "")
                    for msg in lab.messages(origin)
                ), "Expiry notice not delivered")
                terminal.expect("Reviewer selector expired")
                assert "reviewer" not in calls
                assert sum(msg.get("type") == "synthetic" and "expired" in msg.get("text", "")
                           for msg in lab.messages(origin)) == 1

                terminal.send("/tp-review 1\r")
                terminal.expect("Select reviewers")
                form, = lab.api(origin + "/form")
                lab.api(f'{origin}/form/{form["id"]}/reply', {"answer": {"reviewers": ["review/risk"]}})
                def failures():
                    return [msg for msg in lab.messages(origin)
                            if msg.get("metadata", {}).get("toolsProgrammerReviewFailure") == form["id"]]

                wait_for(failures, "Failure notice not saved")
                # The terminal can redraw the toast title in separate cells.
                terminal.expect("validation")
                assert len(failures()) == 1 and "The report did not pass validation." in failures()[0]["text"]
                assert "reviewer" not in calls
                assert not any(msg.get("type") == "synthetic" for msg in lab.messages(control))
            finally:
                terminal.close(force=True)
    print("Selector rendered without reopening; expiry and simulated report rejection each showed one toast and one saved notice. No reviewer calls.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opencode", type=Path, required=True)
    parser.add_argument("--temp-root", type=Path)
    parser.add_argument("--modules", type=Path, help="use a staged client bundle")
    args = parser.parse_args()
    probe(args.opencode.resolve(strict=True), args.temp_root, args.modules)
