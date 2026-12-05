#!/usr/bin/env python3
"""Write the two pre-authorized fallback credentials in an administrator's SSH session."""
import fcntl
import getpass
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

DIRECTORY = Path("/etc/pswb-gateway")
CONFIG = DIRECTORY / "providers.json"
BASE = "https://vvvvvip.tststs.shop/v1"
MODELS = {"image": "gpt-image-2.6", "vision": "gpt-6.1-sol"}


def configure():
    if os.geteuid() != 0 or not sys.stdin.isatty():
        sys.exit("Open this command as root in an interactive SSH terminal.")
    os.umask(0o077)
    with (DIRECTORY / ".configure.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        original = CONFIG.read_bytes()
        config = json.loads(original)
        if not all(config.get("primary", {}).get(role, {}).get("key") for role in MODELS):
            sys.exit("The existing WD configuration could not be verified.")
        print("Fallback for " + BASE + ". Press Ctrl+C to leave without saving.")
        alternate = {}
        for role, model in MODELS.items():
            key = getpass.getpass(f"{role} key for {model} (hidden): ")
            if not key or any(char.isspace() for char in key):
                sys.exit("Both provider keys must be supplied without whitespace. Nothing was saved.")
            alternate[role] = {"baseUrl": BASE, "model": model, "key": key}
        if CONFIG.read_bytes() != original:
            sys.exit("The configuration changed while waiting for input. Nothing was saved.")
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup = DIRECTORY / ("providers.before-alternate-" + stamp + ".json")
        with backup.open("xb") as saved:
            saved.write(original)
            saved.flush()
            os.fsync(saved.fileno())
        config["alternate"] = alternate
        name = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DIRECTORY, delete=False) as staged:
                name = staged.name
                json.dump(config, staged)
                staged.flush()
                os.fsync(staged.fileno())
            os.replace(name, CONFIG)
        finally:
            if name and os.path.exists(name):
                os.unlink(name)
        print("Saved. When model requests are idle, restart pswb-gateway to load the new credentials.")
        print("Root-only backup: " + str(backup))


if __name__ == "__main__":
    try:
        configure()
    except (KeyboardInterrupt, EOFError):
        sys.exit("Cancelled.")
