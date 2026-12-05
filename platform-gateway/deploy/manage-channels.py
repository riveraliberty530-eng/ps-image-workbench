#!/usr/bin/env python3
"""Manage upstream channels in an existing PSWB gateway installation."""
import argparse
import getpass
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path


CONFIG = Path("/etc/pswb-gateway/providers.json")
NODE = "/opt/pswb-gateway/bin/node"
ADMIN = "/opt/pswb-gateway/current/platform-gateway/admin.mjs"
BACKUP_LIMIT = 5
ROLES = ("image", "vision")
BACKUP_NAME = re.compile(r"providers\.before-channel-\d{8}T\d{12}Z\.json$")


def read_json(data):
    try:
        value = json.loads(data)
    except (ValueError, UnicodeError):
        raise ValueError("文件不是有效的 UTF-8 JSON。") from None
    if not isinstance(value, dict):
        raise ValueError("文件顶层需要 JSON 对象。")
    return value


def channel_config(config):
    if "channels" in config:
        if not isinstance(config["channels"], list) or "primary" in config or "alternate" in config:
            raise ValueError("channels 需要数组，且只能使用一种配置格式。")
        return config
    primary = config.get("primary")
    if not isinstance(primary, dict):
        raise ValueError("现有配置缺少 primary 或 channels。")
    channels = [{"name": "wd", **primary}]
    alternate = {"name": "alternate"}
    for role in ROLES:
        value = (config.get("alternate") or {}).get(role)
        if value:
            alternate[role] = {**value, "alias": primary[role]["model"]}
    if len(alternate) > 1:
        channels.append(alternate)
    return {**{k: v for k, v in config.items() if k not in ("primary", "alternate")}, "channels": channels}


def entries(channel, role):
    value = channel.get(role)
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def summary(config):
    rows = []
    for priority, channel in enumerate(config["channels"], 1):
        roles = {role: [{"alias": entry.get("alias", entry["model"]), "model": entry["model"],
                         "protocol": entry.get("protocol", "openai")} for entry in entries(channel, role)]
                 for role in ROLES if entries(channel, role)}
        rows.append({"priority": priority, "name": channel["name"], **roles})
    return rows


def ask_key(role):
    if not sys.stdin.isatty():
        raise ValueError("请在管理员的交互式 SSH 终端中录入 Key。")
    value = getpass.getpass(role + " API Key（隐藏输入）: ").strip()
    if not value or value == "__PROMPT__":
        raise ValueError("需要有效的 API Key。")
    return value


def make_channel(args):
    if args.action == "import":
        return read_json(args.file.read_bytes())
    url = args.base_url or input("API 基础地址: ").strip()
    image = args.image_model
    vision = args.vision_model
    if not image and not vision:
        image = input("生图模型（仅文本渠道可留空）: ").strip()
        vision = input("文本模型（选填）: ").strip()
    if not image and not vision:
        raise ValueError("至少配置一个模型。")
    channel = {"name": args.name}
    for role, model, alias in (("image", image, args.image_alias), ("vision", vision, args.vision_alias)):
        if model:
            channel[role] = {"protocol": "openai", "baseUrl": url, "key": "__PROMPT__", "model": model}
            if alias:
                channel[role]["alias"] = alias
        elif alias:
            raise ValueError("指定公开别名时也需要对应模型。")
    return channel


def update_channels(config, args, ask=ask_key):
    channels = config["channels"]
    adding = args.action in ("add", "import")
    channel = make_channel(args) if adding else None
    name = channel.get("name") if adding else args.name
    if not isinstance(name, str) or not name.strip():
        raise ValueError("渠道需要名称。")
    index = next((i for i, row in enumerate(channels) if row.get("name") == name), None)
    if adding:
        if index is not None and not getattr(args, "replace", False):
            raise ValueError("已有同名渠道。确认替换时使用 import --replace。")
        for role in ROLES:
            for entry in entries(channel, role):
                if not isinstance(entry, dict):
                    raise ValueError("角色配置需要 JSON 对象。")
                if entry.get("key") == "__PROMPT__":
                    entry["key"] = ask(role)
        if index is not None:
            channels.pop(index)
        dest = 0 if args.first else len(channels) if index is None else index
        channels.insert(dest, channel)
    elif index is None:
        raise ValueError("未找到指定渠道。")
    elif args.action == "first":
        channels.insert(0, channels.pop(index))
    elif args.action == "remove":
        if len(channels) == 1:
            raise ValueError("请至少保留一个可用渠道。")
        channels.pop(index)


def validate(path, node=NODE, admin=ADMIN):
    # Plugin code can handle secrets. Only expose the validator's exit status.
    check = subprocess.run([node, admin, "validate", str(path)], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=30)
    if check.returncode:
        raise ValueError("渠道校验失败，请检查模型、操作映射及已安装的适配器。")


def save(config_path, original, config, validator=validate):
    directory = config_path.parent
    name = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=directory, delete=False) as staged:
            name = staged.name
            json.dump(config, staged, ensure_ascii=False, indent=2)
            staged.write("\n")
            staged.flush()
            os.fsync(staged.fileno())
        validator(name)
        if config_path.read_bytes() != original:
            raise ValueError("配置在操作期间已更新，请重新载入后再试。")
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup = directory / ("providers.before-channel-" + stamp + ".json")
        with os.fdopen(os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as saved:
            saved.write(original)
            saved.flush()
            os.fsync(saved.fileno())
        os.replace(name, config_path)
        name = None
        backups = sorted(path for path in directory.glob("providers.before-channel-*.json") if BACKUP_NAME.fullmatch(path.name))
        for stale in backups[:-BACKUP_LIMIT]:
            stale.unlink()
        return backup
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def parser():
    options = argparse.ArgumentParser(description="管理生图中转台上游渠道。优先使用排名靠前且支持所选模型与操作的渠道。")
    commands = options.add_subparsers(dest="action")
    commands.required = True
    commands.add_parser("list", help="列出渠道顺序及公开模型")
    add = commands.add_parser("add", help="录入 OpenAI 兼容渠道")
    add.add_argument("name")
    add.add_argument("--base-url")
    for role in ROLES:
        add.add_argument("--" + role + "-model")
        add.add_argument("--" + role + "-alias")
    add.add_argument("--first", action="store_true")
    imported = commands.add_parser("import", help="从单渠道 JSON 导入任一支持的协议")
    imported.add_argument("file", type=Path)
    imported.add_argument("--replace", action="store_true")
    imported.add_argument("--first", action="store_true")
    for action, help_text in (("first", "将渠道优先级调到第一"), ("remove", "移除一个渠道")):
        commands.add_parser(action, help=help_text).add_argument("name")
    return options


def main():
    args = parser().parse_args()
    if not hasattr(os, "geteuid") or os.geteuid() != 0:
        raise ValueError("请从服务器管理员 SSH 会话运行。")
    import fcntl
    os.umask(0o077)
    with (CONFIG.parent / ".configure.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH if args.action == "list" else fcntl.LOCK_EX)
        original = CONFIG.read_bytes()
        config = channel_config(read_json(original))
        if args.action == "list":
            print(json.dumps(summary(config), ensure_ascii=False, indent=2))
            return
        update_channels(config, args)
        backup = save(CONFIG, original, config)
        print("已保存，原配置备份在 " + str(backup))
        print("等待当前任务完成后执行 systemctl restart pswb-gateway 加载新配置。")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        sys.exit("操作已取消。")
    except (ValueError, OSError, subprocess.SubprocessError, TypeError, KeyError, AttributeError) as exc:
        sys.exit(str(exc) if isinstance(exc, (ValueError, OSError)) else "渠道操作失败，请检查输入和服务器文件。")
