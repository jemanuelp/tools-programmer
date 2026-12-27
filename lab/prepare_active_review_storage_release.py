#!/usr/bin/env python3
"""Prepare a new persistence-enabled copy of an older local release."""

import argparse
import json
from pathlib import Path
import re
import shutil

from prepare_review_storage_upgrade import SOURCE, digest, patch_release_runtime, patch_release_service, read_file

CHANGES = {
    "review-service-runtime.mjs": patch_release_runtime,
    "review-shared-service.mjs": patch_release_service,
}
ADDITIONS = {"review-opencode-owned.mjs", "review-storage-control.mjs"}
ASSET_NAME = re.compile(r"review-[a-z0-9-]+\.(?:mjs|json)")


def prepare(source, output):
    if source.is_symlink() or not source.is_dir():
        raise ValueError("Expected an explicit regular release directory")
    assets = {p.name: read_file(p) for p in sorted(source.iterdir()) if ASSET_NAME.fullmatch(p.name)}
    if len(assets) != len(list(source.iterdir())) or not assets.keys() >= CHANGES.keys() | {"review-service-main.mjs"}:
        raise ValueError("Unexpected active release inventory")
    if assets.keys() & ADDITIONS:
        raise ValueError("Active release already includes storage modules")
    patched = {name: CHANGES[name](raw.decode()).encode() if name in CHANGES else raw for name, raw in assets.items()}
    for name in ADDITIONS:
        patched[name] = read_file(SOURCE / name)
    output.mkdir(mode=0o700)
    try:
        package = output / "release"
        package.mkdir(mode=0o700)
        manifest = {"version": 1, "source": str(source.absolute()), "files": []}
        for name, payload in sorted(patched.items()):
            path = package / name
            path.write_bytes(payload)
            path.chmod(0o600)
            manifest["files"].append({"name": name, "before": digest(assets[name]) if name in assets else None,
                                      "after": digest(payload)})
        receipt = output / "manifest.json"
        receipt.write_text(json.dumps(manifest, indent=2) + "\n")
        receipt.chmod(0o600)
    except Exception:
        shutil.rmtree(output)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    prepare(args.source, args.output)
    print(f"Private release candidate: {args.output}")
