# 厂商流量采集

从 VPS 厂商读取已用流量和额度，推送到 cf-monitor 的 `POST /provider-traffic`。目前支持 RackNerd（API）和 RAKsmart（客户中心登录）。

只依赖 Node.js 18+，不需要安装其他包。厂商凭据只留在运行采集程序的机器上，不会发给 Worker。

## 配置

配置目录默认是 `~/.config/cf-traffic`（目录 700，两个 `.env` 文件 600，权限过宽会拒绝运行）：

- `config.json`：参考 `config.example.json`，`serverId` 是 cf-monitor 里的服务器 ID
- `credentials.env`：每台机器的 API key 和 hash，变量名与 `config.json` 里的 `keyVar` / `hashVar` 对应
- `monitor.env`：`CF_MONITOR_SECRET=<API_SECRET>`，与探针上报使用同一个密钥

## RAKsmart 登录

RAKsmart 的官方 API 没有流量字段，所以用客户中心的登录会话读取。在运行采集程序的机器上，打开自己的终端执行：

```bash
node raksmart-login.js            # 输入邮箱和密码（密码不显示），成功后显示用量
node raksmart-login.js --forget   # 删除本机保存的账号密码和会话
```

- 登录成功才会把账号密码存到 `raksmart-login.json`，会话存到 `raksmart-session.json`，两个文件都是明文、权限 600。这个密码能打开整个 RAKsmart 账户，请只在自己信任的机器上使用。
- 采集程序复用会话，失效后才用保存的密码重新登录，两次自动登录至少间隔 1 小时。
- 登录被拒绝、需要验证码或两步验证、或者网站拒绝访问时，自动登录立即停用，直到重新运行上面的命令。
- 重置日不从 RAKsmart 读取，仍以 cf-monitor 里设置的为准。

## 运行

```bash
node collect.js --dry-run   # 只读取并显示用量，不推送
node collect.js             # 读取并推送
```

定时运行：把 `collect.js`、`raksmart.js`、`raksmart-login.js` 和 `package.json` 放到 `/opt/cf-provider-traffic/`，安装同目录的 `.service` 和 `.timer`，再执行 `systemctl enable --now cf-provider-traffic.timer`（每 15 分钟一次）。

某台读取失败时，cf-monitor 保留它的上次读数；超过 50 分钟没有新读数就标记为过期，用量条回退到探针统计。
