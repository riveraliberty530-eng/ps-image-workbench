import importlib.util
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path


tool = Path(__file__).resolve().with_name("manage-channels.py")
spec = importlib.util.spec_from_file_location("manage_channels", tool)
channels = importlib.util.module_from_spec(spec)
spec.loader.exec_module(channels)
node = shutil.which("node")
admin = tool.parents[1] / "admin.mjs"


class ManageChannelsTest(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.path = Path(self.scratch.name) / "providers.json"
        self.legacy = {"primary": {"image": {"baseUrl": "https://image.invalid/v1", "model": "original",
                                            "key": "private-main"}},
                       "alternate": {"image": {"baseUrl": "https://other.invalid/v1", "model": "other",
                                              "key": "private-alt"}}, "meta": {"tag": 1}}
        self.path.write_text(json.dumps(self.legacy), encoding="utf-8")

    def parsed(self):
        return channels.channel_config(channels.read_json(self.path.read_bytes()))

    def args(self, *args):
        return channels.parser().parse_args(args)

    def validator(self, path):
        channels.validate(path, node, str(admin))

    def test_migration_order_and_safe_list(self):
        cfg = self.parsed()
        self.assertEqual(cfg["channels"][1]["image"]["alias"], "original")
        self.assertEqual(cfg["meta"], {"tag": 1})
        formatted = json.dumps(channels.summary(cfg))
        self.assertIn("original", formatted)
        for forbidden in ["private-main", "private-alt", "https://", "baseUrl", '"key"']:
            self.assertNotIn(forbidden, formatted)
        channels.update_channels(cfg, self.args("first", "alternate"))
        self.assertEqual(cfg["channels"][0]["name"], "alternate")
        channels.update_channels(cfg, self.args("remove", "alternate"))
        with self.assertRaisesRegex(ValueError, "一个可用渠道"):
            channels.update_channels(cfg, self.args("remove", "wd"))

    @unittest.skipUnless(node, "node required for production configuration validator")
    def test_valid_import_replace_first_and_atomic_backup(self):
        cfg = self.parsed()
        source = self.path.with_name("mapped.json")
        new = {"name": "generic", "image": {"model": "native", "protocol": "http-json", "alias": "public",
               "baseUrl": "https://mapped.invalid", "key": "__PROMPT__", "mappings": {"images/generations": {
               "path": "generate", "body": {"description": "{{prompt}}"}, "result": {"url": "result.uri"}}}}}
        source.write_text(json.dumps(new), encoding="utf-8")
        ask = lambda role: role + "-hidden"
        channels.update_channels(cfg, self.args("import", str(source)), ask)
        self.assertEqual(cfg["channels"][2]["image"]["key"], "image-hidden")
        with self.assertRaisesRegex(ValueError, "已有同名渠道"):
            channels.update_channels(cfg, self.args("import", str(source)), ask)
        channels.update_channels(cfg, self.args("import", str(source), "--replace", "--first"), ask)
        self.assertEqual(len(cfg["channels"]), 3)
        self.assertEqual(cfg["channels"][0]["name"], "generic")
        original = self.path.read_bytes()
        backup = channels.save(self.path, original, cfg, self.validator)
        self.assertEqual(backup.read_bytes(), original)
        self.assertEqual(json.loads(self.path.read_bytes()), cfg)
        if sys.platform != "win32":
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(backup.stat().st_mode & 0o777, 0o600)

    @unittest.skipUnless(node, "node required for production configuration validator")
    def test_failed_real_validation_keeps_entire_config_unchanged(self):
        cfg = self.parsed()
        channels.update_channels(cfg, self.args("add", "demo", "--base-url", "file:///forbidden",
                                  "--image-model", "custom", "--image-alias", "original"), lambda _: "private-qa")
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, "校验失败"):
            channels.save(self.path, original, cfg, self.validator)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_external_changes_and_backup_retention(self):
        cfg = self.parsed()
        unrelated = self.path.with_name("providers.before-channel-readme.json")
        unrelated.write_text("keep", encoding="utf-8")
        original = self.path.read_bytes()
        external = b'{"channels":[]}'
        def external_edit(_):
            self.path.write_bytes(external)
        with self.assertRaisesRegex(ValueError, "期间已更新"):
            channels.save(self.path, original, cfg, external_edit)
        self.assertEqual(self.path.read_bytes(), external)
        for _ in range(channels.BACKUP_LIMIT + 2):
            channels.save(self.path, self.path.read_bytes(), cfg, lambda _: None)
        backups = [p for p in self.path.parent.iterdir() if channels.BACKUP_NAME.fullmatch(p.name)]
        self.assertEqual(len(backups), channels.BACKUP_LIMIT)
        self.assertEqual(unrelated.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
