import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

HERE = pathlib.Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("installer", HERE / "install_tools_review.py")
INSTALLER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALLER)


class InstallerTests(unittest.TestCase):
    def test_readiness_checks_the_explicit_unprivileged_client(self):
        with patch.object(INSTALLER, "run") as run:
            INSTALLER.wait_ready("desktop-fixture")
        probe = run.call_args_list[0].args
        self.assertEqual(probe[:4], ("runuser", "-u", "desktop-fixture", "--"))
        self.assertEqual(probe[-1], "/run/tools-review/chat.sock")
        self.assertEqual(run.call_args_list[1].args, ("systemctl", "is-active", "--quiet", INSTALLER.UNIT.name))

    def test_service_configuration_group_is_not_the_socket_group(self):
        unit = (HERE / "tools-review.service").read_text()
        self.assertIn(f"\nGroup={INSTALLER.GROUP}\n", unit)
        self.assertIn(f"\nSupplementaryGroups={INSTALLER.CONFIG_GROUP}\n", unit)
        self.assertNotEqual(INSTALLER.CONFIG_GROUP, INSTALLER.GROUP)

    def test_rejects_executable_override(self):
        config = json.loads((HERE / "service.example.json").read_text())
        config["executable"] = "/tmp/caller-program"
        with self.assertRaisesRegex(INSTALLER.InstallError, "executable"):
            INSTALLER.validate_config(json.dumps(config).encode())

    def test_existing_file_is_never_replaced(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "config"
            path.write_bytes(b"original")
            path.chmod(0o600)
            st = path.stat()
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.check_target(path, b"replacement", 0o600, st.st_uid, st.st_gid)
            self.assertEqual(path.read_bytes(), b"original")
            self.assertTrue(INSTALLER.check_target(path, b"original", 0o600, st.st_uid, st.st_gid))

    def test_existing_symlink_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "config"
            path.symlink_to("absent")
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.check_target(path, b"anything", 0o600, 0, 0)


if __name__ == "__main__":
    unittest.main()
