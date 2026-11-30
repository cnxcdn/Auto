#!/usr/bin/env bash
set +x
set +a
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  printf '用法: %s {check|stats|mail} [配置文件绝对路径]\n' "$0"
  printf '默认配置: /etc/auto-bt/cron.conf；check 不调用生产接口。\n'
}

if [[ $# == 1 && ( $1 == --help || $1 == -h ) ]]; then
  usage
  exit 0
fi
if (( $# < 1 || $# > 2 )); then
  usage >&2
  exit 2
fi
task=$1
case "$task" in
  check|stats|mail) ;;
  *) usage >&2; exit 2 ;;
esac

log() {
  local timestamp
  timestamp=$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null) || timestamp='UTC 时间不可用'
  printf '[%s] [%s] %s\n' "$timestamp" "$task" "$*"
}
fail() { log "错误：$*" >&2; exit 1; }

for tool in date curl jq flock stat mkdir mktemp rm touch; do
  command -v "$tool" >/dev/null || fail "缺少 $tool，请先安装运行依赖。"
done

# Older curl does not support reading --header @- and may silently omit authorization.
curl_version=$(curl --disable --version 2>/dev/null) || fail '无法读取 curl 版本。'
if ! [[ $curl_version =~ ^curl[[:blank:]]+([0-9]{1,3})\.([0-9]{1,3})\. ]] ||
  (( 10#${BASH_REMATCH[1]} < 7 || (10#${BASH_REMATCH[1]} == 7 && 10#${BASH_REMATCH[2]} < 55) )); then
  fail '需要 curl 7.55.0 或更新版本。'
fi
jq -ne '0 | IN(0)' >/dev/null 2>&1 || fail '需要 jq 1.6 或更新版本。'

config=${2:-/etc/auto-bt/cron.conf}
[[ $config == /* && -f $config && ! -L $config && -r $config ]] || fail '配置必须是可读的普通文件（绝对路径，不能是符号链接）。'
config_dir=${config%/*}
# GNU stat on Linux; BSD stat also allows local testing on macOS.
owner_mode() { stat -c '%a:%u' -- "$1" 2>/dev/null || stat -f '%Lp:%u' "$1" 2>/dev/null; }
mtime() { stat -c '%Y' -- "$1" 2>/dev/null || stat -f '%m' "$1" 2>/dev/null; }
[[ -d $config_dir && ! -L $config_dir && $(owner_mode "$config_dir") == "700:$EUID" ]] ||
  fail '配置目录必须由任务运行用户拥有，且权限为 0700（不能是符号链接）。'
case "$(owner_mode "$config")" in
  "600:$EUID"|"400:$EUID") ;;
  *) fail '配置文件必须由任务运行用户拥有，且权限为 0600 或 0400。' ;;
esac

# Read literal values, not shell code. Do not export the secret to child processes.
unset site_url cron_secret line
site_url='' cron_secret=''
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line != *$'\r'* ]] || fail '配置文件含 CR 字符，请使用 Unix (LF) 换行。'
  case "$line" in
    ''|\#*) ;;
    SITE_URL=*)
      [[ -z $site_url ]] || fail 'SITE_URL 重复配置。'
      site_url=${line#*=}
      [[ -n $site_url ]] || fail 'SITE_URL 不能为空。'
      ;;
    CRON_SECRET=*)
      [[ -z $cron_secret ]] || fail 'CRON_SECRET 重复配置。'
      cron_secret=${line#*=}
      [[ -n $cron_secret ]] || fail 'CRON_SECRET 不能为空。'
      ;;
    *) fail '配置只支持 SITE_URL=、CRON_SECRET=、空行及整行 # 注释。' ;;
  esac
done < "$config"
unset line
[[ $site_url =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || fail 'SITE_URL 必须是正式 HTTPS 源地址，不能包含路径、查询参数或引号。'
[[ ${#cron_secret} -ge 16 && ! $cron_secret =~ [[:cntrl:]] ]] || fail 'CRON_SECRET 至少 16 字符且不能有控制字符，须与生产端一致。'

state_dir="$config_dir/state"
mkdir -p -- "$state_dir" || fail '无法创建状态目录。'
[[ -d $state_dir && ! -L $state_dir && $(owner_mode "$state_dir") == "700:$EUID" ]] ||
  fail '状态目录必须由任务运行用户拥有，且权限为 0700（不能是符号链接）。'
if [[ $task == check ]]; then
  log '本地配置和所需命令检查通过；未调用生产接口。'
  exit 0
fi

# The lock coordinates only callers on this host that use the same config directory.
exec 9>>"$state_dir/$task.lock" || fail '无法打开任务锁。'
if flock -n -E 75 9; then
  :
else
  lock_rc=$?
  if [[ $lock_rc == 75 ]]; then
    log '上一轮仍在运行，本轮跳过。'
    exit 0
  fi
  fail '无法获取任务锁，请检查 util-linux flock 和目录权限。'
fi

curl_args=(--disable --silent --proto '=https' --connect-timeout 8)
if [[ $task == stats ]]; then
  marker="$state_dir/stats.last"
  [[ ! -L $marker ]] || fail '统计时间标记不能是符号链接。'
  if [[ -e $marker ]]; then
    [[ -f $marker ]] || fail '统计时间标记不是普通文件。'
    last=$(mtime "$marker") || fail '无法读取上一轮统计时间。'
    [[ $last =~ ^[0-9]{1,12}$ ]] || fail '上一轮统计时间无效。'
    now=$(date +%s)
    if (( now - 10#$last < 65 )); then
      log '距离上一轮请求不足 65 秒，本轮跳过。'
      exit 0
    fi
  fi
  endpoint=/blog-stats/rollup
  curl_args+=(--max-time 45 --max-filesize 32768)
  filter='select(length == 1) | .[0]
    | select((.status | IN("published", "pending", "cleaning", "idle", "settling"))
        and (.through | type == "number" and . >= 0 and . <= 9999999999999 and . == floor))
    | {status, through, through_utc: (if .through > 0 then (.through / 1000 | floor | todateiso8601) else null end)}'
else
  endpoint=/api/cron/drain
  curl_args+=(--max-time 600)
  filter='select(length == 1) | .[0].data.drained
    | select(type == "number" and . >= 0 and . == floor) | {drained: .}'
fi

reply=$(mktemp "$state_dir/${task}.response.XXXXXXXX") || fail '无法创建临时响应文件。'
trap 'rm -f -- "$reply"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Mark both the attempt and its completion (including failure), without retrying.
if [[ $task == stats ]]; then
  touch -- "$marker" || fail '无法记录请求时间，未调用生产接口。'
fi
curl_rc=0
# Supply the header over stdin, so the secret is not in curl's command-line arguments.
http_code=$(printf 'Authorization: Bearer %s\n' "$cron_secret" |
  curl "${curl_args[@]}" --request POST --header '@-' --output "$reply" \
    --write-out '%{http_code}' -- "${site_url%/}$endpoint" 2>/dev/null) || curl_rc=$?
if [[ $task == stats ]]; then
  touch -- "$marker" || fail '请求可能已执行，但无法更新请求时间；请先检查生产日志，不要立即重试。'
fi
if (( curl_rc != 0 )); then
  fail "无法确认生产接口结果（curl 退出码 $curl_rc）；检查网络、TLS 和生产日志，不要立即重试。"
fi
case "$http_code" in
  200) ;;
  401) fail 'HTTP 401：请核对正式域名及 CRON_SECRET 是否与生产端一致。' ;;
  503) fail 'HTTP 503：检查生产函数配置和日志；统计任务也需检查 KV 绑定。' ;;
  [1-5][0-9][0-9]) fail "HTTP $http_code：检查正式域名、路由及生产函数日志。" ;;
  *) fail '未得到有效的 HTTP 状态码。' ;;
esac

if ! result=$(jq -cse "$filter" "$reply" 2>/dev/null); then
  fail '未收到预期的 JSON，请检查生产接口和路由；响应正文未输出。'
fi
log "$result"
