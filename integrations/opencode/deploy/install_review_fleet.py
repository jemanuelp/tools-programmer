#!/usr/bin/env python3
"""Install the shared review helper's Linux service once, without enrolling projects."""

import argparse
from dataclasses import dataclass
import fcntl
import grp
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import tempfile

UNIT = "tools-programmer-review-fleet.service"
BASE = Path("/var/lib/tools-programmer-review-fleet")
UNIT_PATH = Path("/etc/systemd/system") / UNIT
BINARY = Path("/usr/local/bin/tools-programmer")
USERNAME = re.compile(r"[a-z_][a-z0-9_-]{0,30}\Z")


class InstallError(Exception):
    pass


def execute(*args):
    try:
        return subprocess.run(args, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                              text=True, capture_output=True, timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise InstallError(f"Could not confirm {Path(args[0]).name}; inspect state before retrying") from exc


def systemctl(*args):
    result = execute("/usr/bin/systemctl", *args)
    text = result.stdout.strip()
    if result.returncode == 0 or (
        args[0] == "is-enabled" and (result.returncode, text) in {(1, "disabled"), (4, "not-found")}
    ):
        return text
    raise InstallError(f"systemctl {args[0]} failed; inspect the fleet unit before retrying")


def verify_unit(content):
    with tempfile.TemporaryDirectory(prefix="tp-fleet-unit-") as directory:
        unit = Path(directory) / UNIT
        unit.write_bytes(content)
        if execute("/usr/bin/systemd-analyze", "verify", str(unit)).returncode:
            raise InstallError("systemd-analyze rejected the fleet unit")


def metadata(path):
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def trusted_ancestors(path):
    for ancestor in (path, *path.parents):
        info = metadata(ancestor)
        if not info or not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise InstallError(f"Unsafe system parent: {ancestor}")


def create_unit(path, data):
    fd, name = tempfile.mkstemp(prefix=".tp-review-fleet-", dir=path.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            os.fchown(out.fileno(), os.geteuid(), os.getegid())
            os.fchmod(out.fileno(), 0o644)
            out.flush()
            os.fsync(out.fileno())
        os.link(tmp, path)
    finally:
        tmp.unlink()


@dataclass(frozen=True)
class Installation:
    base: Path
    unit: Path
    operator: str
    uid: int
    gid: int
    socket_gid: int
    owner_uid: int = 0
    owner_gid: int = 0

    def dirs(self):
        return (
            (self.base, self.owner_uid, self.owner_gid, 0o711),
            (self.base / "private", self.uid, self.gid, 0o700),
            (self.base / "projects", self.uid, self.gid, 0o711),
            (self.base / "sockets", self.uid, self.socket_gid, 0o2750),
        )

    def unit_bytes(self):
        if not USERNAME.fullmatch(self.operator):
            raise InstallError("Invalid operator account name")
        return f"""[Unit]
Description=Tools Programmer shared review helper
ConditionPathExists={self.base}/private/registry.json
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=exec
User={self.operator}
WorkingDirectory={self.base}
Environment=HOME={self.base}/private
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=GIT_CONFIG_NOSYSTEM=1
ExecStart={BINARY} review-onboarding serve --registry {self.base}/private/registry.json
Restart=on-failure
RestartSec=3s
TimeoutStopSec=20s
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=read-only
InaccessiblePaths=-/root -/run/user
ProtectSystem=strict
ReadWritePaths={self.base}/private {self.base}/projects {self.base}/sockets
RestrictAddressFamilies=AF_UNIX

[Install]
WantedBy=multi-user.target
""".encode()

    def plan(self):
        missing = []
        for path, uid, gid, mode in self.dirs():
            info = metadata(path)
            if info is None:
                missing.append(path)
            elif not stat.S_ISDIR(info.st_mode) or (
                info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)
            ) != (uid, gid, mode):
                raise InstallError(f"Existing directory does not match the installation plan: {path}")
        info = metadata(self.unit)
        if info is None:
            missing.append(self.unit)
        elif not stat.S_ISREG(info.st_mode) or (
            info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)
        ) != (self.owner_uid, self.owner_gid, 0o644) or self.unit.read_bytes() != self.unit_bytes():
            raise InstallError("Existing fleet unit differs; refusing to replace it")
        return missing

    def apply(self):
        missing = self.plan()
        initial = systemctl("is-enabled", UNIT)
        if initial not in {"not-found", "disabled", "enabled"} or (
            self.unit in missing and initial != "not-found"
        ):
            raise InstallError("Unexpected existing fleet unit state")
        if not missing and initial == "enabled":
            return "Already installed; no changes made."
        verify_unit(self.unit_bytes())
        for path, uid, gid, mode in self.dirs():
            if path in missing:
                path.mkdir(0o700)
                os.chown(path, uid, gid, follow_symlinks=False)
                path.chmod(mode)
        if self.unit in missing:
            create_unit(self.unit, self.unit_bytes())
        systemctl("daemon-reload")
        if initial != "enabled":
            systemctl("enable", UNIT)
        if systemctl("is-enabled", UNIT) != "enabled" or self.plan():
            raise InstallError("The fleet installation could not be verified")
        return "Installed and enabled the fleet unit; no service was started."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--operator", required=True, help="existing dedicated unprivileged operator account")
    parser.add_argument("--client-group", required=True, help="existing Unix group allowed to connect to sockets")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        operator = pwd.getpwnam(args.operator)
        group = grp.getgrnam(args.client_group)
        if operator.pw_uid == 0 or operator.pw_gid == 0 or group.gr_gid == 0:
            raise InstallError("Operator and client group must not be root")
        installation = Installation(BASE, UNIT_PATH, args.operator, operator.pw_uid, operator.pw_gid, group.gr_gid)
        trusted_ancestors(BASE.parent)
        trusted_ancestors(UNIT_PATH.parent)
        installation.unit_bytes()
        if args.dry_run:
            # Match the root-owned metadata that --apply would use even
            # when the dry run is invoked by the ordinary client account.
            for path in installation.plan():
                print(f"Would create: {path}")
            print(f"Would ensure {UNIT} is enabled. No changes made; would not start it.")
            return
        if os.geteuid() != 0 or os.getegid() != 0:
            raise InstallError("--apply requires root")
        info = metadata(BINARY)
        if not info or not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise InstallError("Install a trusted Tools Programmer binary first")
        help_result = execute(str(BINARY), "review-onboarding", "serve", "--help")
        if help_result.returncode or "--registry" not in help_result.stdout:
            raise InstallError("The installed Tools Programmer binary does not support --registry")
        parent = os.open(UNIT_PATH.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(parent, fcntl.LOCK_EX | fcntl.LOCK_NB)
            print(installation.apply())
        finally:
            os.close(parent)
    except (InstallError, KeyError, OSError) as exc:
        parser.exit(1, f"Review fleet installer: {exc}\n")


if __name__ == "__main__":
    main()
