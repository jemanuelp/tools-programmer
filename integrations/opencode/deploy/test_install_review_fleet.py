import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import install_review_fleet as installer


class InstallReviewFleetTest(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(tmp)
        self.base = self.root / "state"
        self.unit = self.root / installer.UNIT
        self.manifest = self.base / "private/registry.json"
        self.config = installer.Installation(
            self.base, self.unit, "test-operator", os.getuid(), os.getgid(), os.getgid(),
            owner_uid=os.geteuid(), owner_gid=os.getegid(),
        )

    def test_unit_allows_read_only_home_checkouts_and_hides_other_private_paths(self):
        unit = self.config.unit_bytes().decode().splitlines()
        self.assertIn("ProtectHome=read-only", unit)
        self.assertIn("InaccessiblePaths=-/root -/run/user", unit)
        writable_paths = [line for line in unit if line.startswith("ReadWritePaths=")]
        self.assertEqual(writable_paths, [
            f"ReadWritePaths={self.base}/private {self.base}/projects {self.base}/sockets",
        ])

    def test_plan_does_not_write_and_second_install_is_noop(self):
        initial = list(self.root.iterdir())
        plan = self.config.plan()
        self.assertTrue(plan)
        self.assertEqual(list(self.root.iterdir()), initial)
        with patch.object(installer, "verify_unit"), patch.object(installer, "systemctl") as ctl:
            ctl.side_effect = ["not-found", "", "", "enabled"]
            self.config.apply()
            self.assertEqual([c.args for c in ctl.call_args_list], [
                ("is-enabled", installer.UNIT), ("daemon-reload",), ("enable", installer.UNIT),
                ("is-enabled", installer.UNIT),
            ])
        self.assertEqual(self.config.plan(), [])
        self.manifest.write_bytes(b"existing registry")
        before = [(p, p.stat().st_ino, p.stat().st_mtime_ns) for p in self.root.rglob("*")]
        with patch.object(installer, "systemctl", return_value="enabled") as ctl:
            self.config.apply()
            ctl.assert_called_once_with("is-enabled", installer.UNIT)
        self.assertEqual(before, [(p, p.stat().st_ino, p.stat().st_mtime_ns) for p in self.root.rglob("*")])
        self.assertEqual(self.manifest.read_bytes(), b"existing registry")

    def test_conflict_refuses_before_writes_or_service_actions(self):
        self.unit.write_bytes(b"unrelated service")
        with patch.object(installer, "systemctl") as ctl:
            with self.assertRaises(installer.InstallError):
                self.config.apply()
            ctl.assert_not_called()
        self.assertEqual(self.unit.read_bytes(), b"unrelated service")
        self.assertFalse(self.base.exists())

    def test_never_follows_symlink_at_planned_destination(self):
        foreign = self.root / "foreign"
        foreign.mkdir()
        self.base.symlink_to(foreign, target_is_directory=True)
        with self.assertRaises(installer.InstallError):
            self.config.plan()
        self.assertEqual(list(foreign.iterdir()), [])

    def test_vendor_unit_collision_refuses_before_writes(self):
        with patch.object(installer, "systemctl", return_value="disabled"):
            with self.assertRaises(installer.InstallError):
                self.config.apply()
        self.assertEqual(list(self.root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
