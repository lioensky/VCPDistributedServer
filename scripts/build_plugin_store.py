#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
Build VCP official plugin store index and per-plugin zip packages.

Usage:
    python scripts/build_plugin_store.py
    python scripts/build_plugin_store.py --plugin XiaohongshuFetch
    python scripts/build_plugin_store.py --strict           # 任一插件打包失败就以非 0 退出（CI 用）
    python scripts/build_plugin_store.py --verify           # 只校验 plugins.json：每条 downloadUrl 都指向仓库里存在的文件
    python scripts/build_plugin_store.py --include-blocked  # 同时收录 plugin-manifest.json.block（标为 disabledByDefault）

输出是可复现的：同样的插件文件 → 逐字节相同的 zip 和 plugins.json（内容没变时 generatedAt 也不变），
所以可以放心交给 CI 自动运行，不会每次产生无意义的改动。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List

SAFE_PLUGIN_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")

DEFAULT_EXCLUDE_DIRS = {
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".venv",
    "venv",
    "env",
    "dist",
    "build",
    "browser_data",
    "downloads",
}

DEFAULT_EXCLUDE_FILE_NAMES = {
    ".DS_Store",
    "Thumbs.db",
    "config.env",
    ".env",
    ".env.local",
    ".env.production",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
}

DEFAULT_EXCLUDE_SUFFIXES = {
    ".pyc",
    ".pyo",
    ".log",
    ".sqlite",
    ".sqlite3",
    ".db",
    ".tmp",
    ".bak",
    ".zip",
    ".tar",
    ".tgz",
    ".gz",
}

CATEGORY_BY_PLUGIN_TYPE = {
    "static": "data-provider",
    "service": "service",
    "hybridservice": "service",
}


ZIP_FIXED_TIME = (1980, 1, 1, 0, 0, 0)

# 生命周期字段：写在 plugin-manifest.json 里就原样带进索引（商店据此标“已废弃 / 被替代 / 需配置后启用”）
LIFECYCLE_BOOL_KEYS = ["deprecated", "disabledByDefault"]
LIFECYCLE_STR_KEYS = ["deprecatedReason", "replacedBy"]


def last_commit_time(root: Path, plugin_dir: Path) -> str:
    """插件目录最后一次提交时间（不算 zip 本身，避免自动打包的提交让时间漂移）。没有 git 历史时返回空。"""
    rel = plugin_dir.relative_to(root).as_posix()
    try:
        out = subprocess.run(
            ["git", "log", "-1", "--format=%cI", "--", rel, f":(exclude){rel}/*.zip"],
            cwd=root, capture_output=True, text=True, timeout=30,
        )
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def repo_root_from_script() -> Path:
    return Path(__file__).resolve().parents[1]


def read_json(path: Path) -> Dict[str, Any]:
    with path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return data


def write_json(path: Path, data: Dict[str, Any]) -> None:
    # 固定 LF：Windows / Linux / CI 上生成的文件逐字节一致
    with path.open("w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def is_safe_plugin_name(name: str) -> bool:
    return bool(name and SAFE_PLUGIN_NAME_RE.fullmatch(name) and not name.startswith("."))


def normalize_category(manifest: Dict[str, Any]) -> str:
    raw = str(manifest.get("category") or "").strip()
    if raw:
        return raw

    plugin_type = str(manifest.get("pluginType") or manifest.get("type") or "").strip().lower()
    if plugin_type in CATEGORY_BY_PLUGIN_TYPE:
        return CATEGORY_BY_PLUGIN_TYPE[plugin_type]

    name = str(manifest.get("name") or "").lower()
    if any(k in name for k in ["image", "gen", "draw", "flux", "doubao", "zimage", "comfy", "novelai"]):
        return "image-generation"
    if any(k in name for k in ["video", "suno", "music"]):
        return "media-generation"
    if any(k in name for k in ["search", "fetch", "crawl", "wiki", "serp", "arxiv", "paper"]):
        return "information-retrieval"
    if any(k in name for k in ["shell", "executor", "file", "backup", "operator"]):
        return "system-integration"
    if any(k in name for k in ["agent", "message", "assistant", "dream", "task"]):
        return "agent-collab"
    if any(k in name for k in ["forum", "bilibili"]):
        return "social"
    if any(k in name for k in ["chrome", "bridge", "capture", "screenshot"]):
        return "browser"
    return "tool"


def should_exclude(path: Path, plugin_dir: Path) -> bool:
    rel_parts = path.relative_to(plugin_dir).parts

    for part in rel_parts:
        if part in DEFAULT_EXCLUDE_DIRS:
            return True

    name = path.name
    if name in DEFAULT_EXCLUDE_FILE_NAMES:
        return True

    lower = name.lower()
    if any(lower.endswith(suffix) for suffix in DEFAULT_EXCLUDE_SUFFIXES):
        return True

    return False


def iter_plugin_files(plugin_dir: Path) -> Iterable[Path]:
    for path in sorted(plugin_dir.rglob("*"), key=lambda p: p.relative_to(plugin_dir).as_posix()):
        if path.is_dir():
            continue
        if should_exclude(path, plugin_dir):
            continue
        yield path


def build_plugin_zip(plugin_dir: Path, plugin_name: str) -> Path:
    zip_path = plugin_dir / f"{plugin_name}.zip"
    if zip_path.exists():
        zip_path.unlink()

    parent_dir_name = plugin_dir.name

    # 可复现：固定顺序、固定时间戳、只保留可执行位 → 内容不变则 zip 逐字节不变
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for file_path in iter_plugin_files(plugin_dir):
            arcname = Path(parent_dir_name) / file_path.relative_to(plugin_dir)
            info = zipfile.ZipInfo(arcname.as_posix(), date_time=ZIP_FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            mode = 0o755 if os.access(file_path, os.X_OK) else 0o644
            info.external_attr = (0o100000 | mode) << 16
            zf.writestr(info, file_path.read_bytes(), compresslevel=9)

    return zip_path


def to_raw_download_url(repo: str, branch: str, zip_path: Path, root: Path) -> str:
    rel = zip_path.relative_to(root).as_posix()
    return f"https://raw.githubusercontent.com/{repo}/{branch}/{rel}"


def make_plugin_entry(
    manifest: Dict[str, Any],
    plugin_name: str,
    zip_url: str,
) -> Dict[str, Any]:
    display_name = str(manifest.get("displayName") or plugin_name).strip()
    description = str(manifest.get("description") or "").strip()
    version = str(manifest.get("version") or "").strip()
    author = str(manifest.get("author") or "VCP Team").strip()
    icon = str(manifest.get("icon") or "extension").strip()

    entry: Dict[str, Any] = {
        "name": plugin_name,
        "displayName": display_name,
        "description": description,
        "version": version,
        "author": author,
        "icon": icon,
        "category": normalize_category(manifest),
        "downloadUrl": zip_url,
    }

    for optional_key in ["homepage", "repository", "license", "minVcpVersion", *LIFECYCLE_STR_KEYS]:
        value = manifest.get(optional_key)
        if isinstance(value, str) and value.strip():
            entry[optional_key] = value.strip()
    for key in LIFECYCLE_BOOL_KEYS:
        if manifest.get(key) is True:
            entry[key] = True

    return entry


def package_single_plugin(plugin_dir: Path, repo: str, branch: str, root: Path, include_blocked: bool = False) -> Dict[str, Any]:
    manifest_path = plugin_dir / "plugin-manifest.json"
    blocked = False
    if not manifest_path.exists() and include_blocked and (plugin_dir / "plugin-manifest.json.block").exists():
        manifest_path, blocked = plugin_dir / "plugin-manifest.json.block", True
    if not manifest_path.exists():
        raise FileNotFoundError(f"Missing plugin-manifest.json in {plugin_dir}")

    manifest = read_json(manifest_path)
    if blocked:
        manifest = {**manifest, "disabledByDefault": True}
    raw_name = str(manifest.get("name") or "").strip()
    if not is_safe_plugin_name(raw_name):
        raise ValueError(f"Unsafe plugin name: {raw_name}")

    zip_path = build_plugin_zip(plugin_dir, raw_name)
    zip_url = to_raw_download_url(repo, branch, zip_path, root)
    entry = make_plugin_entry(manifest, raw_name, zip_url)
    updated = last_commit_time(root, plugin_dir)
    if updated:
        entry["updatedAt"] = updated
    return {
        "entry": entry,
        "zipPath": zip_path,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build VCP plugin store registry and zip packages.")
    parser.add_argument("--repo", default="lioensky/VCPDistributedServer", help="GitHub repo in owner/name format.")
    parser.add_argument("--branch", default="main", help="GitHub branch for raw download URLs.")
    parser.add_argument("--root", default="", help="Repository root. Defaults to script parent parent.")
    parser.add_argument("--plugin", default="", help="Package single plugin directory name.")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero if any plugin fails to package.")
    parser.add_argument("--verify", action="store_true", help="Only verify plugins.json download URLs point to existing files.")
    parser.add_argument("--include-blocked", action="store_true", help="Also list plugins whose manifest is *.block (marked disabledByDefault).")
    return parser.parse_args()


def verify_registry(root: Path, repo: str, branch: str) -> int:
    """plugins.json 里每条 downloadUrl 都必须指向本仓库里存在的文件（改名、漏提交 zip 都会在这里被拦下）。"""
    prefix = f"https://raw.githubusercontent.com/{repo}/{branch}/"
    data = read_json(root / "plugins.json")
    bad = []
    for p in data.get("plugins", []):
        url = str(p.get("downloadUrl") or "")
        if not url.startswith(prefix):
            bad.append(f"{p.get('name')}: downloadUrl 不在 {prefix} 下：{url}")
        elif not (root / url[len(prefix):]).is_file():
            bad.append(f"{p.get('name')}: 文件不存在：{url[len(prefix):]}")
    for b in bad:
        print(f"[BAD] {b}")
    print(f"Verified {len(data.get('plugins', []))} entries, {len(bad)} problem(s).")
    return 1 if bad else 0


def main() -> int:
    args = parse_args()
    root = Path(args.root).resolve() if args.root else repo_root_from_script()

    if args.verify:
        return verify_registry(root, args.repo, args.branch)

    if args.plugin:
        plugin_dir = root / "Plugin" / args.plugin
        if not plugin_dir.is_dir():
            print(f"Plugin directory not found: {plugin_dir}", file=sys.stderr)
            return 1
        res = package_single_plugin(plugin_dir, args.repo, args.branch, root)
        print(f"[OK] {args.plugin} packaged successfully.")
        print(f"Zip: {res['zipPath']}")
        print("Registry Entry:")
        print(json.dumps(res["entry"], ensure_ascii=False, indent=2))
        return 0

    plugin_root = root / "Plugin"
    if not plugin_root.is_dir():
        print(f"Plugin directory not found: {plugin_root}", file=sys.stderr)
        return 1

    entries: List[Dict[str, Any]] = []
    skipped: List[str] = []
    for pdir in sorted(plugin_root.iterdir(), key=lambda p: p.name.lower()):
        if not pdir.is_dir():
            continue
        mpath = pdir / "plugin-manifest.json"
        if not mpath.exists() and not (args.include_blocked and (pdir / "plugin-manifest.json.block").exists()):
            continue
        try:
            res = package_single_plugin(pdir, args.repo, args.branch, root, args.include_blocked)
            entries.append(res["entry"])
            print(f"[OK] {pdir.name} -> {res['zipPath'].relative_to(root).as_posix()}")
        except Exception as e:
            skipped.append(pdir.name)
            print(f"[SKIP] {pdir.name}: {e}")

    # 内容没变就沿用旧的 generatedAt：它表示“索引内容最后一次变化”，不是“脚本最后一次运行”
    generated_at = datetime.now(timezone.utc).isoformat()
    try:
        old = read_json(root / "plugins.json")
        if old.get("plugins") == entries and old.get("generatedAt"):
            generated_at = old["generatedAt"]
    except (OSError, ValueError):
        pass

    registry = {
        "schemaVersion": 1,
        "generatedAt": generated_at,
        "source": {
            "name": "VCP 官方插件商店",
            "repository": f"https://github.com/{args.repo}",
            "branch": args.branch,
        },
        "plugins": entries,
    }
    write_json(root / "plugins.json", registry)
    print(f"\nGenerated plugins.json with {len(entries)} plugin(s).")
    if skipped and args.strict:
        print(f"[STRICT] {len(skipped)} plugin(s) failed: {', '.join(skipped)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())