# 复用 tssh 管理服务器

为服务器设置 `backend = "tssh"` 后，项目直接调用本机 tssh。`host` 是传给
tssh 的原始主机别名，大小写保留。地址、端口、用户、密钥、密码、`Include`、
跳板等由 tssh 自己解析；项目不导入或解密 tssh 的凭据。

## 在页面配置和测试（推荐）

源码目录首次运行先执行 `npm run build:ui`，再用
`node cli/ssh-manager.js control` 启动管理页，打开终端输出的本地链接。
已安装的旧桌面应用不会自动包含本次源码改动，测试时请使用这里启动的页面。

1. 在 **Servers → Add a server** 中将 **Connection backend** 设为 **tssh**。
2. 页面会自动调用 `tssh --list-hosts` 读取本机已有主机。在 **tssh 主机别名**
   中按别名、地址、用户或分组搜索，再点击或通过方向键和回车选择。
   选择后自动填入别名、建议名称和原配置分组，已有名称和分组不会被覆盖。
   可选填写 **tssh 可执行文件**（本机例如 `/opt/homebrew/bin/tssh`）及 **tssh 配置文件**；
   路径改变后会重新读取，也可点击旁边的刷新按钮。
   未指定可执行文件时，统一从当前 PATH、macOS Homebrew 常用目录和登录 shell 的 PATH
   查找 tssh；从 Finder 启动或由 MCP 客户端启动时也使用这一规则。显式填写的路径具有
   优先权，路径无效会报错，不会悄悄切换到另一个 tssh。
3. 点击 **Test connection**。页面会显示成功耗时或具体错误；这一步不保存服务器，
   只通过选定后端运行固定的 `echo connection-ok` 检查。
   测试已有的内置 SSH 条目时，同一登录目标才会沿用库中的凭据。
4. 点击 **Save** 保存到项目 vault。保存后可以在服务器卡片上再次点击
   **Test connection**，或进入编辑表单修改。这种方式无需另写项目 TOML / `.env`。
5. 通过卡片上的 **Files / 文件**、**Shell / 终端** 使用 SFTP 文件管理和交互终端；
   进入 **Health / 健康** 检查服务器，在 **Options / 选项 → Groups / 分组** 中执行分组命令。

批量导入时，在服务器页面选择 **导入 → tssh 已配置主机**。这与新增服务器时的主机
选择器使用同一份配置，只保存别名及分组。普通 OpenSSH 导入仍使用内置 SSH，
不会自动把已导入的条目切换成 tssh。若要修正旧条目，在 tssh 导入预览中勾选
「允许替换已有服务器」，再选择要替换的条目；默认保留已有权限和审批。
管理页面新建或批量导入的新条目默认使用「只读 + 关闭审批」，可以在保存前调整。

源码安装运行 `npm install` 会安装交互终端所需的可选依赖 `node-pty`，并准备 macOS
终端辅助程序的执行权限。如果安装时使用了 `--ignore-scripts`，需要另执行
`npm run postinstall`。POSIX 的命令、SFTP 和页面终端都通过登录终端工作，需要此依赖。
更新源码后重启管理服务；MCP 客户端也需要重启对应 MCP 服务，才能加载新增能力。

该按钮验证实际连接和远端命令执行，不会触发 MCP 的 Agent 审批，也不代表已验证
Agent 端的权限、审批或审计。页面上的终端、文件、健康检查、分组执行沿用人工管理
操作规则，不受服务器的 Agent 权限模式和审批设置限制；持有管理页 token 即具有
这些人工操作权限。MCP 命令及文件上传下载继续经过权限策略和审批。tssh 的凭据仍留在原配置中。
从 Built-in SSH 切换到 tssh 并保存，会清除该条目原先的 SSH 登录字段，防止混用。

读取列表时沿用 tssh 自己的默认配置查找规则（包括 `~/.tssh.conf`、
`~/.config/tssh/tssh.conf` 中设置的配置路径及 `Include`），指定配置文件时使用 `-F`。
只向页面提供别名、地址、用户、端口和分组，不返回 tssh 输出中的 `Args`、
密钥路径或代理命令。读取和选择不会建立 SSH 登录会话，也不会自动写入项目凭据库；
只有点击“保存”才登记所选服务器。未出现在列表中的别名仍可手动输入。

## 文件配置（可选）

先在日常终端用 `tssh my-tssh-alias` 确认可以登录，并核对、信任服务器及跳板的主机密钥。
MCP 进程没有交互认证界面，需要 SSH Agent、已配置的凭据或其他无需现场输入的认证方式。

将需要给 MCP 使用的别名登记到项目的服务器 TOML 中：

```toml
[ssh_servers.production]
backend = "tssh"
host = "my-tssh-alias"
tssh_path = "/opt/homebrew/bin/tssh"  # 可选，默认从 MCP 进程的 PATH 查找 tssh
# tssh_config_path = "~/.ssh/config" # 可选，传给 tssh -F
default_dir = "/srv/app"
group = "production"
```

用 `SSH_CONFIG_PATH=/absolute/path/to/servers.toml` 启动项目 MCP 服务即可。
这里的 `SSH_CONFIG_PATH` 指向**项目的服务器 TOML**；`tssh_config_path` 指向
**tssh 使用的 SSH 配置**，两者不是同一个文件。完整示例见
[`examples/tssh-config.example.toml`](../examples/tssh-config.example.toml)。

也支持项目原有的 `.env` 格式：

```dotenv
SSH_SERVER_PRODUCTION_BACKEND=tssh
SSH_SERVER_PRODUCTION_HOST=my-tssh-alias
SSH_SERVER_PRODUCTION_TSSH_PATH=/opt/homebrew/bin/tssh
# SSH_SERVER_PRODUCTION_TSSH_CONFIG_PATH=~/.ssh/config
SSH_SERVER_PRODUCTION_DEFAULT_DIR=/srv/app
```

可以将配置放在 `~/.ssh-manager/.env`，或通过 `SSH_ENV_PATH` 指定文件。项目工作
目录中的 `.env` 默认跳过。仅当你信任该文件时，才用
`SSH_MANAGER_TRUST_PROJECT_ENV=1` 显式启用。

每个别名单独登记，只暴露明确需要的服务器。不会自动把 tssh 的所有主机交给 MCP。
同一个项目可以同时使用 `ssh2` 和 `tssh` 服务器；没有指定后端的旧配置继续使用 `ssh2`。
不要在 `tssh` 服务器条目里填写 `user`、`port`、`password`、`key_path`、
`cert_path`、`agent_public_key_path`、`passphrase`、`proxy_jump`、`proxy_command`
或 `forward_agent = true`。这些连接设置应放在 tssh 配置中，混用会明确报错。

`mode`、允许/拒绝规则、默认目录、分组、sudo stdin 和审计继续使用项目现有规则。
审批仍由 vault 管理：可通过现有 `ssh-manager vault import --from /absolute/path/to/servers.toml`
导入条目，再在控制台设置审批。TOML / `.env` 中的 `approval` 与此前一样不生效。
也可以直接在控制台的服务器表单中维护 tssh 后端和配置路径。

## 当前能力与边界

- 支持 `ssh_execute`、sudo 命令、`ssh_upload` / `ssh_download`，以及使用命令接口的分组、监控等工具。
  `readonly` / `restricted` 条目的 MCP 下载默认写入 `~/.ssh-manager/transfers`，可用
  `TRANSFER_ROOT`（TOML 中为 `transfer_root`）指定该服务器的本地传输目录。
- 页面支持交互终端（键盘输入、调整尺寸、关闭）、SFTP 文件浏览及上传下载、目录操作、
  健康检查和分组执行；分组执行保留每台服务器的退出码，并报告失败状态。
- POSIX 命令先使用 tssh 的登录 shell，完成原配置的 Expect 自动输入，再在登录后的
  用户身份、环境和当前目录执行。例如终端会自动 `su` 到 root，MCP 命令也以 root 执行。
  登录自动化超时会拒绝执行，不会跳过 Expect 或降回 SSH 初始用户重试命令。
- POSIX 文件管理也在该登录流程之后启动原生 `sftp-server`，继承相同用户身份。
  目标服务器需要安装 OpenSSH SFTP 服务程序（PATH 或常见系统路径）；程序缺失时连接会失败，
  不会回退到初始登录用户的 SFTP 子系统。认证和跳板仍由 tssh 处理，不另行复制凭据。
- stdout 流式回传；stderr 在命令结束后回传，保留退出码、支持超时及主动关闭。
  为区分终端合并的 stdout/stderr，包装器在远端建立权限受限的临时目录保存 stdin/stderr，
  会话结束时清理。POSIX 目标需要 `stty`、`mktemp`、`base64` 和兼容 POSIX 的 shell。
- 实时输出使用上游的结束规则。命令异常、超时或 MCP 进程断开时结束记录并保留已收到的
  输出。界面上的退出码 `-1` 表示没有收到远端退出码，远端执行结果可能未知。
- 每条命令对应一个 tssh 子进程；项目连接池保存的是适配器，不代表保留了一个远端 SSH 会话。
  不发送定时 SSH 探测命令，实际认证/连通性错误在执行命令时返回。
  交互终端各自保留一个 PTY/tssh 进程，SFTP 连接按原页面连接池规则复用，空闲或关闭时释放。
- 当前使用 TCP；MCP 持久会话（`ssh_session_*`）、rsync、部署、隧道、主机密钥管理及
  `ssh_tail` 的跟随模式仍会明确拒绝；不会回退到其他 SSH 实现。页面交互终端不等于 MCP 持久会话。
- 桌面应用的「远程引擎」需要 SSH 端口转发，请选择使用内置 SSH 后端的服务器条目。
- 固定禁用配置中的 `RemoteCommand`、`LocalCommand`、端口转发和 trzsz 自动传输，
  以便只执行当前请求的命令、终端或 SFTP 操作。tssh 配置文件和它引用的本地程序仍属于可信的本机配置。
- 使用 `StrictHostKeyChecking=yes`，不自动接受新密钥；信任由 tssh 的 known_hosts
  设置决定，项目的 `SSH_MANAGER_KNOWN_HOSTS` 只适用于原有 `ssh2` 后端。
- tssh 配置每次执行时由 tssh 重新读取，修改其地址/跳板等设置会影响下一次连接。
  审批锁定项目的服务器条目，不会冻结外部 tssh 配置及其 `Include` 文件。
- POSIX 系统会清理本地 tssh 进程组及代理子进程。远端超时仍由现有的远端
  `timeout` 包装器配合处理；远端缺少超时工具时，断开 SSH 无法保证所有脱离会话的后台任务停止。

## tssh 0.1.26 兼容处理

该版本在 TCP 模式下可能把远端的非零退出状态报告为本地 `0`。适配器通过随机标识回传
远端真实退出状态，在结果及实时输出中移除协议记录；缺少记录时不会认定成功。

POSIX 命令和文件操作不再禁用 Expect，也不把登录脚本放到没有登录提示的 exec 通道。
先完成与页面终端相同的登录，然后关闭输入回显、确认就绪，再发送命令或启动 SFTP。
stdin 数据仅在就绪后传输，避免被自动登录步骤当作密码或命令读取。

标记为 Windows 的远端仍使用原先的非交互 PowerShell/子系统路径，不承诺复用自动 `su`
等 POSIX 登录行为。Windows 登录自动化及本机 ConPTY 尚未进行本次真实环境验收。

## 验证

```bash
npm run test:tssh
npm run typecheck
npm run lint
```

测试包括独立进程的参数、stdin、流式输出、退出状态协议、超时/关闭和配置往返，
以及本机安装 tssh 时的本地 SSH、页面 API 与 stdio MCP 联调：配置引用、跳板、密码认证、
主机密钥拒绝、登录后环境、默认目录、审批、权限和审计。自动化测试不连接生产服务器。
终端/文件测试复用原有 loopback SSH fixtures，覆盖 PTY 输入及尺寸、文件浏览和目录操作、
二进制及中文路径传输、断线重连、超时释放，以及 MCP 文件操作的权限和审批拒绝。
`npm run test:ui` 还包含实际 tssh 的页面操作测试（需要预先构建 UI）。

真实 tssh 联调在 POSIX 上运行；没有安装 tssh 时会明确跳过，可以用
`SSH_TEST_TSSH_PATH` 指定测试二进制。Windows 本机进程清理和 Windows 远端的
PowerShell 包装器尚未进行真实环境验收；本次未制作或验收新的桌面安装包。
