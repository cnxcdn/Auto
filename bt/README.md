# 用宝塔计划任务调用生产接口

宝塔版与原有 GitHub Actions 配置独立。脚本仅向正式网站发送带 Bearer 鉴权的 HTTPS POST，不需要 GitHub Token、不读博客源码，也不在服务器上重新计算统计。**同一站点的同一个任务建议只用一种调度器**：宝塔的锁不能阻止 GitHub 同时调用，没看到 GitHub 定时记录也不代表它以后不会跑。

## 1. 部署并配置

需要 Linux、Bash、curl **7.55.0+**、jq **1.6+**、util-linux 的 `flock`。如缺依赖，Debian / Ubuntu 可用 `sudo apt install curl jq util-linux`，使用 DNF 的系统可用 `sudo dnf install curl jq util-linux`。以下按宝塔以 root 执行编写；已是 root 时可去掉 `sudo`。若用其他用户执行，让该用户拥有配置目录和文件，并以该用户做预检。

上传本目录到服务器的非网站目录，在包含 [run.sh](run.sh) 和 [cron.conf.example](cron.conf.example) 的上传目录里执行：

```bash
sudo install -d -m 0755 /opt/auto-bt
sudo install -d -m 0700 /etc/auto-bt
sudo install -m 0755 run.sh /opt/auto-bt/run.sh
if ! sudo test -e /etc/auto-bt/cron.conf; then
  sudo install -m 0600 cron.conf.example /etc/auto-bt/cron.conf
fi
sudoedit /etc/auto-bt/cron.conf
```

如果服务器没有 `sudoedit`，可用 root 在终端编辑该配置。将 `SITE_URL` 改为正式站点的 HTTPS 源地址，例如 `https://blog.example.com`，不带路径或查询参数；将 `CRON_SECRET` 改为和生产端完全一致的值（至少 16 字符）。值是字面文本，不加 `export`、外层引号或行尾注释。不要把真实密钥放在 Git 仓库、网站目录、宝塔任务命令或日志里；GitHub Secrets 页面不会显示旧值，应从生产配置或原保存位置取值。

先做本地预检，核对配置权限和依赖，不会请求接口或发送邮件：

```bash
sudo /bin/bash /opt/auto-bt/run.sh check
```

默认读取 `/etc/auto-bt/cron.conf`，也可在子命令后传一个不同的配置文件绝对路径。其上一级目录权限须为 `0700`，配置文件为 `0600`（或 `0400`）。脚本会在该目录下创建私有 `state/` 存放锁和时间标记；同一站点请保持使用同一个配置目录。

## 2. 在宝塔添加任务

若将某个生产任务正式切到宝塔，先在 [GitHub Actions](https://github.com/cnxcdn/Auto/actions) 停用**对应**工作流并确认没有正在执行或排队的同类运行。此操作不改 GitHub YAML 或 Secrets。不切换的任务继续由 GitHub 调度，无需在宝塔重复添加。若 GitHub 的启用状态也要保持原样，只做预检，不要为同一个任务开启另一套生产定时器。

在宝塔 **计划任务 → 添加任务** 中选 **Shell 脚本**。两个任务可独立添加，只做文章同步时仅添加第一项：

| 任务名 | 执行周期 | Shell 脚本内容 |
| --- | --- | --- |
| 文章统计汇总 | N 分钟，每 **5** 分钟 | `/bin/bash /opt/auto-bt/run.sh stats` |
| 邮件次日续发（可选） | 每天 **北京时间 00:05** | `/bin/bash /opt/auto-bt/run.sh mail` |

邮件时间按计划任务实际使用的时区填写。可在服务器运行 `date '+%F %T %Z (%z)'` 核对，并检查面板显示的下次执行时间：如果按北京时间填 **00:05**，如果按 UTC 填 **16:05**。若立即切换文章统计，距 GitHub 上次统计结束至少等 65 秒再执行。切回 GitHub 时，先停用对应宝塔定时任务，等正在运行的请求结束，再启用 GitHub 对应工作流；文章统计仍建议留出至少 65 秒间隔。

## 3. 看日志和排错

- **文章统计**：切换完成后，可在宝塔手动执行一次 `stats`，或等首轮定时运行。成功示例：`{"status":"published","through":1735689600000,"through_utc":"2025-01-01T00:00:00Z"}`。`idle` / `settling` 不表示失败；`pending` / `cleaning` 留给下一轮；通过后续 `through` 是否推进确认同步。
- **邮件续发**：`{"drained":0}` 表示没有处理队列任务，数值不是实际投递数。手动执行 `mail` 会实际处理待发邮件；如果只想检查配置，请用 `check`。
- **防重叠**：同机、同一个配置目录、同类任务不重叠；统计在上一轮接口尝试完成不足 65 秒时跳过。锁不跨服务器，也不与 GitHub 共享。脚本不跟随跳转、不自动重试，输出时间戳为 UTC，不输出密钥或响应正文。
- **错误**：`401` 检查密钥和域名，`503` 查生产函数配置（统计还需查 KV 绑定）。遇到超时或连接中断，接口可能已经收到请求，先查生产日志，不要马上重复执行。

## 开发测试（不调用生产）

在仓库根目录运行 `node --test bt/tests/run.test.mjs`（Node.js 20+、Bash 和 jq；测试使用模拟 HTTP 响应。Linux 使用系统 `flock`，macOS 如缺少该命令可用 Python 3 实现测试锁）。不需要在宝塔服务器部署测试文件。
