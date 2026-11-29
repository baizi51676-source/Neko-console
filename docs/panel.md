# Neko-console 部署与运维

面向单台 Linux 服务器的轻量管理面板。无外部依赖（一个 Node 二进制 + 一个
SQLite 文件），所有特权操作都经过审计。

---

## 一、快速安装

```sh
git clone https://github.com/baizi51676-source/Neko-console.git
cd Neko-console
sudo ./deploy/install.sh
```

安装脚本会：创建 `neko` 用户、部署文件、生成配置、安装 systemd 单元与
**特权辅助程序**、启动服务。默认只监听 `127.0.0.1:8737`。

首次登录用 `sudo -u neko node /opt/neko-console/server/init.mjs` 生成管理员密码。

---

## 二、架构：为什么需要「特权辅助程序」

这是本项目最容易误解的部分，值得先讲清楚。

### 2.1 约束

服务以 `neko` 用户运行，systemd 单元里启用了：

```ini
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
```

`NoNewPrivileges` 会让 **sudo 完全失效** —— 这不是障碍，而是设计目标：
即使控制台被攻破，攻击者也拿不到 root。

但有些操作必须 root 才能做：

| 操作 | 为什么需要 root |
|---|---|
| `nginx -t` | 要写 `/var/log/nginx/*.log` 与 `/run/nginx.pid`，还要 bind :80 |
| `systemctl reload nginx` | 要向 master 进程发信号 |
| `mysql` / `mysqldump` | root 账号用 `auth_socket`，只有 OS root 能连 |
| `certbot` | 要写 `/etc/letsencrypt` |

### 2.2 三种被否决的方案

| 方案 | 为什么放弃 |
|---|---|
| 去掉 `NoNewPrivileges` + 配置无密码 sudo | 给 Node 进程一条通用 root 路径，攻破控制台 = 攻破主机 |
| polkit 规则 | Ubuntu 22.04 是 polkit **0.105**，JS 规则要 0.106+；`.pkla` 无法按 unit 名过滤 |
| setuid 脚本 | Linux 内核**忽略脚本的 setuid 位**（只对二进制生效） |

### 2.3 实际方案：systemd path unit + root 辅助脚本

```
控制台(neko)                  systemd                   辅助程序(root)
    │                            │                          │
    ├─ 写请求文件 ───────────────►│                          │
    │  /var/lib/neko-console/    │ 检测到文件变化            │
    │      helper/xxx-request    ├─ 启动 unit ─────────────►│
    │                            │                          ├─ 校验动作白名单
    │                            │                          ├─ 执行特权操作
    │                            │                          ├─ 写结果文件
    ├─ 读结果文件 ◄──────────────┼──────────────────────────┤
    │  helper/xxx-result.json    │                          │
```

关键点：**控制台只写一个词，root 脚本决定这个词的含义**。

- 请求文件内容受严格限制（`test` / `reload` / `status`，或经正则校验的数据库名）
- 辅助脚本在 `/usr/local/lib/` 下，root 所有，控制台的 `ReadWritePaths` 覆盖不到
- 因此即使控制台被完全攻破，攻击者也只能请求那几个固定动作

安装位置：

```
/usr/local/lib/neko-console/bin/nginx-helper
/usr/local/lib/neko-console/bin/db-helper
/usr/local/lib/neko-console/bin/cert-helper
/etc/systemd/system/neko-{nginx,db,cert,power}-helper.{service,path}
```

检查状态：

```sh
systemctl status neko-nginx-helper.path neko-db-helper.path neko-cert-helper.path
```

如果某个功能报「辅助单元未响应」，通常是 path unit 被 systemd 的启动频率限制
卡住了：

```sh
sudo systemctl reset-failed neko-nginx-helper.path
sudo systemctl restart neko-nginx-helper.path
```

`install_helpers` 已经写入 `StartLimitBurst=30 / 60s`，正常使用不会触发。

---

## 三、电源控制

### 3.1 为什么不直接用 systemctl

`systemctl reboot` / `poweroff` 需要 root（或 `org.freedesktop.login1.reboot` 的
polkit 授权）。服务跑在 `NoNewPrivileges=true` 下，直接调用会得到：

```
Failed to reboot system via logind: Interactive authentication required.
```

和 nginx / 数据库 / 证书一样，走 `neko-power-helper`（systemd path unit 触发的
root 脚本）。

### 3.2 倒计时必须活在 systemd 里

这是本模块最容易做错的地方，也是它最初失效的原因。

第一版把倒计时写成 Node 的 `setTimeout`。问题：控制台重启（或崩溃）会让定时器
消失，而 UI 已经告诉用户「20 秒后重启」——结果什么也没发生。

第二版改成 `setsid script &` 让脚本脱离进程。**同样不行**：helper 运行在
`neko-power-helper.service` 的 cgroup 里，systemd 在单元停止时会杀掉整个 cgroup，
`setsid` / `nohup` / 后台化都逃不掉。表现是 helper 返回了一个有效 PID，那个进程
其实已经死了。

正确做法是 `systemd-run --on-active`，创建一个**独立的 transient timer 单元**：

```sh
systemd-run --unit=neko-power-<token> --on-active=20s \
  --timer-property=AccuracySec=1s \
  /bin/systemctl reboot --no-block
```

时钟和进程都由 systemd 拥有，控制台重启不影响。取消就是
`systemctl stop <unit>.timer`。

验证方式（不碰真实电源）：

```sh
# 确认机制到点真的会执行
systemd-run --unit=firing-test --on-active=8s /bin/touch /tmp/fired
sleep 12 && ls /tmp/fired     # 存在即证明
```

实测 8 秒定时器准确触发。

### 3.3 不要被 stock Ubuntu 的 inhibitor 挡住

面板原本用 `systemctl list-jobs` 判断「有任务在跑」，任何输出都当成忙。这会误拒
正常请求。

改用 `systemd-inhibit --list --what=shutdown`，但**要看 MODE 列**：

| MODE | 含义 | 是否阻止 |
|---|---|---|
| `block` | 直到 inhibitor 退出才允许 | 是，应拒绝 |
| `delay` | 短暂宽限后执行 | 否，不该拒绝 |

每台 Ubuntu 服务器都有 `unattended-upgrades` 的 `shutdown` inhibitor，模式是
**delay**。把它当成阻塞，会让电源功能开箱即不可用——这正是修复掉的那个 bug。

### 3.4 三层防护

| 层 | 作用 |
|---|---|
| 重新输入密码 | 会话 cookie 被盗不足以关机（避免变成拒绝服务） |
| 20 秒可取消倒计时 | 误点还有救 |
| journal 记录 | 机器没回来也有审计线索 |

### 3.5 验证状态

`scripts/power-check.mjs`，在 VPS 上 19/19 通过：

| 项目 | 状态 |
|---|---|
| 能力检测（可重启 / 可关机 / 20 秒） | ✅ |
| 拒绝无密码 / 错误密码 / 非法操作 | ✅ |
| 调度返回 token 与触发时间 | ✅ |
| **systemd transient 定时器已创建** | ✅ |
| pending 列表包含该 token | ✅ |
| 取消成功 | ✅ |
| **取消后定时器已从 systemd 移除** | ✅ |
| 重复取消返回 false | ✅ |
| 关机调度同样可取消 | ✅ |
| 定时器到点真的执行（8 秒测试） | ✅ |

浏览器端也走通了完整流程：打开对话框 → 选重启 → 输密码 → 提交 → 左下角出现
「28s 后重启」横幅 → 点 × 取消 → 横幅消失、pending 归零、零控制台错误。

> 全部测试都会在调度后立即取消，从未让倒计时自然走完——那会真的重启机器。

---

## 四、网站管理（M1）

### 4.1 托管目录

控制台**不碰** `/etc/nginx/sites-enabled/` 下你手写的文件。它有自己的目录：

```
/etc/nginx/neko-sites/*.conf        ← 控制台完全拥有
/etc/nginx/conf.d/neko-sites.conf   ← 一行 include
```

面板里删站点只会删 `neko-sites/` 下带 marker 的文件。手写文件即使同名也不会被删。

### 4.2 改动流程

每次保存都走同一条路径：

1. 从数据库渲染配置 → 原子写入（临时文件 + rename）
2. `nginx -t` 校验
3. **失败**：恢复上一版文件 → 再次 reload → 报错返回
4. **成功**：reload

第 3 步是这套设计的关键：一个写错的上游端口是「校验错误」，不是「服务中断」。

原子写入同样重要 —— 直接写活动配置文件时，nginx 可能在写入中途 reload 并读到
截断的文件，导致整个 nginx 挂掉。

### 4.3 能力边界

| 支持 | 不支持 |
|---|---|
| 反向代理到 `127.0.0.1:port` | 代理到远程主机（会变成开放中继） |
| 静态目录 + autoindex | PHP / FastCGI |
| 多域名（逗号分隔） | 自定义 `location` 正则 |

上游必须是 loopback：这是「本机反代」工具，不是通用 nginx 配置编辑器。

---

## 五、SSL 证书（M3）

### 5.1 webroot 而非 --nginx

用 `certbot certonly --webroot`，不用 `--nginx` 插件。原因：插件会**改写 server
block**，与控制台自己的渲染逻辑打架（两个写者，一个文件）。webroot 只往
`/var/www/neko-acme/` 丢一个验证文件，nginx 配置完全不动。

申请前确认：

- 域名 A 记录已指向本机公网 IP
- 80 端口可从外网访问（NAT 后需要端口映射）
- 该域名的站点已存在，或至少 nginx 在运行

### 5.2 续期不在 Node 里

面板**不**在 Node 进程内跑定时器。续期由 systemd timer 完成：

```sh
sudo systemctl enable --now neko-cert-renew.timer
systemctl list-timers neko-cert-renew.timer
```

理由：控制台停机期间，进程内定时器不会执行，证书就过期了。systemd 的
`Persistent=true` 能补跑错过的执行。

面板只做**巡检**（读取 `notAfter`，剩余天数 ≤14 天报警），不触发续期 ——
刷个页面不应该产生副作用。

### 5.3 验证状态

管道已完整验证，只差「域名真的指向这台机器」这一步。

用两个不存在的域名请求签发，观察管道走到哪一步：

```
Account registered.
Requesting a certificate for neko-pipeline-check.test-domain-xyz.com
DNS problem: NXDOMAIN looking up AAAA for ...
Hint: The Certificate Authority failed to download the temporary challenge
      files created by Certbot.
Some challenges have failed.
```

这证明：

| 环节 | 状态 |
|---|---|
| 控制台 → 辅助单元 → certbot 启动 | ✅ |
| certbot 向 Let's Encrypt 注册账号 | ✅ `Account registered` |
| ACME 创建订单 | ✅ |
| **CA 真的去下载 HTTP-01 挑战文件** | ✅ `failed to download the temporary challenge files` |
| DNS 校验失败被正确报告 | ✅ 错误信息完整透传到 UI |
| 自签证书的到期日 / SAN 解析 | ✅ |
| 剩余天数计算 | ✅ 20 天证书算出 18–21 |
| 14 天告警阈值 | ✅ 5 天证书正确标记 `expiringSoon` |
| 已过期判定 | ✅ |
| 列表按最近到期排序 | ✅ |
| 巡检动作 `ssl.renew-check` 输出 | ✅ 含证书数与告警数 |
| 非法域名拒绝（含 `--evil.com` 注入尝试） | ✅ |

**未验证**：拿到真实证书。测试机在 NAT 后（公网 103.236.99.216，网卡
172.16.0.25），没有域名解析到它。把域名 A 记录指过来即可——上面每一环都已经
确认工作。

> 一个部署层的坑：`neko-cert-helper.service` 的 `ReadWritePaths` 漏了
> `/var/lib/letsencrypt`，certbot 会在联系 ACME **之前**就报
> `Read-only file system: '/var/lib/letsencrypt'` 并退出。症状是「证书申请失败」
> 但错误里完全没有网络痕迹 —— 看到这种提示先检查这个 unit 的写权限。

---

## 六、数据库管理（M2）

### 6.1 范围

只做生命周期：

- 建数据库 + 建一个**只对该库有全部权限**的账号
- 删数据库（需要 `force=true`，UI 有二次确认）

**不做**表结构浏览、SQL 执行、导入导出。需要这些请用 phpMyAdmin（约 50 MB）
或 pgAdmin —— 把一个 SQL 控制台放在 Web 登录后面，攻击面比整个面板都大。

### 6.2 PostgreSQL 的隔离（重要）

MySQL 侧很直接：账号只被 `GRANT` 到自己那个库。PostgreSQL 侧有个默认行为需要
显式处理。

PostgreSQL 给**每个数据库**的 `PUBLIC` 授予 `CONNECT`。所以一个刚创建的角色能连上
任何已有数据库 —— 包括 `postgres` 和 `template1`。

更麻烦的是：`REVOKE CONNECT ON DATABASE x FROM <角色>` 对**通过 PUBLIC 获得的权限
无效**。第一次实现就踩了这个坑：SQL 执行成功，权限却毫无变化。

正确做法是撤销 `PUBLIC` 的 `CONNECT`，再单独授权给需要的角色：

```sql
REVOKE CONNECT ON DATABASE postgres  FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
-- 把权限还给集群里原有的非 pg_ 角色，避免把运维锁在门外
GRANT CONNECT ON DATABASE postgres TO <原有角色>;
```

面板在创建数据库后做这件事，并且**在返回成功前用 `has_database_privilege` 校验**。
如果没生效就直接报错，而不是让 UI 看起来正常、实际存在越权。

> 顺带一个坑：`has_database_privilege(...)::text` 返回的是 `true`/`false`，
> 不是 `t`/`f`。按 `t`/`f` 比较会让校验永远失败，并且报出误导性的
> 「无法收紧权限」—— 这个 bug 自己拦住了一次本已正确的实现。

### 6.3 密码不落库

密码在 Node 侧生成，通过辅助程序传给数据库，然后**只在响应里返回一次**。
控制台的 SQLite 里没有任何数据库密码。丢了就重置，面板无法帮你找回。

### 6.4 备份

`mysqldump --single-transaction` / `pg_dump --no-owner --clean --if-exists`，
压缩后记录 SHA-256。全量备份会**自动发现两个引擎**的所有数据库，不需要你在面板里
逐个登记。

---

## 七、计划任务（M4）

### 7.1 不用 crontab

任务存在 SQLite，Node 内每 10 秒 tick 一次检查。理由：

- 执行记录与输出能显示在面板里，crontab 做不到
- 命令不会变成磁盘上的 shell 字符串，没有 crontab 注入面

### 7.2 命令形式

`command` 字段**不接受 shell 字符串**，只有两种：

1. **内置动作**：`action.backup.run`、`action.ssl.renew-check`、
   `action.nginx.reload`、`action.site.probe`
2. **白名单脚本**：`/etc/neko-console/jobs/` 下的文件名（不能含斜杠）

两者都通过 `execFile` 直接执行，**不经过 shell**。所以下面这些都无效：

```sh
backup.sh; rm -rf /        # 分号被当作文件名的一部分 → 找不到文件
action.backup.run | cat    # 同理
$(whoami)                  # 同理
```

### 7.3 调度表达式

- `every:<秒>` —— 最小 60 秒（更短容易把主机压垮）
- 5 段 cron —— 支持 `*`、数字、范围 `1-5`、步进 `*/10`、列表 `1,3,5`、月份/星期英文名

不支持 `L`、`W`、`#`、`@reboot`：静默误读一个不支持的语法，比直接拒绝更糟。

---

## 八、备份（M5）

### 8.1 两类归档

| 类型 | 方式 | 一致性保证 |
|---|---|---|
| 数据库 | `mysqldump --single-transaction` → gzip | 不锁表的 InnoDB 快照 |
| 站点 | `tar -czf`，排除 `node_modules` / `.git` | 不跟随符号链接 |

每个归档计算 SHA-256，存进 `backups` 表。面板的「校验」按钮重新算一遍比对 ——
没人验证过的备份只是希望，不是备份。

### 8.2 保留策略

按类型分别保留最近 5 份（`NEKO_BACKUP_KEEP` 可改）。分开计数，避免高频的数据库
备份把站点备份挤掉。

### 8.3 不做离线上传

备份都在本机 `/var/backups/neko-console`。**磁盘故障时备份一起丢失。**
重要数据请自行：

```sh
rsync -av /var/backups/neko-console/ user@remote:/backups/
# 或
rclone sync /var/backups/neko-console/ remote:neko-backups
```

把备份上传做成面板功能需要凭据管理、断点续传、带宽控制，那是另一个项目。

---

## 九、权限清单

安装脚本会创建：

```sh
# 数据与备份
/var/lib/neko-console/          neko:neko  750   # SQLite + helper 目录
/var/backups/neko-console/      neko:neko  750
/etc/neko-console/jobs/         root:root  755   # 任务脚本

# nginx 托管
/etc/nginx/neko-sites/          neko:neko  755
/etc/nginx/conf.d/              root:neko  775   # 写 include 文件
/var/www/neko-acme/             root:root  755   # ACME 验证

# 辅助程序
/usr/local/lib/neko-console/bin/*  root:root  755
```

---

## 十、systemd 单元

`neko-console.service` 的沙箱设置：

```ini
NoNewPrivileges=true       # 禁止提权（这是 sudo 失效的原因，也是设计目标）
ProtectSystem=strict       # / 只读
ProtectHome=true           # 隐藏 /home
PrivateTmp=true
ReadWritePaths=/var/lib/neko-console /var/backups/neko-console \
               /etc/nginx/neko-sites /etc/nginx/conf.d \
               /var/www/neko-acme /etc/letsencrypt \
               /etc/neko-console /etc/systemd/system
Environment=HOME=/var/lib/neko-console/home   # Docker CLI 需要可读的 HOME
Environment=NEKO_DB_FILE=/var/lib/neko-console/neko.sqlite
```

> `HOME` 那行不是多余的：`ProtectHome=true` 会隐藏 `/home`，而 Docker CLI 要读
> `$HOME/.docker/config.json`。不设这行，所有 `docker compose` 命令都会失败，
> 报的还是误导性的「权限不足」。

---

## 十一、故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 网站保存报「nginx 配置校验失败」 | 配置本身有错，已回滚 | 看响应里的 `detail` 字段 |
| 网站保存报「辅助单元未响应」 | path unit 被限流或未启用 | `systemctl reset-failed neko-nginx-helper.path` |
| 数据库页显示引擎不可用 | MySQL 未启动或 helper 未装 | `systemctl status mysql neko-db-helper.path` |
| 证书申请失败 | 域名未解析 / 80 端口不通 | 先 `curl -I http://你的域名/.well-known/acme-challenge/test` |
| 计划任务不执行 | 服务时间不对或任务已暂停 | `timedatectl`、面板里看「已启用」 |
| 备份失败 | 目标目录不可写 | `ls -ld /var/backups/neko-console` |
| 磁盘 100% 但看着没大文件 | snap loopback 占用 | 面板已过滤 `/snap`，用 `df -h` 确认真实分区 |

---

## 十二、升级

```sh
cd Neko-console && git pull
sudo ./deploy/install.sh    # 会重装文件与 helper，保留配置和数据库
```

SQLite schema 用 `CREATE TABLE IF NOT EXISTS`，升级不会丢数据。新增字段需要手写
`ALTER TABLE`（见 `server/db/index.mjs`）。

---

## 十三、卸载

```sh
sudo ./deploy/install.sh --uninstall
```

会停服务、删 unit 与辅助程序。**不删**配置、数据库和备份 —— 那些是你的数据。
