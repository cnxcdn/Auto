# Auto

负责静态博客的两个后台任务：

- **文章统计汇总**：每 5 分钟向正式站点的 `/blog-stats/rollup` 发送一次带 Bearer 鉴权的 HTTPS POST，阅读和点赞由同一个生产接口汇总。
- **COS 每日备份**：每天北京时间 03:00 调用 `/api/cron/backup`，把博客导出的 JSON 写入 COS 的 `<上传目录>/backup/`，保留最近 3 份。

本仓库不读取博客私库、不构建网站，也不保存 KV、Blob 或 SMTP 凭据。邮件续发归 Blog 项目维护，不由本仓库调度。

## 选择一个调度器

- **GitHub Actions**：在本仓库 **Settings → Secrets and variables → Actions → Repository secrets** 设置 `SITE_URL`（正式站点的 HTTPS 源地址，不带路径或查询参数）和 `CRON_SECRET`（至少 16 字符，与生产端配置一致）。启用默认分支上的[文章统计工作流](.github/workflows/post-stats-rollup.yml)和[每日 COS 备份工作流](.github/workflows/blog-cos-backup.yml)。两个工作流都可以在 Actions 页面手动触发一次做验证。
- **宝塔**：按[宝塔面板说明](bt/README.md)把 [run-stats.sh](bt/run-stats.sh) 和 [run-backup.sh](bt/run-backup.sh) 分别粘贴到两条「计划任务 → Shell 脚本」，一条统计（每 5 分钟）、一条备份（每天 03:00），无需终端。

统计任务同一站点只能有**一个活跃的调度器**。切换时先停用旧任务，等其正在运行或排队的任务结束，至少留出 65 秒再启用新任务。两边的锁不共享。备份每次触发都会生成一份新文件（文件名用北京时间），COS 中只保留最近 3 份；手动备份不会让当天的定时任务跳过。

## 验收与排障

- `published` 表示发布了快照。观察 `through_utc` 是否推进，再查正式站点的 `/blog-stats/totals?ids=<真实文章实例ID>`；公共查询可能短暂命中旧缓存。`pending`、`cleaning` 交给下一轮，`idle`、`settling` 不表示失败。
- `401` 核对正式域名和两端密钥；`503` 检查生产函数配置、KV 绑定和日志。跳转、意外 HTML 或超时不算成功。不要公开响应正文或密钥，也不要马上重跑结果不明的任务。
- 备份返回 `{"status":"ok"}` 表示本次文件已上传，返回里同时带本次删除的旧备份数量。`{"status":"skipped","reason":"already_backed_up"}` 是旧版接口的去重结果，新版不会再返回；现在每次调度都会上传一份并只保留最近 3 份，收到 `skipped` 会按失败处理。返回 `cos_not_configured` 说明博客后台还没保存 COS 配置，需要先到 **后台 → 网站设置 → 腾讯云 COS** 填写并保存。
- GitHub 一直未触发时，检查仓库是否公开、文件是否在默认分支、Actions 与工作流是否启用。[GitHub 的定时事件](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)可能延迟或丢弃；公开仓库连续 60 天无活动也可能被停用。需要自行控制调度时间时，可切到宝塔，不要双开。

## 离线测试

在仓库根目录运行 `node --test tests/schedulers.test.mjs tests/backup-workflow.test.mjs bt/tests/run.test.mjs`（Node.js 20+）。测试使用模拟 GitHub 历史和本机 HTTPS 接口，不触发生产。GitHub 工作流测试需要 Bash 和 jq；宝塔脚本测试需要 POSIX Shell、Python 3 和 OpenSSL。
