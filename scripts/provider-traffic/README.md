# 厂商流量采集

从 VPS 厂商的 API 读取已用流量和额度，推送到 cf-monitor 的 `POST /provider-traffic`。目前支持 RackNerd。

只依赖 Node.js 18+，不需要安装其他包。厂商凭据只留在运行采集程序的机器上，不会发给 Worker。

## 配置

配置目录默认是 `~/.config/cf-traffic`（目录 700，两个 `.env` 文件 600，权限过宽会拒绝运行）：

- `config.json`：参考 `config.example.json`，`serverId` 是 cf-monitor 里的服务器 ID
- `credentials.env`：每台机器的 API key 和 hash，变量名与 `config.json` 里的 `keyVar` / `hashVar` 对应
- `monitor.env`：`CF_MONITOR_SECRET=<API_SECRET>`，与探针上报使用同一个密钥

## 运行

```bash
node collect.js --dry-run   # 只读取并显示用量，不推送
node collect.js             # 读取并推送
```

定时运行：把 `collect.js` 和 `package.json` 放到 `/opt/cf-provider-traffic/`，安装同目录的 `.service` 和 `.timer`，再执行 `systemctl enable --now cf-provider-traffic.timer`（每 15 分钟一次）。

某台读取失败时，cf-monitor 保留它的上次读数；超过 50 分钟没有新读数就标记为过期，用量条回退到探针统计。
