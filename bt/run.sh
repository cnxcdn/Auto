#!/bin/sh
# 宝塔计划任务 → Shell 脚本：将本文件全文粘贴到内容框。
# check = 本地预检（不联网）；stats = 文章统计汇总。
PANEL_TASK=check
PANEL_CONFIG=/etc/auto-bt/cron.conf

set +x
if [ -x /www/server/panel/pyenv/bin/python3 ]; then
  auto_bt_python=/www/server/panel/pyenv/bin/python3
elif command -v python3 >/dev/null 2>&1; then
  auto_bt_python=python3
elif [ -x /www/server/panel/pyenv/bin/python ]; then
  auto_bt_python=/www/server/panel/pyenv/bin/python
else
  printf '%s\n' '错误：未找到宝塔或系统的 Python 3；未调用生产接口。' >&2
  exit 1
fi

# A pasted task runs inside the panel's generated script. Its positional arguments
# belong to the panel (including its footer), not to this task. Leave them intact.
# Only an explicit invocation of the standalone run.sh keeps the legacy CLI.
if [ "${0##*/}" = run.sh ] && [ -f "$0" ] && [ "$#" -gt 0 ]; then
  case "$1" in
    check|stats)
      [ "$#" -le 2 ] || { printf '%s\n' '错误：独立脚本只接受任务名和可选的配置文件绝对路径。' >&2; exit 2; }
      PANEL_TASK=$1
      if [ "$#" -eq 2 ]; then PANEL_CONFIG=$2; fi
      ;;
    -h|--help) printf '%s\n' '独立脚本用法：run.sh {check|stats} [配置文件绝对路径]'; exit 0 ;;
    *) printf '%s\n' '错误：独立脚本任务名只能是 check 或 stats。' >&2; exit 2 ;;
  esac
fi
case "$PANEL_TASK" in
  check|stats) ;;
  *) printf '%s\n' '错误：请将脚本顶部的 PANEL_TASK 设为 check 或 stats；未调用生产接口。' >&2; exit 2 ;;
esac

# Keep the panel footer in the shell: pass the Python source as a single literal
# argument, never as a stream terminated by a marker. Use double quotes inside.
"$auto_bt_python" -I -u -c '
import fcntl
import http.client
import json
import os
import re
import signal
import ssl
import stat
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


class TaskError(Exception):
    pass


def emit(text, stream=sys.stdout):
    # The cron locale may not declare UTF-8 even when the panel expects UTF-8 logs.
    stream.buffer.write((text + "\n").encode("utf-8"))


def log(task, text, stream=sys.stdout):
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    emit("[{}] [{}] {}".format(stamp, task, text), stream)


def require_private(path, kind, modes, label):
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise TaskError("{}不存在，请在宝塔「文件」核对 PANEL_CONFIG 的文件和上级目录。".format(label)) from None
    except (PermissionError, NotADirectoryError):
        raise TaskError("无法访问{}，请检查上级路径是否为目录并允许任务用户进入。".format(label)) from None
    if stat.S_ISLNK(info.st_mode):
        raise TaskError("{}是符号链接，请使用实际的文件或目录。".format(label))
    if not kind(info.st_mode):
        raise TaskError("{}类型不正确，PANEL_CONFIG 必须指向普通配置文件，不是目录。".format(label))
    if info.st_uid != os.geteuid():
        raise TaskError("{}属主 UID 为 {}，任务执行用户 UID 为 {}；请在宝塔「文件 → 权限」核对所有者。".format(
            label, info.st_uid, os.geteuid()))
    mode = stat.S_IMODE(info.st_mode)
    if mode not in modes:
        expected = " 或 ".join(format(value, "04o") for value in modes)
        raise TaskError("{}权限为 {:04o}，应为 {}；请只修改任务的私有目录或配置文件。".format(label, mode, expected))


def load_config(path):
    if not path.is_absolute():
        raise TaskError("配置必须使用绝对路径。")
    require_private(path.parent, stat.S_ISDIR, (0o700,), "配置目录")
    require_private(path, stat.S_ISREG, (0o600, 0o400), "配置文件")
    with path.open(encoding="utf-8", newline="") as file:
        text = file.read(16385)
    if len(text) > 16384:
        raise TaskError("配置文件过长。")
    if "\r" in text:
        raise TaskError("配置文件含 CR 字符，请使用 Unix (LF) 换行。")
    values = {}
    for line in text.split("\n"):
        if not line or line.startswith("#"):
            continue
        name, sep, value = line.partition("=")
        if not sep or name not in ("SITE_URL", "CRON_SECRET"):
            raise TaskError("配置只支持 SITE_URL=、CRON_SECRET=、空行及整行 # 注释。")
        if name in values:
            raise TaskError("{} 重复配置。".format(name))
        values[name] = value
    origin = re.fullmatch(r"https://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?/?", values.get("SITE_URL", ""))
    if not origin or (origin[2] and not 1 <= int(origin[2]) <= 65535):
        raise TaskError("SITE_URL 必须是正式 HTTPS 源地址，不能包含路径、查询参数或引号。")
    key = values.get("CRON_SECRET", "")
    if len(key) < 16 or any(ord(char) < 32 or ord(char) == 127 for char in key):
        raise TaskError("CRON_SECRET 至少 16 字符且不能有控制字符，须与生产端一致。")
    return origin[1], int(origin[2] or 443), key


def state_file(directory, name):
    path = directory / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise TaskError("任务状态文件不是普通文件，请检查配置目录下的 state。")
    return path


def deadline(_signum, _frame):
    raise TimeoutError("HTTPS time limit exceeded")


def post_rollup(host, port, key, tls):
    timeout, limit = 45, 32768
    client = http.client.HTTPSConnection(host, port, timeout=8, context=tls)
    previous = signal.signal(signal.SIGALRM, deadline)
    signal.alarm(timeout)
    try:
        client.connect()
        client.sock.settimeout(timeout)
        client.request("POST", "/blog-stats/rollup", body=b"", headers={
            "Authorization": b"Bearer " + key.encode("utf-8"),
            "User-Agent": "auto-bt-panel/1",
        })
        with client.getresponse() as response:
            status = response.status
            if status == 401:
                raise TaskError("HTTP 401：请核对正式域名及 CRON_SECRET 是否与生产端一致。")
            if status == 503:
                raise TaskError("HTTP 503：检查生产函数配置、KV 绑定和日志。")
            if status != 200:
                raise TaskError("HTTP {}：检查正式域名、路由及生产函数日志。".format(status))
            if response.length is not None and response.length > limit:
                raise TaskError("统计响应超过 32 KiB，未输出正文。")
            data = response.read(limit + 1)
            if len(data) > limit:
                raise TaskError("统计响应超过 32 KiB，未输出正文。")
            if response.length not in (None, 0):
                raise http.client.IncompleteRead(data)
            return data
    except (OSError, http.client.HTTPException, ValueError):
        raise TaskError("无法确认生产接口结果；请检查网络、TLS 和生产日志，不要立即重试。") from None
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
        client.close()


def rollup_summary(body):
    try:
        data = json.loads(body)
        status, through = data["status"], data["through"]
        if type(through) is float and through.is_integer():
            through = int(through)
        if type(through) is not int or not 0 <= through <= 9999999999999:
            raise ValueError
        if status not in ("published", "pending", "cleaning", "idle", "settling"):
            raise ValueError
        stamp = datetime.fromtimestamp(through // 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if through else None
        return {"status": status, "through": through, "through_utc": stamp}
    except (TypeError, KeyError, ValueError, OverflowError, RecursionError):
        raise TaskError("未收到预期的 JSON，请检查生产接口和路由；响应正文未输出。") from None


def run(task, config):
    host, port, key = load_config(config)
    # Pass an operator-supplied CA file explicitly; some system Python builds ignore it otherwise.
    tls = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or None)
    state = config.parent / "state"
    try:
        state.mkdir(mode=0o700)
    except FileExistsError:
        pass
    require_private(state, stat.S_ISDIR, (0o700,), "状态目录")
    if task == "check":
        log(task, "本地配置和运行环境检查通过；未调用生产接口。")
        return

    with state_file(state, "stats.lock").open("ab") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log(task, "上一轮仍在运行，本轮跳过。")
            return
        marker = state_file(state, "stats.last")
        if marker.exists() and time.time() - marker.stat().st_mtime < 65:
            log(task, "距离上一轮请求不足 65 秒，本轮跳过。")
            return
        marker.touch(mode=0o600)
        try:
            body = post_rollup(host, port, key, tls)
        finally:
            try:
                marker.touch(mode=0o600)
            except OSError:
                raise TaskError("请求可能已执行，但无法更新请求时间；请先检查生产日志，不要立即重试。") from None
        log(task, json.dumps(rollup_summary(body), separators=(",", ":")))


def main(task, config):
    os.umask(0o077)
    try:
        run(task, Path(config))
    except TaskError as error:
        log(task, "错误：{}".format(error), sys.stderr)
        return 1
    except (OSError, ValueError):
        log(task, "错误：无法读取配置、初始化 TLS 或写入状态，请检查面板中的路径、权限和文件格式。", sys.stderr)
        return 1
    return 0


sys.exit(main(*sys.argv[1:]))
' "$PANEL_TASK" "$PANEL_CONFIG" || exit $?
