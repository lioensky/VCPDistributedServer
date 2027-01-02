"""Resolve VCP civil time for HealthQuery, including Windows runtimes."""
import os
from datetime import timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

BEIJING = 'Asia/Shanghai'


def _file_timezone():
    config = Path(__file__).resolve().parents[2] / 'config.env'
    try:
        for line in config.read_text(encoding='utf-8-sig').splitlines():
            key, _, source = line.partition('=')
            if key.strip() == 'DEFAULT_TIMEZONE':
                return source.split('#', 1)[0].strip().strip(chr(34) + chr(39))
    except FileNotFoundError:
        pass
    return None


def vcp_timezone(override=None):
    configured = os.environ.get(override) if override else None
    name = configured or os.environ.get('DEFAULT_TIMEZONE') or _file_timezone() or BEIJING
    try:
        return ZoneInfo(name.strip())
    except (ValueError, ZoneInfoNotFoundError):
        return timezone(timedelta(hours=8), BEIJING)
