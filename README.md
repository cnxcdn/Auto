# Auto

博客生产定时任务的维护入口。两个工作流独立运行，只向正式站点发送带 Bearer 鉴权的 HTTPS POST；不读取博客私库、不构建网站，也不保存 KV、Blob 或 SMTP 凭据。

| 工作流 | 计划时间 | 接口 |
| --- | --- | --- |
| [文章统计汇总](.github/workflows/post-stats-rollup.yml) | 每 5 分钟 | `/blog-stats/rollup` |
| [邮件次日续发](.github/workflows/email-drain.yml) | 每天北京时间 00:05（UTC 16:05） | `/api/cron/drain` |

## 从旧定时器切换

1. **先停用旧来源。** 在旧仓库的 Actions 中停用同名任务，或先将删除旧工作流的提交合入旧仓库默认分支；也停用指向同一接口的其他定时器。等在途调用结束，统计汇总至少再等 65 秒。GitHub 的并发组只在同一仓库内有效。
2. 在 **本仓库 → Settings → Secrets and variables → Actions → Repository secrets** 配置 `SITE_URL`（正式站点的 HTTPS 源地址，如 `https://blog.example.com`，不带路径或查询参数）和 `CRON_SECRET`（至少 16 字符，与生产端同名值一致）。旧仓库的 Secrets 不会自动迁移。不要把值写入文件、URL、Issue 或日志；仅授予可信维护者写权限。
3. 将这两个工作流提交到本仓库**默认分支**并启用 Actions。打开 [Actions](https://github.com/cnxcdn/Auto/actions)，按需要选择任务，在默认分支点 **Run workflow** 验证。仅需要其中一个任务时，在另一个任务的 **… → Disable workflow** 中停用它。手动运行邮件任务会实际尝试续发待投递的邮件。

## 验收与排障

- **文章统计：** `published` 表示发布了快照。观察日志的 `through`（排他的截止时间，Unix 毫秒）和 `through_utc` 是否推进，再查正式站点 `/blog-stats/totals?ids=<真实文章实例ID>`。公共查询可能短暂命中旧缓存。`pending`、`cleaning` 交给下一轮，`idle`、`settling` 不表示失败。定时与手动触发串行，同一工作流前一轮刚结束不足 65 秒会跳过；不要立即重试或使用 **Re-run jobs** 补跑。
- **邮件：** 日志只显示处理的队列任务数 `drained`，不是投递邮件数；`0` 表示没有处理任务。投递明细、失败原因及剩余配额请在博客后台和生产函数日志检查，不会写入公开运行记录。
- **401 / 503：** 401 先核对正式域名和两端的密钥是否一致；503 检查生产端配置，统计任务还需核对 KV 绑定。跳转、404、意外 HTML 或网络超时都不算成功；工作流不跟随跳转、不自动重发。不要公开响应正文或令牌。
- **未触发或迁移：** 检查默认分支、仓库是否公开、Actions 和相应工作流是否启用。[GitHub 定时任务](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)可能排队；公开仓库连续 60 天无活动时会被停用，可在 Actions 中重新启用。标准 runner 的使用以 [GitHub 计费规则](https://docs.github.com/en/billing/concepts/product-billing/github-actions)及 [Actions 使用条款](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions)为准。

## 离线测试

在本仓库根目录运行 `node --test tests/schedulers.test.mjs`（Node.js 20+）。测试使用模拟的 GitHub 历史、HTTP 端点与密钥，不联网、不触发生产任务。安装 Bash 和 `jq` 可执行全部脚本用例；不需要登录 GitHub 或安装 npm 依赖。
