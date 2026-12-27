"""Opt-in system installer. Run with /usr/bin/python3 -I from a trusted bundle."""

import argparse
import grp
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

USER = "tools-review"
GROUP = "tools-review-clients"
CONFIG_GROUP = "tools-review-config"
PREFIX = Path("/opt/tools-review")
ETC = Path("/etc/tools-review")
UNIT = Path("/etc/systemd/system/tools-review.service")
LOCK = Path("/run/tools-review-install.lock")
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"}
FIXED = {
    "socketPath": "/run/tools-review/chat.sock",
    "socketMode": 0o660,
    "tempBase": "/var/lib/tools-review/worker-tmp",
    "executable": "/opt/tools-review/bin/tools-programmer",
    "opencode": "/opt/tools-review/bin/opencode",
    "path": "/opt/tools-review/bin:/usr/bin:/bin",
}


class InstallError(Exception):
    pass


def validate_config(data):
    try:
        config = json.loads(data)
        if not isinstance(config, dict):
            raise ValueError()
        required = {"port", "origin", "issuer", "audience", "email", "chat",
                    "project", "repository", "checkout", "database", "model"}
        if required - config.keys() or config.keys() - (required | FIXED.keys() | {"executionMode", "approvalMode", "nativePersistence"}):
            raise ValueError()
        if type(config.get("nativePersistence", False)) is not bool:
            raise ValueError()
        mode = config.get("executionMode", "isolated")
        if mode not in ("isolated", "native") or config.get("approvalMode", "browser") not in ("browser", "on_selection"):
            raise ValueError()
        for key, value in FIXED.items():
            if key in config and config[key] != value:
                raise InstallError(f"Unsupported value for fixed setting: {key}")
        for key in required - {"port", "chat"}:
            if not isinstance(config[key], str) or not config[key].strip() or any(
                    ord(c) < 32 for c in config[key]):
                raise ValueError()
        if mode == "native" and not re.fullmatch(
                r"[\w.-]+/[\w./:-]+", config["model"], re.ASCII):
            raise InstallError("Native mode requires a provider/model identifier")
        for key in ("checkout", "database"):
            if not Path(config[key]).is_absolute():
                raise ValueError()
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", config["repository"], re.ASCII):
            raise ValueError()
        if not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", config["issuer"]):
            raise ValueError()
        origin = urlsplit(config["origin"])
        if origin.scheme != "https" or not origin.hostname or origin.username or origin.path or origin.query or origin.fragment:
            raise ValueError()
        if type(config["port"]) is not int or not 1 <= config["port"] <= 65535:
            raise ValueError()
        chat = config["chat"]
        if not isinstance(chat, dict) or chat.keys() != {"origin", "directory", "username"}:
            raise ValueError()
        if not all(isinstance(value, str) and value.strip() for value in chat.values()):
            raise ValueError()
        chat_origin = chat["origin"]
        if (not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", chat_origin) or
                not Path(chat["directory"]).is_absolute() or
                ":" in chat["username"]):
            raise ValueError()
        port = urlsplit(chat_origin).port
        if not port:
            raise ValueError()
        # The native host requires URL.origin to match its input and URL.port to be set.
        if mode == "native" and (port == 80 or chat_origin != f"http://127.0.0.1:{port}"):
            raise InstallError("Native mode requires a canonical OpenCode loopback origin with a non-default port")
        return (json.dumps(config | FIXED, sort_keys=True, indent=2) + "\n").encode()
    except (ValueError, UnicodeError):
        raise InstallError("Invalid service configuration; see service.example.json") from None


def trusted_directory(path):
    if not path.is_absolute() or ".." in path.parts:
        raise InstallError("Expected a canonical absolute path")
    for part in (*reversed(path.parents), path):
        st = part.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise InstallError(f"Unsafe directory: {part}")


def read_input(path, limit, private=False):
    trusted_directory(path.parent)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        st = os.fstat(source.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or
                st.st_mode & (0o077 if private else 0o022) or not 0 < st.st_size <= limit):
            raise InstallError("Input must be a trusted root-owned regular file")
        data = source.read(limit + 1)
        if len(data) != st.st_size:
            raise InstallError("Input changed while reading")
    if private and (not data.strip() or re.search(rb"[\r\n\0]", data.strip())):
        raise InstallError("Invalid credential file")
    return data


def check_target(path, data, mode, uid, gid):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != mode or
            (st.st_uid, st.st_gid) != (uid, gid) or st.st_size != len(data) or
            path.read_bytes() != data):
        raise InstallError(f"Installation conflict: {path}; nothing will be overwritten")
    return True


def native_install_files(enabled, unit, credential, integrations):
    if enabled != (credential is not None):
        raise InstallError("Select native mode and supply --native-host-token-file together")
    if not enabled:
        return unit, {}
    token = read_input(credential, 8192, private=True).strip()
    if not re.fullmatch(rb"[a-f0-9]{64}", token):
        raise InstallError("Invalid native host credential")
    section = b"\n[Service]\n"
    if unit.count(section) != 1 or b"LoadCredential=native-host-token:" in unit:
        raise InstallError("Unexpected native service unit template")
    destination = ETC / "credentials" / "native-host-token"
    unit = unit.replace(section, section + f"LoadCredential=native-host-token:{destination}\n".encode(), 1)
    package = Path("review-chat-shared-plugin")
    files = {destination: (token, 0o600, False)}
    for name in ("index.mjs", "package.json"):
        relative = package / name
        files[PREFIX / "integrations/opencode" / relative] = (
            read_input(integrations / relative, 1 << 20), 0o644, False,
        )
    return unit, files


def run(*args):
    result = subprocess.run(args, env=ENV, cwd="/", stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    if result.returncode:
        raise InstallError(f"{args[0]} {args[1]} failed (exit {result.returncode})")


def exact_directory(path, mode):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(st.st_mode) or (st.st_uid, st.st_gid) != (0, 0) or stat.S_IMODE(st.st_mode) != mode:
        raise InstallError(f"Installation directory conflict: {path}")
    return True


def lookup(lookup_fn, key):
    try:
        return lookup_fn(key)
    except KeyError:
        return None


CLIENT_PROBE = """
import os, socket, sys, time
for path in ("/etc/tools-review/service.json", "/etc/tools-review/credentials/chat-password",
             "/etc/tools-review/credentials/model-key",
             "/etc/tools-review/credentials/native-host-token"):
    if os.access(path, os.R_OK):
        sys.exit(1)
for _ in range(80):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.25)
            sock.connect(sys.argv[1])
        sys.exit(0)
    except OSError:
        time.sleep(0.25)
sys.exit(1)
"""


def wait_ready(client):
    try:
        run("runuser", "-u", client, "--", "/usr/bin/python3", "-I", "-c", CLIENT_PROBE, FIXED["socketPath"])
    except InstallError:
        raise InstallError("Could not verify socket-only access as the selected OpenCode account") from None
    run("systemctl", "is-active", "--quiet", UNIT.name)


def install(args):
    if os.geteuid() != 0:
        raise InstallError("Explicit root invocation is required")
    client = lookup(pwd.getpwnam, args.client_user)
    if not client or client.pw_uid == 0 or client.pw_name == USER:
        raise InstallError("Select an existing non-root OpenCode account distinct from the service")
    integrations = Path(__file__).absolute().parent.parent
    bundle = integrations.parent.parent
    trusted_directory(integrations)
    trusted_directory(Path("/opt"))
    trusted_directory(UNIT.parent)
    targets = {}

    def add(destination, content, mode, service_group=False):
        targets[destination] = (content, mode, service_group)

    for binary in ("node", "opencode", "tools-programmer"):
        add(PREFIX / "bin" / binary, read_input(bundle / "bin" / binary, 512 << 20), 0o755)
    names = {"review-pack.json", "review-service-main.mjs"}
    names.update(p.name for p in integrations.glob("review-*.mjs") if not p.name.endswith(".test.mjs"))
    for name in sorted(names):
        add(PREFIX / "integrations/opencode" / name, read_input(integrations / name, 1 << 20), 0o644)
    for name in ("index.mjs", "package.json"):
        relative = Path("review-chat-plugin") / name
        add(PREFIX / "integrations/opencode" / relative, read_input(integrations / relative, 1 << 20), 0o644)
    config = validate_config(read_input(args.config, 64 << 10))
    native = json.loads(config).get("executionMode") == "native"
    unit, native_files = native_install_files(
        native, read_input(integrations / "deploy" / UNIT.name, 32 << 10),
        args.native_host_token_file, integrations,
    )
    targets.update(native_files)
    add(UNIT, unit, 0o644)
    add(ETC / "service.json", config, 0o640, True)
    for name, path in (("chat-password", args.chat_password_file), ("model-key", args.model_key_file)):
        add(ETC / "credentials" / name, read_input(path, 8192, private=True), 0o600)

    directories = {PREFIX: 0o755, PREFIX / "bin": 0o755, PREFIX / "integrations": 0o755,
                   PREFIX / "integrations/opencode": 0o755,
                   PREFIX / "integrations/opencode/review-chat-plugin": 0o755,
                   ETC: 0o755, ETC / "credentials": 0o700}
    if native:
        directories[PREFIX / "integrations/opencode/review-chat-shared-plugin"] = 0o755
    guard = os.open(LOCK, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        group = lookup(grp.getgrnam, GROUP)
        config_group = lookup(grp.getgrnam, CONFIG_GROUP)
        user = lookup(pwd.getpwnam, USER)
        if user and (not group or user.pw_uid in (0, client.pw_uid) or user.pw_gid != group.gr_gid or
                     user.pw_shell != "/usr/sbin/nologin" or user.pw_dir != "/var/lib/tools-review"):
            raise InstallError("Existing service account does not match the expected identity")
        client_groups = os.getgrouplist(client.pw_name, client.pw_gid)
        if config_group and (config_group.gr_gid == 0 or config_group.gr_gid in client_groups or
                             (group and config_group.gr_gid == group.gr_gid)):
            raise InstallError("The selected OpenCode account must not share the service configuration group")
        existing_dirs = {path for path, mode in directories.items() if exact_directory(path, mode)}
        existing_files = set()
        for path, (content, mode, service_group) in targets.items():
            if check_target(path, content, mode, 0, config_group.gr_gid if config_group and service_group else 0):
                if service_group and not config_group:
                    raise InstallError("Service configuration exists without the expected private group")
                existing_files.add(path)
        if not group:
            run("groupadd", "--system", GROUP)
            group = grp.getgrnam(GROUP)
        if not config_group:
            run("groupadd", "--system", CONFIG_GROUP)
            config_group = grp.getgrnam(CONFIG_GROUP)
        if not user:
            run("useradd", "--system", "--gid", GROUP, "--home-dir", "/var/lib/tools-review",
                "--shell", "/usr/sbin/nologin", USER)
        for path, mode in directories.items():
            if path not in existing_dirs:
                path.mkdir(mode=mode)
                path.chmod(mode)
        for path, (content, mode, service_group) in targets.items():
            if path in existing_files:
                continue
            fd, temporary = tempfile.mkstemp(prefix=".install-", dir=path.parent)
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(content)
                    stream.flush()
                    os.fchown(stream.fileno(), 0, config_group.gr_gid if service_group else 0)
                    os.fchmod(stream.fileno(), mode)
                    os.fsync(stream.fileno())
                os.link(temporary, path)
            finally:
                os.unlink(temporary)
        run("systemctl", "daemon-reload")
        run("systemctl", "enable", "--now", UNIT.name)
        if group.gr_gid not in client_groups:
            run("usermod", "--append", "--groups", GROUP, "--", client.pw_name)
        wait_ready(client.pw_name)
    finally:
        os.close(guard)
        LOCK.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("config", "chat-password-file", "model-key-file"):
        parser.add_argument(f"--{flag}", required=True, type=Path)
    parser.add_argument("--native-host-token-file", type=Path,
                        help="Private credential file; required only for explicit native mode")
    parser.add_argument("--client-user", required=True, help="Authorize this existing OpenCode account for socket access only")
    try:
        install(parser.parse_args())
    except InstallError as error:
        print(f"tools-review installer: {error}", file=sys.stderr)
        return 1
    except OSError as error:
        print(f"tools-review installer: filesystem or process operation failed (errno {error.errno})", file=sys.stderr)
        return 1
    print("tools-review.service installed, enabled and active; selected client socket access verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
