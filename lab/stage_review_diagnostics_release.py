#!/usr/bin/env python3
"""Stage and fingerprint diagnostics bundles without editing the installation."""
import argparse
import json
import re
from pathlib import Path

from prepare_review_storage_upgrade import SOURCE, digest, patch_once, read_file


RUNTIME = "review-service-runtime.mjs"
STORAGE = {"review-opencode-owned.mjs", "review-storage-control.mjs"}
CLIENT = {
    "review-opencode-owned.mjs",
    "review-opencode-entry.mjs",
    "review-opencode-owned-plugin/form-sync.mjs",
}
SERVICE_ASSET = re.compile(r"review-[a-z0-9-]+\.(?:mjs|json)")


def stage(service, client, binary, output):
    if service.resolve(strict=True) != service or client.resolve(strict=True) != client:
        raise ValueError("Use canonical installed directories")
    old = {p.name: read_file(p) for p in service.iterdir() if SERVICE_ASSET.fullmatch(p.name)}
    if set(old) != {p.name for p in service.iterdir()} or not old.keys() >= STORAGE | {RUNTIME, "review-service-main.mjs"}:
        raise ValueError("Expected the active storage-enabled service release")
    runtime = patch_once(old[RUNTIME].decode(), 'import { isAbsolute } from "node:path"\n',
                         'import { isAbsolute } from "node:path"\nimport { fileURLToPath } from "node:url"\n')
    runtime = patch_once(runtime, "configuredNativeReviewStorage({ executable, database, project, repository })",
                         'configuredNativeReviewStorage({ executable: fileURLToPath(new URL("./tools-programmer", import.meta.url)), database, project, repository })')
    executable = read_file(binary)
    release = {**old, RUNTIME: runtime.encode(), "tools-programmer": executable}
    release.update({name: read_file(SOURCE / name) for name in STORAGE})
    old_client = {p.relative_to(client).as_posix(): read_file(p) for p in client.rglob("*") if not p.is_dir()}
    if not old_client.keys() >= CLIENT | {"review-opencode-owned-plugin/package.json"}:
        raise ValueError("Expected the installed native review plugin bundle")
    next_client = {**old_client, **{name: read_file(SOURCE / name) for name in CLIENT}}
    output.mkdir(mode=0o700)
    for label, assets, previous in (("release", release, old), ("client", next_client, old_client)):
        entries = []
        for name, data in sorted(assets.items()):
            destination = output / label / name
            destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            destination.write_bytes(data)
            destination.chmod(0o700 if name == "tools-programmer" else 0o600)
            entries.append({"name": name, "before": digest(previous[name]) if name in previous else None,
                            "after": digest(data)})
        name = "manifest.json" if label == "release" else "client-manifest.json"
        (output / name).write_text(json.dumps({"files": entries}, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("service", "client", "binary", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    args = parser.parse_args()
    stage(args.service, args.client, args.binary, args.output)
