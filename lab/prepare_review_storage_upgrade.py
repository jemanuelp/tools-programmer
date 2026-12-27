#!/usr/bin/env python3
"""Stage a narrow storage-only overlay for the older installed review service."""

import argparse
import hashlib
import json
import shutil
from pathlib import Path


SOURCE = Path(__file__).resolve().parents[1] / "integrations" / "opencode"
MODULES = "integrations/opencode/"
RUNTIME = MODULES + "review-service-runtime.mjs"
SERVICE = MODULES + "review-shared-service.mjs"
OWNED = MODULES + "review-opencode-owned.mjs"
CONTROL = MODULES + "review-storage-control.mjs"
BINARY = "bin/tools-programmer"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_file(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a regular file: {path.name}")
    return path.read_bytes()


def patch_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError("Installed source does not match the supported maintenance profile")
    return text.replace(old, new, 1)


def patch_runtime(text):
    changes = (
        ('import { startSharedReviewService } from "./review-shared-service.mjs"\n',
         'import { startSharedReviewService } from "./review-shared-service.mjs"\n'
         'import { configuredNativeReviewStorage } from "./review-opencode-owned.mjs"\n'),
        ("  path, tempBase, journal, transcript,\n",
         "  path, tempBase, journal, transcript, nativePersistence,\n"),
        ('      typeof path !== "string" || !path ||',
         '      (nativePersistence !== undefined && typeof nativePersistence !== "boolean") ||\n'
         '      typeof path !== "string" || !path ||'),
        ("    socketPath, socketMode, port, origin, issuer, audience, email, loadKeys, select, journal, transcript,\n",
         "    socketPath, socketMode, port, origin, issuer, audience, email, loadKeys, select, journal, transcript,\n"
         "    storage: nativePersistence === true\n"
         "      ? configuredNativeReviewStorage({ executable, database, project, repository }) : undefined,\n"),
    )
    for old, new in changes:
        text = patch_once(text, old, new)
    return text


def patch_service(text):
    changes = (
        ('import { createReviewChatControl } from "./review-chat-control.mjs"\n',
         'import { createReviewChatControl } from "./review-chat-control.mjs"\n'
         'import { withReviewStorageControl } from "./review-storage-control.mjs"\n'),
        ("resolve, select, openExecutor, journal, transcript }) {",
         "resolve, select, openExecutor, journal, transcript, storage }) {"),
        ("}, createReviewChatControl(coordinator.chat))",
         "}, withReviewStorageControl(createReviewChatControl(coordinator.chat), storage))"),
    )
    for old, new in changes:
        text = patch_once(text, old, new)
    return text


def patch_release_runtime(text):
    for old, new in (
        ('import { startSharedReviewService } from "./review-shared-service.mjs"\n',
         'import { startSharedReviewService } from "./review-shared-service.mjs"\n'
         'import { configuredNativeReviewStorage } from "./review-opencode-owned.mjs"\n'),
        ("  path, tempBase, journal, transcript, nativeHost, approvalMode, verifyNativeBroker, onWorkerDiagnostic,\n",
         "  path, tempBase, journal, transcript, nativeHost, approvalMode, verifyNativeBroker, onWorkerDiagnostic, nativePersistence,\n"),
        ('      typeof path !== "string" || !path ||',
         '      (nativePersistence !== undefined && typeof nativePersistence !== "boolean") ||\n'
         '      typeof path !== "string" || !path ||'),
        ("    openNativeExecutor: nativeHost?.openNativeExecutor, nativeChannel: nativeHost?.channel,\n",
         "    openNativeExecutor: nativeHost?.openNativeExecutor, nativeChannel: nativeHost?.channel,\n"
         "    storage: nativePersistence === true\n"
         "      ? configuredNativeReviewStorage({ executable, database, project, repository }) : undefined,\n"),
    ):
        text = patch_once(text, old, new)
    return text


def patch_release_service(text):
    for old, new in (
        ('import { createReviewChatControl, createReviewNativeBroker, createReviewReportReader } from "./review-chat-control.mjs"\n',
         'import { createReviewChatControl, createReviewNativeBroker, createReviewReportReader } from "./review-chat-control.mjs"\n'
         'import { withReviewStorageControl } from "./review-storage-control.mjs"\n'),
        ("  nativeChannel, journal, transcript, approvalMode }) {",
         "  nativeChannel, journal, transcript, approvalMode, storage }) {"),
        ("},\n    createReviewChatControl(coordinator.chat, nativePath === undefined ? nativeChannel : undefined,\n"
         "      { reportReads: readPath === undefined }))",
         "},\n    withReviewStorageControl(createReviewChatControl(coordinator.chat, nativePath === undefined ? nativeChannel : undefined,\n"
         "      { reportReads: readPath === undefined }), storage))"),
    ):
        text = patch_once(text, old, new)
    return text


def prepare(installed, binary, output):
    files = {}
    for relative, overlay in ((RUNTIME, patch_runtime), (SERVICE, patch_service)):
        before = read_file(installed / relative)
        files[relative] = (before, overlay(before.decode()).encode())
    for relative in (OWNED, CONTROL):
        if (installed / relative).exists() or (installed / relative).is_symlink():
            raise ValueError(f"New overlay file already exists: {Path(relative).name}")
        files[relative] = (None, read_file(SOURCE / Path(relative).name))
    files[BINARY] = (read_file(installed / BINARY), read_file(binary))
    output.mkdir(mode=0o700)
    try:
        manifest = []
        for relative, (old, new) in files.items():
            destination = output / relative
            destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            destination.write_bytes(new)
            destination.chmod(0o700 if relative == BINARY else 0o600)
            manifest.append({
                "path": relative, "expected_installed_sha256": digest(old) if old is not None else None,
                "staged_sha256": digest(new),
            })
        receipt = output / "manifest.json"
        receipt.write_text(json.dumps({"version": 1, "files": manifest}, indent=2) + "\n")
        receipt.chmod(0o600)
    except Exception:
        shutil.rmtree(output)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("installed", "binary", "output"):
        parser.add_argument(f"--{option}", type=Path, required=True)
    args = parser.parse_args()
    prepare(args.installed, args.binary, args.output)
    print(f"Private overlay staged: {args.output}")
