# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["browser-cookie3==0.20.1", "ccl_chromium_reader==0.3.19", "ccl_simplesnappy==0.4"]
# [tool.uv.sources]
# ccl_chromium_reader = { path = "vendor/ccl_chromium_reader" }
# ccl_simplesnappy = { path = "vendor/ccl_simplesnappy" }
# ///

import argparse
import json
import os
import plistlib
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

# 豆包工作的目录名和钥匙串名会随客户端版本变化。这里只识别本机已有的配置，
# 不复制目录，也不创建钥匙串项。豆包聊天（com.bot.pc.doubao）不能当成豆包工作。

SOURCE_RANK = {
    "running-user-data-dir": 0,
    "legacy": 1,
    "app-bundle": 2,
    "running-app": 2,
    "standard": 3,
}
SOURCE_LABEL = {
    "legacy": "既有 DoubaoWork 路径",
    "standard": "常见产品目录",
    "running-user-data-dir": "正在运行的豆包工作进程 --user-data-dir",
    "app-bundle": "已安装或已配置的豆包工作应用",
    "running-app": "正在运行的豆包工作应用",
}
PRODUCT_NAMES = ("DoubaoWork", "Doubao", "豆包工作", "Doubao Work", "com.work.pc.doubao")
WORK_NEEDLES = (b"doubaowork-chat", b"doubaowork://", b".doubaowork", b"__tea_cache_tokens_1044603", b"com.work.pc.doubao")
CHAT_NEEDLES = (b"doubao-chat", b"com.bot.pc.doubao")
SKIP_DIRS = {"cache", "code cache", "gpucache", "grshadercache", "shadercache", "crashpad", "blob_storage", "session storage"}
# macOS PATH_MAX is 1024. A process command line is not a path, and stat of a longer name raises ENAMETOOLONG.
MAX_PATH_BYTES = 1024
_SHELL_COMMAND = re.compile(r"^\s*(?:/\S*/)?(?:bash|sh|zsh|dash|fish|ksh)\b.*?(?:\s|^)-[^\s]*c(?:\s|$)", re.S)
_APP_IN_EXECUTABLE = re.compile(r"(/[^/\s]+(?:/[^/\s]+)*\.app)/")


class ProfileRejected(Exception):
    def __init__(self, reason, os_error=""):
        super().__init__(reason)
        self.reason = reason
        self.os_error = os_error or ""


class ChildOutputError(Exception):
    """Child stdout could not be read. The message is safe to store."""


def sanitize(text):
    text = str(text or "")
    text = re.sub(r"/bin/(?:bash|sh|zsh)\b[^\n]*", "/bin/bash …（命令行已省略）", text)
    text = re.sub(r"\bexport\s+[A-Za-z_][A-Za-z0-9_]*=\S+", "[redacted-env]", text)
    text = re.sub(r"\b(?:CLI_|CUA_)[A-Z0-9_]*=\S+", "[redacted-env]", text)
    text = re.sub(r"[A-Za-z0-9+/]{80,}={0,2}", "[redacted]", text)
    text = re.sub(r"(?i)(sessionid(?:_ss)?\"?\s*[:=]\s*\"?)[^\"'\s,}]+", r"\1[redacted]", text)
    text = re.sub(r"(?i)((?:encrypted_key|password|cookie)\"?\s*[:=]\s*\"?)[^\"'\s,}]+", r"\1[redacted]", text)
    text = "\n".join(line if len(line) <= 500 else line[:180] + "…（过长内容已省略）" for line in text.split("\n"))
    if len(text) > 2000:
        text = text[:2000] + "…（已截断）"
    return text


def path_too_long(value):
    try:
        return len(os.fsencode(str(value))) > MAX_PATH_BYTES
    except (UnicodeError, ValueError):
        return True


def bounded_path(value):
    """Accept a real filesystem path. Reject command lines, shell payloads, and overlong names."""
    if value is None:
        return None
    raw = str(value).strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "\"'":
        raw = raw[1:-1]
    if not raw or raw.startswith("-") or "\n" in raw or "\r" in raw or "\x00" in raw:
        return None
    if path_too_long(raw) or raw.startswith("/bin/bash") or raw.startswith("/bin/sh") or raw.startswith("/bin/zsh"):
        return None
    if " -c " in raw or " --noprofile" in raw:
        return None
    return Path(raw)


def is_shell_command(line):
    return bool(_SHELL_COMMAND.match(str(line or "")))


def executable_from_line(line):
    """First argv token only. The rest of a command line is not a path."""
    if is_shell_command(line):
        return ""
    stripped = str(line or "").strip()
    if not stripped:
        return ""
    if stripped[0] in "\"'":
        quote = stripped[0]
        end = stripped.find(quote, 1)
        return stripped[1:end] if end > 1 else ""
    return stripped.split(" ", 1)[0]


def is_file(path):
    if path_too_long(path):
        return False
    try:
        return Path(path).is_file()
    except OSError:
        return False


def short_os_error(exc, path):
    errno = getattr(exc, "errno", "")
    reason = getattr(exc, "strerror", None) or exc
    if errno in {36, 63, 206} or path_too_long(path):
        return f"{type(exc).__name__}: [Errno {errno}] {reason}（路径过长，已省略）"
    return f"{type(exc).__name__}: [Errno {errno}] {reason}: {path}"


def product_of(root):
    path = Path(root)
    if path.name.lower() == "user data":
        return path.parent.name
    return path.name


def add_root(found, root, source, platform):
    path = bounded_path(root)
    if path is None:
        return
    product = product_of(path)
    if not product or product in {".", "/", "\\"}:
        return
    if platform == "darwin":
        account, service = product, f"{product} Safe Storage"
    else:
        account, service = product, "DPAPI os_crypt.encrypted_key"
    rank = SOURCE_RANK[source]
    key = (str(path), account)
    current = found.get(key)
    if current and current["rank"] <= rank:
        return
    found[key] = {
        "root": path,
        "product": product,
        "account": account,
        "service": service,
        "source": source,
        "rank": rank,
    }


def is_work_process(line):
    if "DoubaoWork" in line or "豆包工作" in line or "com.work.pc.doubao" in line:
        return True
    return False


def user_data_dirs_from_line(line):
    # 只认独立的 --user-data-dir 参数。shell -c 脚本里的路径和 export 不是配置目录。
    # 无引号时读到下一个 --参数，这样 Application Support 里的空格还能保留。
    if is_shell_command(line):
        return []
    found = []
    for match in re.finditer(r"(?:^|\s)--user-data-dir(?:=|\s+)", str(line or "")):
        rest = line[match.end():]
        if rest.startswith('"') or rest.startswith("'"):
            quote = rest[0]
            end = rest.find(quote, 1)
            raw = rest[1:end] if end > 1 else ""
        else:
            nxt = re.search(r"\s--", rest)
            raw = (rest[:nxt.start()] if nxt else rest).strip()
        path = bounded_path(raw)
        if path is not None:
            found.append(path)
    return found


def mac_apps_from_line(line):
    exe = executable_from_line(line)
    match = _APP_IN_EXECUTABLE.search(exe + "/") if exe else None
    if not match:
        return []
    path = bounded_path(match.group(1))
    return [path] if path is not None else []


def windows_exes_from_line(line):
    if is_shell_command(line):
        return []
    exe = bounded_path(executable_from_line(line))
    if exe is not None and exe.name.lower() in {"doubaowork.exe", "doubao.exe"}:
        return [exe]
    return []


def is_work_app(app):
    app = bounded_path(app)
    if app is None:
        return False
    if app.suffix.lower() == ".exe" or app.name.lower().endswith(".exe"):
        return "doubaowork" in app.name.lower() or app.name.lower() == "doubao.exe"
    plist = app / "Contents" / "Info.plist"
    name = app.name
    if not is_file(plist):
        return "DoubaoWork" in name or "豆包工作" in name
    try:
        with plist.open("rb") as handle:
            info = plistlib.load(handle)
    except (OSError, plistlib.InvalidFileException, ValueError):
        return "DoubaoWork" in name or "豆包工作" in name
    ident = str(info.get("CFBundleIdentifier") or "")
    if ident == "com.bot.pc.doubao":
        return False
    if ident == "com.work.pc.doubao":
        return True
    return "DoubaoWork" in name or "豆包工作" in name


def data_dirs_from_mac_app(app, home):
    if not is_work_app(app):
        return []
    name = Path(app).stem
    plist = Path(app) / "Contents" / "Info.plist"
    if is_file(plist):
        try:
            with plist.open("rb") as handle:
                info = plistlib.load(handle)
            if info.get("CFBundleName"):
                name = str(info["CFBundleName"])
        except (OSError, plistlib.InvalidFileException, ValueError):
            pass
    base = Path(home) / "Library" / "Application Support" / name
    return [base, base / "User Data"]


def data_dirs_from_windows_exe(exe):
    dirs = []
    for parent in list(Path(exe).parents)[:6]:
        if parent.name.lower() in {"doubaowork", "doubao"} or parent.name == "豆包工作":
            dirs.append(parent / "User Data")
            dirs.append(parent)
    return dirs


def installed_mac_apps(home, application_dirs=None):
    folders = [Path(path) for path in application_dirs] if application_dirs is not None else [Path("/Applications"), Path(home) / "Applications"]
    found = []
    for folder in folders:
        if not folder.is_dir():
            continue
        for name in ("DoubaoWork.app", "豆包工作.app", "Doubao.app"):
            app = folder / name
            if app.is_dir():
                found.append(app)
    return found


# Windows PowerShell writes the console code page (CP936/GBK on zh-CN). The app sets
# PYTHONUTF8=1, and CPython 3.12 on Windows decodes text-mode pipes in a reader thread.
# A byte such as 0xCD then raises UnicodeDecodeError inside that thread, communicate()
# stores stdout as None, and splitlines becomes AttributeError. Read bytes instead.
_WINDOWS_PROCESS_COMMAND = (
    "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {} ; "
    "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"
)
_COMMAND_ECHO = re.compile(r"(?i)(?:\[Console\]::OutputEncoding|UTF8Encoding|\s-Command\b|/bin/ps\b)")


def child_output_encodings(platform=None):
    platform = sys.platform if platform is None else platform
    encodings = ["utf-8-sig", "utf-8"]
    if platform == "win32":
        # mbcs is the Windows ANSI code page and ignores PYTHONUTF8. gbk/cp936 cover
        # the zh-CN console when this process is not running on Windows (tests).
        encodings.extend(["mbcs", "gbk", "cp936"])
    return encodings


def decode_child_output(data, encodings=None):
    """Return text, or None when there is no stdout buffer. Never raises UnicodeDecodeError."""
    if data is None:
        return None
    if isinstance(data, str):
        return data
    if isinstance(data, bytearray):
        data = bytes(data)
    if not isinstance(data, bytes):
        return None
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            return data.decode("utf-16")
        except UnicodeDecodeError:
            pass
    for encoding in encodings or child_output_encodings():
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", errors="replace")


def _child_stderr_note(stderr, encodings):
    text = decode_child_output(stderr, encodings)
    if not text:
        return ""
    kept = []
    for line in sanitize(text).splitlines():
        stripped = line.strip()
        if not stripped or _COMMAND_ECHO.search(stripped):
            continue
        kept.append(stripped)
    return " ".join(kept)[:300]


def child_output_error(stdout, stderr=None, returncode=0, label="子进程", platform=None):
    """Useful, secret-free error for missing output. Empty string when stdout has text."""
    encodings = child_output_encodings(platform)
    text = decode_child_output(stdout, encodings)
    if stdout is None or text is None:
        reason = f"{label}失败：没有标准输出（子进程输出解码失败或未产生输出）"
    elif not str(text).strip():
        reason = f"{label}失败：没有输出"
    else:
        return ""
    notes = []
    if isinstance(returncode, int) and returncode != 0:
        notes.append(f"退出码 {returncode}")
    note = _child_stderr_note(stderr, encodings)
    if note:
        notes.append(note)
    if notes:
        reason += "（" + "；".join(notes) + "）"
    return reason


def child_output_lines(stdout, stderr=None, returncode=0, label="子进程", platform=None):
    error = child_output_error(stdout, stderr, returncode, label, platform)
    if error:
        raise ChildOutputError(error)
    text = decode_child_output(stdout, child_output_encodings(platform))
    if not isinstance(text, str):
        raise ChildOutputError(f"{label}失败：没有标准输出（子进程输出解码失败或未产生输出）")
    return text.splitlines()


def is_windows_login_permission_error(exc):
    return type(exc).__name__ == "RequiresAdminError" or "requires admin" in str(exc or "").lower()


def cookie_read_failure_reason(exc):
    if is_windows_login_permission_error(exc):
        return (
            "Windows 登录验证受阻：读取豆包工作登录凭据时，系统返回了管理员权限错误。"
            "请退出豆园和豆包工作，再用同一个 Windows 账户正常打开两个应用，"
            "确认豆包工作已登录后点击豆园的「开启并验证」。"
            "若仍失败，请导出最新错误日志联系支持。"
        )
    return "无法读取豆包工作登录，请确认在当前系统用户中登录；受系统绑定保护的凭据不会绕过读取。"


def login_failure_text(exc):
    if isinstance(exc, ChildOutputError):
        return sanitize(f"豆包工作登录验证失败：{exc}\n")
    return sanitize(f"豆包工作登录验证失败：{type(exc).__name__}: {exc}\n")


def default_process_lines(platform, runner=None):
    run = runner or subprocess.run
    try:
        if platform == "darwin":
            result = run(["/bin/ps", "-ax", "-ww", "-o", "command="], capture_output=True, timeout=5)
        elif platform == "win32":
            result = run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", _WINDOWS_PROCESS_COMMAND],
                capture_output=True, timeout=8,
            )
        else:
            return []
    except (OSError, subprocess.TimeoutExpired):
        return []
    if result is None:
        raise ChildOutputError("读取进程列表失败：没有标准输出（子进程输出解码失败或未产生输出）")
    return child_output_lines(
        getattr(result, "stdout", None),
        getattr(result, "stderr", None),
        getattr(result, "returncode", None),
        "读取进程列表",
        platform,
    )


def standard_roots(platform, home, environ):
    home = Path(home)
    pairs = []
    if platform == "darwin":
        support = home / "Library" / "Application Support"
        for name in PRODUCT_NAMES:
            legacy = name == "DoubaoWork"
            pairs.append((support / name, "legacy" if legacy else "standard"))
            pairs.append((support / name / "User Data", "legacy" if legacy else "standard"))
        return pairs
    if platform != "win32":
        raise RuntimeError("当前支持 macOS 和 Windows。")
    local = Path(environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
    roaming = Path(environ.get("APPDATA") or (home / "AppData" / "Roaming"))
    for base, legacy_base in ((local, True), (roaming, False)):
        for name in ("DoubaoWork", "Doubao", "豆包工作"):
            legacy = legacy_base and name == "DoubaoWork"
            source = "legacy" if legacy else "standard"
            pairs.append((base / name / "User Data", source))
            pairs.append((base / name, source))
    return pairs


def collect_candidates(platform, home, environ, process_lines, scan_apps, application_dirs=None):
    found = {}
    for root, source in standard_roots(platform, home, environ):
        add_root(found, root, source, platform)
    binary = environ.get("DOUBAO_WORK_DESKTOP_BINARY")
    if binary:
        exe = Path(binary)
        if platform == "win32":
            for root in data_dirs_from_windows_exe(exe):
                add_root(found, root, "app-bundle", platform)
        elif platform == "darwin":
            match = _APP_IN_EXECUTABLE.search(str(exe).replace("\\", "/") + "/")
            if match:
                for root in data_dirs_from_mac_app(Path(match.group(1)), home):
                    add_root(found, root, "app-bundle", platform)
    if scan_apps and platform == "darwin":
        for app in installed_mac_apps(home, application_dirs):
            for root in data_dirs_from_mac_app(app, home):
                add_root(found, root, "app-bundle", platform)
    for line in process_lines or []:
        try:
            if not is_work_process(line) or is_shell_command(line):
                continue
            for root in user_data_dirs_from_line(line):
                add_root(found, root, "running-user-data-dir", platform)
            if platform == "darwin":
                for app in mac_apps_from_line(line):
                    for root in data_dirs_from_mac_app(app, home):
                        add_root(found, root, "running-app", platform)
            else:
                for exe in windows_exes_from_line(line):
                    for root in data_dirs_from_windows_exe(exe):
                        add_root(found, root, "running-app", platform)
        except OSError:
            continue
    return list(found.values())


def resolve_profile_name(local_state, profile_arg):
    if profile_arg != "auto":
        if not re.fullmatch(r"Default|Profile \d+", profile_arg or ""):
            return "", "配置名称必须为 auto、Default 或 Profile 加数字。"
        return profile_arg, ""
    info = local_state.get("profile") if isinstance(local_state, dict) else None
    name = info.get("last_used") if isinstance(info, dict) else None
    if not isinstance(name, str) or not re.fullmatch(r"Default|Profile \d+", name):
        return "", "Local State 没有可用的 profile.last_used"
    return name, ""


def find_cookie_file(root, profile):
    for rel in (Path(profile) / "Cookies", Path(profile) / "Network" / "Cookies"):
        path = Path(root) / rel
        if is_file(path):
            return path
    return None


def classify_profile(root):
    work = False
    chat = False
    read_budget = 2 * 1024 * 1024
    root = Path(root)
    if path_too_long(root):
        return "unknown"
    try:
        walker = os.walk(root)
    except OSError:
        return "unknown"
    for dirpath, dirnames, filenames in walker:
        rel_parts = Path(dirpath).relative_to(root).parts
        if len(rel_parts) > 6:
            dirnames[:] = []
            continue
        kept = []
        for name in dirnames:
            low = name.lower()
            if low in SKIP_DIRS or "cache" in low:
                continue
            if low == ".doubaowork" or "doubaowork" in low:
                work = True
            kept.append(name)
        dirnames[:] = kept
        for name in filenames:
            path = Path(dirpath) / name
            parent = path.parent.name.lower()
            interesting = name in {"Preferences", "Secure Preferences", "Local State"} or (
                name.endswith((".ldb", ".log")) and parent == "leveldb" and "local storage" in str(path.parent).lower()
            )
            if not interesting or read_budget <= 0:
                continue
            try:
                with path.open("rb") as handle:
                    blob = handle.read(min(256 * 1024, read_budget))
            except OSError:
                continue
            read_budget -= len(blob)
            if any(needle in blob for needle in WORK_NEEDLES) or b"doubaowork" in blob:
                work = True
            elif any(needle in blob for needle in CHAT_NEEDLES):
                chat = True
    if work:
        return "work"
    if chat:
        return "chat"
    return "unknown"


def keychain_identities(product, platform):
    """Names to look up. DoubaoWork Browser is the Safe Storage name used by current 豆包工作.
    Windows keeps the DPAPI key in Local State; there is no second secret name to guess.
    Doubao chat is not given the work-browser alias.
    """
    if platform != "darwin":
        return [(product, "DPAPI os_crypt.encrypted_key")]
    names = [product]
    if product == "DoubaoWork":
        names.append("DoubaoWork Browser")
    found = []
    for name in names:
        pair = (name, f"{name} Safe Storage")
        if pair not in found:
            found.append(pair)
    return found


def keychain_os_error(code):
    known = {
        44: "security 退出码 44（errSecItemNotFound）：钥匙串项不存在",
        128: "security 退出码 128：用户取消了钥匙串授权",
        36: "security 退出码 36：钥匙串交互不被允许",
        51: "security 退出码 51：当前进程不允许读取钥匙串",
    }
    return known.get(code, f"security 退出码 {code}：未能读取钥匙串项")


def default_keychain_probe(account, service):
    # 不用 -w，避免把钥匙串密码带进进程输出。
    try:
        result = subprocess.run(
            ["/usr/bin/security", "find-generic-password", "-a", account, "-s", service],
            capture_output=True, timeout=20,
        )
    except FileNotFoundError:
        return {"ok": False, "code": None, "os_error": "FileNotFoundError: 未找到 /usr/bin/security"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": None, "os_error": "TimeoutExpired: 检查钥匙串超时"}
    if result.returncode == 0:
        return {"ok": True, "code": 0, "os_error": ""}
    return {"ok": False, "code": result.returncode, "os_error": keychain_os_error(result.returncode)}


def check_secret(platform, cand, local_state, keychain_probe):
    account, service = cand["account"], cand["service"]
    if platform == "win32":
        osc = local_state.get("os_crypt") if isinstance(local_state, dict) else None
        if not isinstance(osc, dict):
            return _secret_result(False, account, service, "Local State 没有 os_crypt。在 Windows 上这相当于缺少 Safe Storage 密钥，不完整或复制的配置不能使用。", "缺少 os_crypt", [])
        key = osc.get("encrypted_key")
        if isinstance(key, str) and key.strip():
            return _secret_result(True, account, service, "", "", [{"account": account, "service": service, "ok": True, "code": 0, "os_error": ""}])
        bound = osc.get("app_bound_encrypted_key")
        if isinstance(bound, str) and bound.strip():
            return _secret_result(False, account, service, "只有 app_bound_encrypted_key，没有 encrypted_key。不会绕过应用绑定加密。", "缺少 os_crypt.encrypted_key", [])
        return _secret_result(False, account, service, "os_crypt.encrypted_key 为空。在 Windows 上这相当于 Safe Storage 密钥缺失，不完整或复制的配置不能使用。", "缺少 os_crypt.encrypted_key", [])
    probe = keychain_probe or default_keychain_probe
    attempts = []
    for ident_account, ident_service in keychain_identities(cand["product"], platform):
        result = probe(ident_account, ident_service) or {}
        attempt = {
            "account": ident_account,
            "service": ident_service,
            "ok": bool(result.get("ok")),
            "code": result.get("code"),
            "os_error": result.get("os_error") or "",
        }
        attempts.append(attempt)
        if attempt["ok"]:
            return _secret_result(True, ident_account, ident_service, "", "", attempts)
        if attempt["code"] is None and "未找到 /usr/bin/security" in attempt["os_error"]:
            break
    detail = "；".join(
        f"account={item['account']} service={item['service']}：{item['os_error'] or '钥匙串项不可用'}"
        for item in attempts
    )
    names = "、".join(item["account"] for item in attempts) or cand["product"]
    reason = f"没有匹配的 Safe Storage 钥匙串项（已检查 {names}）。复制或不完整的目录不能当作豆包工作配置，也不会创建钥匙串项。"
    return _secret_result(False, account, service, reason, detail, attempts)


def _secret_result(ok, account, service, reason, os_error, attempts):
    return {
        "ok": ok,
        "account": account,
        "service": service,
        "reason": reason,
        "os_error": os_error,
        "queried": True,
        "attempts": attempts,
    }


def evaluate_candidate(cand, *, platform, profile_arg, keychain_probe):
    root = Path(cand["root"])
    check = {
        "root": str(root),
        "product": cand["product"],
        "account": cand["account"],
        "service": cand["service"],
        "source": cand["source"],
        "rank": cand["rank"],
        "status": "拒绝",
        "reason": "",
        "os_error": "",
        "queried": False,
        "profile": "",
    }
    local_state_path = root / "Local State"
    try:
        exists = is_file(local_state_path)
    except OSError as exc:
        check["reason"] = "Local State 无法读取"
        check["os_error"] = short_os_error(exc, local_state_path)
        return check
    if not exists:
        check["reason"] = "Local State 不存在"
        check["os_error"] = f"FileNotFoundError: [Errno 2] No such file or directory: {local_state_path}"
        return check
    try:
        raw = local_state_path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError) as exc:
        check["reason"] = "Local State 无法读取"
        check["os_error"] = short_os_error(exc, local_state_path) if isinstance(exc, OSError) else sanitize(f"{type(exc).__name__}: {exc}")
        return check
    try:
        local_state = json.loads(raw)
    except json.JSONDecodeError as exc:
        check["reason"] = "Local State 不是有效 JSON"
        check["os_error"] = f"JSONDecodeError: {exc.msg} (line {exc.lineno})"
        return check
    if not isinstance(local_state, dict):
        check["reason"] = "Local State 格式无效"
        return check
    profile_name, profile_error = resolve_profile_name(local_state, profile_arg)
    if profile_error:
        check["reason"] = profile_error
        return check
    if find_cookie_file(root, profile_name) is None:
        check["reason"] = f"配置 {profile_name} 没有 Cookies 文件，登录数据不完整"
        check["os_error"] = f"FileNotFoundError: [Errno 2] No such file or directory: {root / profile_name / 'Cookies'}"
        return check
    kind = classify_profile(root)
    if kind == "chat":
        check["reason"] = "这是豆包聊天配置（发现 doubao-chat 或 com.bot.pc.doubao），没有豆包工作标识。不会把豆包聊天当成豆包工作。"
        return check
    if kind == "unknown" and cand["product"] != "DoubaoWork":
        check["reason"] = "无法确认这是豆包工作（没有 doubaowork 标识）。为避免误用豆包聊天配置，已拒绝。"
        return check
    secret = check_secret(platform, cand, local_state, keychain_probe)
    check["queried"] = secret["queried"]
    check["keychain_attempts"] = secret["attempts"]
    if not secret["ok"]:
        check["reason"] = secret["reason"]
        check["os_error"] = secret["os_error"]
        return check
    check["account"] = secret["account"]
    check["service"] = secret["service"]
    check["status"] = "可用"
    check["profile"] = profile_name
    if kind == "work":
        check["reason"] = "发现豆包工作标识，配置文件完整，且匹配的密钥存在。"
    else:
        check["reason"] = "产品目录是 DoubaoWork，配置文件完整，匹配的密钥存在，且没有豆包聊天标识。"
    return check


def layout_rank(root, platform):
    is_user_data = Path(root).name.lower() == "user data"
    if platform == "win32":
        return 0 if is_user_data else 1
    return 1 if is_user_data else 0


def discover_profile(platform, home, environ=None, profile="auto", keychain_probe=None, process_lines=None, scan_apps=True, application_dirs=None):
    if platform not in {"darwin", "win32"}:
        raise RuntimeError("当前支持 macOS 和 Windows。")
    environ = os.environ if environ is None else environ
    if process_lines is None:
        process_lines = default_process_lines(platform)
    candidates = collect_candidates(platform, home, environ, process_lines, scan_apps, application_dirs)
    checks = []
    for cand in candidates:
        try:
            checks.append(evaluate_candidate(cand, platform=platform, profile_arg=profile, keychain_probe=keychain_probe))
        except OSError as exc:
            checks.append({
                "root": "（路径无效或过长，已省略）" if path_too_long(cand["root"]) else str(cand["root"]),
                "product": cand["product"],
                "account": cand["account"],
                "service": cand["service"],
                "source": cand["source"],
                "rank": cand["rank"],
                "status": "拒绝",
                "reason": "检查该路径时被系统拒绝",
                "os_error": short_os_error(exc, cand["root"]),
                "queried": False,
                "profile": "",
            })
    eligible = [dict(item) for item in checks if item["status"] == "可用"]
    eligible.sort(key=lambda item: (item["rank"], 0 if item["product"] == "DoubaoWork" else 1, layout_rank(item["root"], platform), item["root"]))
    return {"checks": checks, "eligible": eligible, "report": format_report(checks, eligible[0] if eligible else None)}


def keychain_line(check):
    attempts = check.get("keychain_attempts") or []
    if not attempts:
        return f"account={check.get('account', '')} service={check.get('service', '')}"
    parts = []
    for item in attempts:
        if item.get("ok"):
            state = "已找到密钥字段" if item["service"].startswith("DPAPI") else "退出码 0，匹配"
        elif item.get("code") is None:
            state = item.get("os_error") or "未完成"
        else:
            state = f"退出码 {item['code']}"
        parts.append(f"account={item['account']} service={item['service']}（{state}）")
    return "已检查 " + "；".join(parts)


def shown_path(value):
    text = str(value)
    if path_too_long(text) or "/bin/bash" in text or "/bin/sh" in text or "/bin/zsh" in text:
        return "（路径无效或过长，已省略）"
    return text


def format_report(checks, chosen=None):
    lines = ["豆包工作配置发现："]
    if chosen is None:
        permission_issue = next(
            (check["reason"] for check in checks if check["reason"].startswith("Windows 登录验证受阻：")),
            None,
        )
        if permission_issue:
            lines.insert(0, permission_issue)
    if not checks:
        lines.append("没有候选路径。")
    chosen_root = str(chosen["root"]) if chosen else ""
    chosen_account = chosen["account"] if chosen else ""
    for index, check in enumerate(checks, 1):
        status = check["status"]
        if chosen and check["root"] == chosen_root and check["account"] == chosen_account and status != "拒绝":
            status = "选用"
        lines.append(f"候选 {index}: {shown_path(check['root'])}")
        lines.append(f"  来源: {SOURCE_LABEL.get(check['source'], check['source'])}")
        lines.append(f"  钥匙串/密钥: {keychain_line(check)}")
        lines.append(f"  密钥检查: {'已执行' if check.get('queried') else '未执行'}")
        lines.append(f"  结果: {status}")
        lines.append(f"  原因: {sanitize(check['reason'])}")
        if check.get("os_error"):
            lines.append(f"  系统错误: {sanitize(check['os_error'])}")
    if chosen:
        profile = chosen.get("profile") or ""
        root = shown_path(chosen["root"])
        lines.append(f"选用配置: {root}（account={chosen['account']} service={chosen['service']}）")
        lines.append(f"BEAN_PROFILE_CHOSEN root={root} profile={profile} account={chosen['account']} service={chosen['service']}")
    else:
        lines.append("没有可用的豆包工作配置。不完整或从其他目录复制的配置已拒绝。不会复制目录，也不会创建钥匙串项。")
    return "\n".join(lines) + "\n"


def mark_rejected(checks, cand, exc):
    for check in checks:
        if check["root"] == str(cand["root"]) and check["account"] == cand["account"] and check["status"] != "拒绝":
            check["status"] = "拒绝"
            check["reason"] = exc.reason
            check["os_error"] = exc.os_error
            return
    checks.append({
        "root": str(cand["root"]),
        "product": cand["product"],
        "account": cand["account"],
        "service": cand["service"],
        "source": cand["source"],
        "status": "拒绝",
        "reason": exc.reason,
        "os_error": exc.os_error,
        "queried": True,
        "profile": cand.get("profile") or "",
    })


def chromium_from_profile(root):
    for name in ("RunningChromeVersion", "Last Version"):
        path = Path(root) / name
        if not is_file(path):
            continue
        try:
            text = path.read_text(encoding="utf-8-sig")
        except (OSError, UnicodeError):
            continue
        text = text.strip().split(":", 1)[0].strip()
        if re.fullmatch(r"[1-9][0-9]{2,}(?:\.[0-9]+)+", text):
            return text
    return ""


def chromium_from_app(app):
    app = Path(app)
    exact = app / "Contents/Helpers/DoubaoWork Browser.app/Contents/Frameworks/DoubaoWork Browser Framework.framework/Resources/Info.plist"
    candidates = [exact]
    helpers = app / "Contents" / "Helpers"
    if helpers.is_dir():
        candidates.extend(helpers.glob("**/*Framework*/Resources/Info.plist"))
    seen = set()
    for plist in candidates:
        key = str(plist)
        if key in seen or not is_file(plist):
            continue
        seen.add(key)
        try:
            with plist.open("rb") as handle:
                version = plistlib.load(handle).get("CFBundleShortVersionString")
        except (OSError, plistlib.InvalidFileException, ValueError):
            continue
        if isinstance(version, str) and re.fullmatch(r"\d+(?:\.\d+)+", version) and int(version.split(".")[0]) >= 100:
            return version
    return ""


def mac_client_versions(root, home, environ):
    apps = []
    binary = environ.get("DOUBAO_WORK_DESKTOP_BINARY") or ""
    match = re.search(r"(/.*?\.app)/", str(binary) + "/")
    if match:
        apps.append(Path(match.group(1)))
    apps.extend(installed_mac_apps(home))
    client = None
    chromium = chromium_from_profile(root)
    seen = set()
    for app in apps:
        if str(app) in seen or not is_work_app(app):
            continue
        seen.add(str(app))
        plist = Path(app) / "Contents" / "Info.plist"
        if client is None and is_file(plist):
            try:
                with plist.open("rb") as handle:
                    client = plistlib.load(handle).get("CFBundleShortVersionString")
            except (OSError, plistlib.InvalidFileException, ValueError):
                pass
        if not chromium:
            chromium = chromium_from_app(app)
    if not chromium:
        tried = "、".join(str(app) for app in apps) or "未找到豆包工作应用"
        raise ProfileRejected("无法确认豆包工作浏览器版本", f"已检查配置目录 RunningChromeVersion 和应用 Info.plist（{tried}）")
    return client, chromium


def win_client_versions(root, environ):
    import ctypes

    def file_version(file):
        api = ctypes.windll.version
        api.GetFileVersionInfoSizeW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
        api.GetFileVersionInfoW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
        api.VerQueryValueW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32)]
        size = api.GetFileVersionInfoSizeW(str(file), None)
        if not size:
            return None
        data = ctypes.create_string_buffer(size)
        if not api.GetFileVersionInfoW(str(file), 0, size, data):
            return None
        ptr, length = ctypes.c_void_p(), ctypes.c_uint32()
        if not api.VerQueryValueW(data, "\\", ctypes.byref(ptr), ctypes.byref(length)):
            return None
        values = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_uint32))
        return f"{values[2] >> 16}.{values[2] & 65535}.{values[3] >> 16}.{values[3] & 65535}"

    local = Path(environ.get("LOCALAPPDATA", str(Path.home() / "AppData/Local")))
    program = Path(environ.get("PROGRAMFILES", "C:/Program Files"))
    program86 = Path(environ.get("PROGRAMFILES(X86)", "C:/Program Files (x86)"))
    appdirs = [base / name for base in (local, program, program86) for name in ("DoubaoWork", "Doubao")]
    configured = Path(environ["DOUBAO_WORK_DESKTOP_BINARY"]) if environ.get("DOUBAO_WORK_DESKTOP_BINARY") else None
    if configured and is_file(configured):
        appdirs.insert(0, configured.parent)
    if Path(root).name.lower() == "user data":
        appdirs.insert(0, Path(root).parent)
    patterns = ["app/DoubaoWork.exe", "Application/app/DoubaoWork.exe", "DoubaoWork.exe", "app/Doubao.exe", "Application/app/Doubao.exe", "Doubao.exe"]
    binaries = ([configured] if configured and is_file(configured) else []) + [item for appdir in appdirs for pattern in patterns for item in appdir.glob(pattern)]
    client_version = next((version for path in binaries if (version := file_version(path))), None)
    chromium = chromium_from_profile(root)
    if not chromium:
        corefiles = [item for appdir in appdirs if appdir.is_dir() for pattern in ("chrome.dll", "*Browser.exe") for item in appdir.rglob(pattern)]
        chromium = next((version for path in corefiles if (version := file_version(path)) and int(version.split(".")[0]) >= 100), "")
    if not chromium:
        raise ProfileRejected("无法确认 Windows 豆包工作浏览器版本，请保留安装目录并联系支持。", "没有 RunningChromeVersion、Last Version 或可执行文件版本")
    return client_version, chromium


def ensure_keychain_password(account, service):
    try:
        result = subprocess.run(
            ["/usr/bin/security", "-q", "find-generic-password", "-w", "-a", account, "-s", service],
            capture_output=True, timeout=20,
        )
    except FileNotFoundError as exc:
        raise ProfileRejected("无法检查钥匙串", "FileNotFoundError: 未找到 /usr/bin/security") from exc
    except subprocess.TimeoutExpired as exc:
        raise ProfileRejected("检查钥匙串超时", "TimeoutExpired: security find-generic-password") from exc
    present = bool(result.stdout.strip())
    code = result.returncode
    result.stdout = b""
    if code != 0:
        raise ProfileRejected("钥匙串项不可用", keychain_os_error(code))
    if not present:
        raise ProfileRejected(f"{service} 没有可用密码。", "security 返回空密码")


def load_candidate(cand, *, profile_arg, temp_dir, platform, home, environ):
    import browser_cookie3
    from ccl_chromium_reader.ccl_chromium_localstorage import LocalStoreDb

    root = Path(cand["root"])
    try:
        local_state = json.loads((root / "Local State").read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ProfileRejected("读取 Local State 失败", sanitize(f"{type(exc).__name__}: {exc}")) from None
    profile_name, profile_error = resolve_profile_name(local_state, profile_arg)
    if profile_error:
        raise ProfileRejected(profile_error)
    cookie_file = find_cookie_file(root, profile_name)
    if cookie_file is None:
        raise ProfileRejected(f"豆包工作配置 {profile_name} 中没有 Cookies 文件。", f"FileNotFoundError: {root / profile_name / 'Cookies'}")
    temp_root = Path(temp_dir)
    temp_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(temp_root, 0o700)
    tempfile.tempdir = str(temp_root)
    leveldb = root / profile_name / "Local Storage" / "leveldb"
    if not leveldb.is_dir():
        raise ProfileRejected("当前配置没有豆包工作客户端标识，请打开客户端对话页面后重新导入。", f"FileNotFoundError: {leveldb}")
    with tempfile.TemporaryDirectory(prefix="client-identity-", dir=temp_root) as temporary:
        snapshot = Path(temporary) / "leveldb"
        try:
            shutil.copytree(leveldb, snapshot, ignore=shutil.ignore_patterns("LOCK"))
        except OSError as exc:
            raise ProfileRejected("无法复制豆包工作客户端标识", sanitize(f"{type(exc).__name__}: [Errno {getattr(exc, 'errno', '')}] {getattr(exc, 'strerror', exc)}: {leveldb}")) from None
        try:
            with LocalStoreDb(snapshot) as db:
                records = [record for record in db.iter_all_records(include_deletions=True)
                           if record.storage_key == "chrome://doubaowork-chat" and record.script_key == "__tea_cache_tokens_1044603"]
        except Exception as exc:
            raise ProfileRejected("无法读取豆包工作客户端标识", sanitize(f"{type(exc).__name__}: {exc}")) from None
        if not records:
            raise ProfileRejected("当前配置没有豆包工作客户端标识，请打开客户端对话页面后重新导入。")
        latest = max(records, key=lambda record: record.leveldb_seq_number)
        if not latest.is_live:
            raise ProfileRejected("豆包工作客户端标识已清除，请打开客户端对话页面后重新导入。")
        try:
            client_tokens = json.loads(latest.value)
        except (TypeError, json.JSONDecodeError) as exc:
            raise ProfileRejected("豆包工作客户端标识格式无效，请重新打开客户端并确认登录状态。", sanitize(f"{type(exc).__name__}: {exc}")) from None
    try:
        device_id = str(local_state["aha"]["device"]["device_id"])
    except (KeyError, TypeError) as exc:
        raise ProfileRejected("Local State 缺少设备标识 aha.device.device_id", sanitize(f"{type(exc).__name__}: {exc}")) from None
    client_info = {
        "deviceId": device_id,
        "webId": str(client_tokens.get("web_id", "")),
        "teaUuid": str(client_tokens.get("user_unique_id", "")),
    }
    if not all(re.fullmatch(r"[0-9]+", value) and value != "0" for value in client_info.values()):
        raise ProfileRejected("豆包工作客户端标识格式无效，请重新打开客户端并确认登录状态。")
    if platform == "darwin":
        ensure_keychain_password(cand["account"], cand["service"])
        cookie_options = {"osx_key_service": cand["service"], "osx_key_user": cand["account"]}
    else:
        cookie_options = {"key_file": str(root / "Local State")}
    try:
        jar = browser_cookie3.ChromiumBased(browser=cand["product"], cookie_file=str(cookie_file), domain_name="doubao.com", **cookie_options).load()
    except Exception as exc:
        raise ProfileRejected(cookie_read_failure_reason(exc), sanitize(f"{type(exc).__name__}: {exc}")) from None
    cookies = [
        {"key": cookie.name, "value": cookie.value, "domain": cookie.domain.lstrip("."), "path": cookie.path,
         "secure": cookie.secure, "expires": cookie.expires, "hostOnly": not cookie.domain_initial_dot}
        for cookie in jar if cookie.domain.lstrip(".") == "doubao.com" or cookie.domain.endswith(".doubao.com")
    ]
    if not any(cookie["key"] in ("sessionid", "sessionid_ss") and cookie["value"] for cookie in cookies):
        raise ProfileRejected("该豆包工作配置没有登录会话，请在客户端登录后重新导入。")
    if platform == "darwin":
        client_version, chromium = mac_client_versions(root, home, environ)
    else:
        client_version, chromium = win_client_versions(root, environ)
    client_info["chromiumVersion"] = chromium
    return {
        "profile": profile_name,
        "profileRoot": str(root),
        "safeStorage": {"account": cand["account"], "service": cand["service"]},
        "cookies": cookies,
        "clientVersion": client_version,
        "clientInfo": client_info,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", default="auto")
    parser.add_argument("--temp-dir", required=True)
    args = parser.parse_args()
    if sys.platform not in {"darwin", "win32"}:
        sys.stderr.write("当前支持 macOS 和 Windows。\n")
        raise SystemExit(1)
    home = Path.home()
    found = discover_profile(sys.platform, home, os.environ, profile=args.profile)
    checks = found["checks"]
    chosen = None
    payload = None
    for cand in found["eligible"]:
        try:
            payload = load_candidate(cand, profile_arg=args.profile, temp_dir=args.temp_dir, platform=sys.platform, home=home, environ=os.environ)
            chosen = cand
            break
        except ProfileRejected as exc:
            mark_rejected(checks, cand, exc)
        except Exception as exc:
            mark_rejected(checks, cand, ProfileRejected("读取该配置时出现未预期错误", sanitize(f"{type(exc).__name__}: {exc}")))
    sys.stderr.write(format_report(checks, chosen))
    if payload is None:
        raise SystemExit(1)
    print(json.dumps(payload))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        sys.stderr.write(login_failure_text(exc))
        raise SystemExit(1)
