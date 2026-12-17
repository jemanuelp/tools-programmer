import importlib.util
import json
import pathlib
import tempfile
import unittest

HERE = pathlib.Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("installer", HERE / "install_tools_review.py")
INSTALLER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALLER)


class InstallerTests(unittest.TestCase):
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
