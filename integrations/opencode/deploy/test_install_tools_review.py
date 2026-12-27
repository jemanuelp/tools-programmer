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

    def test_native_configuration_is_explicit(self):
        config = json.loads((HERE / "service.example.json").read_text())
        self.assertNotIn("executionMode", json.loads(INSTALLER.validate_config(json.dumps(config).encode())))
        for mode in ("native", "isolated"):
            config["executionMode"] = mode
            self.assertEqual(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["executionMode"], mode)
        config["executionMode"] = "automatic"
        with self.assertRaises(INSTALLER.InstallError):
            INSTALLER.validate_config(json.dumps(config).encode())

    def test_automatic_dispatch_requires_explicit_configuration(self):
        config = json.loads((HERE / "service.example.json").read_text())
        self.assertNotIn("approvalMode", json.loads(INSTALLER.validate_config(json.dumps(config).encode())))
        for mode in ("browser", "on_selection"):
            with self.subTest(mode=mode):
                config["approvalMode"] = mode
                self.assertEqual(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["approvalMode"], mode)
        config["approvalMode"] = True
        with self.assertRaises(INSTALLER.InstallError):
            INSTALLER.validate_config(json.dumps(config).encode())

    def test_native_persistence_is_an_explicit_boolean(self):
        config = json.loads((HERE / "service.example.json").read_text())
        self.assertNotIn("nativePersistence", json.loads(INSTALLER.validate_config(json.dumps(config).encode())))
        for enabled in (True, False):
            config["nativePersistence"] = enabled
            self.assertIs(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["nativePersistence"], enabled)
        config["nativePersistence"] = "true"
        with self.assertRaises(INSTALLER.InstallError):
            INSTALLER.validate_config(json.dumps(config).encode())

    def test_native_model_requires_provider_before_installation(self):
        config = json.loads((HERE / "service.example.json").read_text())
        config.update(executionMode="native", model="fixture-model")
        with self.assertRaises(INSTALLER.InstallError):
            INSTALLER.validate_config(json.dumps(config).encode())
        config["model"] = "fixture/model"
        self.assertEqual(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["model"], "fixture/model")
        config.update(executionMode="isolated", model="fixture-model")
        self.assertEqual(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["model"], "fixture-model")

    def test_native_chat_origin_requires_canonical_non_default_port(self):
        config = json.loads((HERE / "service.example.json").read_text())
        for port in ("04096", "80"):
            with self.subTest(port=port):
                origin = f"http://127.0.0.1:{port}"
                config["chat"]["origin"] = origin
                config["executionMode"] = "native"
                with self.assertRaisesRegex(INSTALLER.InstallError, "canonical OpenCode loopback origin"):
                    INSTALLER.validate_config(json.dumps(config).encode())
                config["executionMode"] = "isolated"
                self.assertEqual(json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["chat"]["origin"], origin)
        config["executionMode"] = "native"
        config["chat"]["origin"] = "http://127.0.0.1:4096"
        self.assertEqual(
            json.loads(INSTALLER.validate_config(json.dumps(config).encode()))["chat"]["origin"],
            "http://127.0.0.1:4096",
        )

    def test_native_files_and_credential_are_only_planned_for_explicit_opt_in(self):
        unit = (HERE / INSTALLER.UNIT.name).read_bytes()
        credential = pathlib.Path("/fixture/token")
        destination = INSTALLER.ETC / "credentials" / "native-host-token"
        plugin = INSTALLER.PREFIX / "integrations/opencode/review-chat-shared-plugin"
        with patch.object(INSTALLER, "read_input", return_value=b"a" * 64) as read:
            self.assertEqual(INSTALLER.native_install_files(False, unit, None, HERE.parent), (unit, {}))
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.native_install_files(False, unit, credential, HERE.parent)
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.native_install_files(True, unit, None, HERE.parent)
            self.assertFalse(read.called)
            configured, files = INSTALLER.native_install_files(True, unit, credential, HERE.parent)
            read.assert_any_call(credential, 8192, private=True)
            self.assertIn(b"\nLoadCredential=native-host-token:/etc/tools-review/credentials/native-host-token\n", configured)
            self.assertNotIn(b"a" * 64, configured)
            self.assertEqual(files[destination], (b"a" * 64, 0o600, False))
            self.assertEqual(set(files), {destination, plugin / "index.mjs", plugin / "package.json"})
            read.return_value = b"not-a-token"
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.native_install_files(True, unit, credential, HERE.parent)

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

    def test_native_plan_preserves_packaged_plugin_bytes(self):
        unit = (HERE / INSTALLER.UNIT.name).read_bytes()
        credential = HERE / "synthetic-token"

        def read(path, limit, private=False):
            if path == credential:
                self.assertTrue(private)
                return b"a" * 64 + b"\n"
            return path.read_bytes()

        with patch.object(INSTALLER, "read_input", side_effect=read):
            configured, files = INSTALLER.native_install_files(True, unit, credential, HERE.parent)
        destination = INSTALLER.ETC / "credentials/native-host-token"
        self.assertEqual(files[destination], (b"a" * 64, 0o600, False))
        self.assertNotIn(b"a" * 64, configured)
        for name in ("index.mjs", "package.json"):
            relative = pathlib.Path("review-chat-shared-plugin") / name
            target = INSTALLER.PREFIX / "integrations/opencode" / relative
            self.assertEqual(files[target], ((HERE.parent / relative).read_bytes(), 0o644, False))

    def test_native_plan_rejects_ambiguous_unit_templates(self):
        templates = (
            b"[Unit]\n",
            b"\n[Service]\n\n[Service]\n",
            b"\n[Service]\nLoadCredential=native-host-token:/fixture\n",
        )
        for unit in templates:
            with self.subTest(unit=unit):
                with patch.object(INSTALLER, "read_input", return_value=b"a" * 64):
                    with self.assertRaisesRegex(INSTALLER.InstallError, "Unexpected native service unit template"):
                        INSTALLER.native_install_files(True, unit, HERE / "synthetic-token", HERE.parent)

    def test_existing_symlink_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "config"
            path.symlink_to("absent")
            with self.assertRaises(INSTALLER.InstallError):
                INSTALLER.check_target(path, b"anything", 0o600, 0, 0)


if __name__ == "__main__":
    unittest.main()
