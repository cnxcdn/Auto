#!/bin/sh
# 宝塔计划任务 → Shell 脚本：将本文件全文粘贴到内容框。
# check = 本地预检（不联网）；backup = COS 每日备份。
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

# 面板会把任务包装进自己的脚本并追加日志分析命令；位置参数属于面板，不要解析。
# 只有把本文件当独立脚本执行时才接受命令行参数。
if [ "${0##*/}" = run-backup.sh ] && [ -f "$0" ] && [ "$#" -gt 0 ]; then
  case "$1" in
    check|backup)
      [ "$#" -le 2 ] || { printf '%s\n' '错误：独立脚本只接受任务名和可选的配置文件绝对路径。' >&2; exit 2; }
      PANEL_TASK=$1
      if [ "$#" -eq 2 ]; then PANEL_CONFIG=$2; fi
      ;;
    -h|--help) printf '%s\n' '独立脚本用法：run-backup.sh {check|backup} [配置文件绝对路径]'; exit 0 ;;
    *) printf '%s\n' '错误：独立脚本任务名只能是 check 或 backup。' >&2; exit 2 ;;
  esac
fi
case "$PANEL_TASK" in
  check|backup) ;;
  *) printf '%s\n' '错误：请将脚本顶部的 PANEL_TASK 设为 check 或 backup；未调用生产接口。' >&2; exit 2 ;;
esac

# 把 Python 源码作为单个字面量参数传给解释器，避免面板追加的 Shell 命令被误当成 Python。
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
from datetime import datetime, timedelta, timezone
from pathlib import Path


BEIJING = timezone(timedelta(hours=8))


class TaskError(Exception):
    pass


def emit(text, stream=sys.stdout):
    # The cron locale may not declare UTF-8 even when the panel expects UTF-8 logs.
    stream.buffer.write((text + "\n").encode("utf-8"))


def log(task, text, stream=sys.stdout):
    # Keep panel logs on Beijing time even when the server clock uses another zone.
    stamp = datetime.now(BEIJING).strftime("%Y-%m-%dT%H:%M:%S+08:00")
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


def post_json(host, port, key, tls, path, label, unavailable):
    # Blog allows 60 seconds for the function; reserve time for the connection and gateway.
    timeout, limit = 75, 32768
    client = http.client.HTTPSConnection(host, port, timeout=8, context=tls)
    previous = signal.signal(signal.SIGALRM, deadline)
    signal.alarm(timeout)
    try:
        client.connect()
        client.sock.settimeout(timeout)
        client.request("POST", path, body=b"", headers={
            "Authorization": b"Bearer " + key.encode("utf-8"),
            "User-Agent": "auto-bt-panel/1",
        })
        with client.getresponse() as response:
            status = response.status
            if status == 401:
                raise TaskError("HTTP 401：请核对正式域名及 CRON_SECRET 是否与生产端一致。")
            if status == 503:
                raise TaskError("HTTP 503：检查生产函数配置、{}和日志。".format(unavailable))
            if status != 200:
                raise TaskError("HTTP {}：检查正式域名、路由及生产函数日志。".format(status))
            if response.length is not None and response.length > limit:
                raise TaskError("{}响应超过 32 KiB，未输出正文。".format(label))
            data = response.read(limit + 1)
            if len(data) > limit:
                raise TaskError("{}响应超过 32 KiB，未输出正文。".format(label))
            if response.length not in (None, 0):
                raise http.client.IncompleteRead(data)
            return data
    except (OSError, http.client.HTTPException, ValueError):
        raise TaskError("无法确认生产接口结果；请检查网络、TLS 和生产日志，不要立即重试。") from None
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
        client.close()


def post_backup(host, port, key, tls):
    return post_json(host, port, key, tls, "/api/cron/backup", "备份", "COS 配置")


def backup_summary(body):
    try:
        payload = json.loads(body)["data"]
        status = payload["status"]
        if status == "skipped":
            if payload.get("reason") == "cos_not_configured":
                raise TaskError("COS 未配置，备份没有执行。")
            raise ValueError
        if status != "ok":
            raise ValueError
        records = payload["records"]
        numbers = [payload["bytes"], records["settings"], records["content"], payload["deleted"], payload["deleteFailed"]]
        if not all(type(value) is int and 0 <= value <= 9999999999999 for value in numbers):
            raise ValueError
        return {
            "status": "ok",
            "bytes": numbers[0],
            "settings": numbers[1],
            "content": numbers[2],
            "deleted": numbers[3],
            "delete_failed": numbers[4],
        }
    except TaskError:
        raise
    except (TypeError, KeyError, ValueError, OverflowError, RecursionError):
        raise TaskError("未收到预期的备份 JSON，请检查生产接口和路由；响应正文未输出。") from None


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

    with state_file(state, "backup.lock").open("ab") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log(task, "上一轮仍在运行，本轮跳过。")
            return
        log(task, json.dumps(backup_summary(post_backup(host, port, key, tls)), separators=(",", ":")))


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
