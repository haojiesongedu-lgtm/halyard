# Halyard

本地单人开发工作台：在同一个窗口里管理 Git worktree、开真实终端、记录任务，并把任务手动交接给本机已有的编码代理。

首版只做本地：不联网、不做云同步、不做多人协作、不做远端执行、不做自动化流水线。应用不会自动启动任何代理，交接必须由你确认后才会发生；确认之后应用只启动代理，不会往终端里写任何内容。

唯一的联网行为是更新检查：它匿名请求公开仓库 `haojiesongedu-lgtm/halyard` 的 Release 元数据，不需要安装或登录 `gh`，也不读取、发送或保存任何 token。

## 功能

- **Git worktree**：打开一个已有仓库，列出它的全部 worktree（路径、分支、状态），可以新建一个绑定到新分支的隔离工作区。分支重名、目录不是仓库、创建失败都会给出明确的中文提示。
- **终端**：每个工作区可以开真实的伪终端（PTY），支持输入输出、随窗口缩放；关闭标签会杀掉进程并清掉后台任务。
- **任务与交接**：记录标题、说明、目标工作区、状态；可以从任务直接打开对应工作区的终端；确认后只在这个工作区的终端里启动本机代理，任务文本由你自己粘贴并回车提交。任务和交接记录保存在本机。
- **重启恢复**：重启后恢复项目、工作区、任务和交接记录；重启前开着的终端会显示为「已退出」，不会假装还在运行。

## 交接是手动提交

应用不会向代理终端写入任何内容：没有定时器，也没有「把任务文本写进终端」的按钮或通道。

1. 在任务详情里点「交接给代理」，弹层里会显示这次要交给代理的任务文本。
2. 任务文本可以选中复制，弹层里也有「复制任务文本」按钮；代理启动后，代理终端上方同样有一个「复制任务文本」按钮。
3. 点「确认启动代理」后，应用只启动代理，然后什么都不做。等代理就绪后，你自己粘贴任务文本并回车提交。

交接记录只写应用能观测到的状态：**已启动**、**已退出**、**启动失败**。应用看不到你有没有真的提交任务文本，所以不会记录「已提交」这类状态；代理提前退出时如实显示已退出，重启后也会按会话的真实状态校正交接记录。

## 运行

需要 Node.js 20 以上，以及系统里的 `git`。

如果 `node` 不在 PATH 里：这份目录里已经有一份下载好的 Node v24.24.0（`.toolchain/node`，没有纳入版本库），先执行 `export PATH="$PWD/.toolchain/node/bin:$PATH"` 再运行下面的命令；也可以自己安装 Node 20 以上。

```sh
npm install     # 会把 xterm 复制到 src/renderer/vendor，并为 Electron 重建 node-pty
npm start       # 直接从源码启动
```

`npm install` 的后置步骤失败不会中断安装；如果 node-pty 没有按 Electron 的 ABI 重建，终端会启动失败，此时重新执行一次 `npm install`（或 `npx electron-rebuild -f -w node-pty`）。

## 构建 macOS 应用

```sh
npm run build
open "build/Halyard-darwin-arm64/Halyard.app"
```

`--arch=x64` 可以打 Intel 版本（`node scripts/build.js --arch=x64`）。应用图标由 `scripts/make-icon.js` 现场生成，不依赖外部素材。

`npm run build` 只打包，**不做签名，也不做公证**，脚本里没有任何密钥。

## 签名与发布资产

签名和公证在打包之后单独做，命令可以重复执行：

```sh
npm run build
codesign --force --deep --options runtime --timestamp \
  --sign "Developer ID Application: <你的名字> (<TEAMID>)" \
  "build/Halyard-darwin-arm64/Halyard.app"
codesign --verify --deep --strict --verbose=2 "build/Halyard-darwin-arm64/Halyard.app"
xcrun notarytool submit "build/Halyard-darwin-arm64/Halyard.app" --wait \
  --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID"
xcrun stapler staple "build/Halyard-darwin-arm64/Halyard.app"
node scripts/release-assets.js
```

`node scripts/release-assets.js` 生成两份需要上传到 Release 的资产（`dist/` 目录，不进版本库）。0.1.2 的两份资产名是：

- `Halyard-0.1.2-mac-arm64.zip` — 用 `/usr/bin/ditto -c -k --sequesterRsrc --keepParent` 压缩的 `.app`
- `latest-mac.yml` — electron-updater 读取的清单（版本、文件名、sha512、大小、发布日期）

签名与公证要用到的**真实**环境变量名（按你实际使用的工具而定，仓库里不保存任何值）：

| 变量 | 用途 |
|---|---|
| `APPLE_ID` | 公证用的 Apple 账号 |
| `APPLE_APP_SPECIFIC_PASSWORD` | 该账号的 App 专用密码 |
| `APPLE_TEAM_ID` | 开发者团队 ID |
| `APPLE_API_KEY` / `APPLE_API_KEY_ID` / `APPLE_API_ISSUER` | 改用 App Store Connect API Key 公证时使用 |
| `CSC_LINK` / `CSC_KEY_PASSWORD` | 用 electron-builder 做签名时的身份文件与私钥密码 |
| `GH_TOKEN` / `GITHUB_TOKEN` | 只在你手动上传 Release 资产时使用；**应用自身从不读取它们** |

### 签名打包需要什么

签名、公证、发布三步各自的前置条件（现状是本机核查结果，2026-12-11）：

| 前置条件 | 现状 | 还缺什么 |
|---|---|---|
| Developer ID Application 签名身份 | `security find-identity -v -p codesigning` → `0 valid identities found` | 一个有效的 **Developer ID Application** 证书（需要付费的 Apple Developer Program 账号），装进登录钥匙串并解锁 |
| 公证凭据 | `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`、`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`、`CSC_LINK`、`CSC_KEY_PASSWORD` 全部未设置 | 上面任选一套：Apple ID + App 专用密码 + Team ID，或者 App Store Connect API Key（`.p8` 文件、Key ID、Issuer ID） |
| 公证与装订工具 | `xcrun notarytool`、`xcrun stapler` 都在 `/Library/Developer/CommandLineTools` 里可用 | 不缺工具；`notarytool submit` 仍然需要上面的凭据 |
| 完整 Xcode | 只装了 Command Line Tools | 用 `notarytool` 公证不需要完整 Xcode；只有需要 `altool` 或 Xcode 专属工具时才要装 |
| 发布 | 仓库 `haojiesongedu-lgtm/halyard` 已是公开仓库，v0.1.1 已发布 | 上传 0.1.2 的两份资产并发布 Release 需要有写权限的账号；这一步只能人工做，应用不会代劳 |

没有签名身份时，`npm run build` 产出的应用是未签名的：门控不会放行，只提供「在 GitHub 下载」和「打开发布页」。

## 更新检查

- **版本号来源**：界面显示的版本和更新检查用的是同一个值（`package.json` 的 `version`，运行时取 `app.getVersion()`）。
- **检查时机**：打包产物启动约 10 秒后自动检查一次，之后每 6 小时检查一次。侧栏底部的「检查更新」随时可以手动检查；手动检查一定有可见反馈。
- **从源码运行**：默认不做后台联网检查（手动检查仍然可用）。`HALYARD_UPDATE_CHECK=0` 可以关掉打包产物的自动检查。
- **检查方式**：匿名 HTTPS 请求固定地址 `https://api.github.com/repos/haojiesongedu-lgtm/halyard/releases?per_page=30`。主机和路径只来自内置常量，不来自任何输入或配置；**不需要安装或登录 `gh`，不读取 `GH_TOKEN` / `GITHUB_TOKEN` / 钥匙串，请求头里没有 `Authorization`**。请求头只有 `Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`、`User-Agent: Halyard/<版本>`；不跟随重定向。
- **超时与上限**：空闲 10 秒、总 15 秒超时，超时会中止请求并提示「超时」；响应体上限 8 MB，超限按失败处理。
- **匿名限流**：GitHub 匿名接口按 IP 每小时 60 次。额度用完时（403/429 且 `x-ratelimit-remaining: 0`，或正文提到 rate limit）状态是「限流」，提示里会用 `x-ratelimit-reset` 换算成本地时间写明几点之后可以重试。
- **状态**：检查中、已是最新、发现新版本、仓库还没有发布、检查失败（网络、超时、HTTP 状态码）、限流、没有访问权限（404：仓库不存在或已不是公开的）。失败、限流和无权限都会在侧栏底部如实显示，不会静默。
- **版本比较**：去掉前缀 `v` 的语义化版本比较，`0.1.10 > 0.1.9`；相同即最新，更旧的不提示；草稿和预发布不参与「最新」。
- **有新版本时**：窗口顶部出现一条非侵入的提示条，给出版本号、更新说明、发布日期和操作按钮；点「稍后」收起后，侧栏状态仍然如实显示有新版本。

## 安装门控

只有当前运行的是**通过 codesign 校验、不是 ad-hoc、带团队标识、并且签名链里有 `Authority=Developer ID Application: …`** 的 macOS 应用时，才允许走 Electron 受信任的更新机制下载并安装。探测用的是真实的 `codesign --verify --deep --strict` 加 `codesign -dv --verbose=4`（探测结果可以注入，只用于测试）。任何一条不满足都退回 GitHub 下载入口。

| 探测结果 | 行为 |
|---|---|
| 通过 codesign 校验、非 ad-hoc、有 `TeamIdentifier`、签名链里有 Developer ID Application | 提示条给「下载更新」；下载只在你点击时开始；安装和重启需要你再次确认 |
| 未签名、ad-hoc、校验失败、没有团队标识、不是 Developer ID 签名（例如 Apple Development 证书）、探测本身失败、从源码运行 | 绝不下载、绝不替换应用、绝不调用安装或重启；只给「在 GitHub 下载」和「打开发布页」 |
| 已签名但更新器不可用 | 退回「在 GitHub 下载」 |

- 签名包的自动下载用公开的 GitHub provider：feed 固定为 `{ provider: 'github', owner, repo }`，不带 `private`、不带 `token`，创建时显式 `setFeedURL`，不依赖 `app-update.yml`。electron-updater 6.8.11 在这种配置下不会去读环境变量里的 token，也不需要任何凭据。
- 打开外部链接前会校验：必须是 `https`，且主机是 `github.com`，否则拒绝打开。
- 安装确认弹层会列出将被结束的运行中终端会话；取消就什么都不做。
- 来自更新器的错误文本在显示前先脱敏（去掉 URL 里的 userinfo 和查询串、去掉 GitHub 凭据形式的串）；更新器日志整体静音，不写磁盘。
- **任何情况下都不会静默替换未签名的应用。**

### 有签名之后还要重新验证什么

这台机器没有 Developer ID，签名路径只做过注入测试，下面这些必须在真实签名产物上再跑一遍：

1. 门控给出的是「下载更新」而不是「在 GitHub 下载」：`codesign --verify --deep --strict` 通过、`Signature` 不是 adhoc、有 `TeamIdentifier`、并且 `codesign -dv --verbose=4` 的签名链里有 `Authority=Developer ID Application: …`。签名后要重新签**整个 `.app`**（只签可执行文件不够），并确认 `codesign --verify --deep --strict` 通过；公证之后再用 `spctl --assess --type execute -vv` 复核。`codesign --verify --deep --strict` 不通过的产物，门控一律不放行。
2. electron-updater 能匿名从公开仓库读到 `latest-mac.yml` 并下载 zip（资产齐全、无需任何凭据）。
3. 下载进度显示正确；安装确认弹层在有运行中终端时会列出这些会话；确认后能完成安装并重启。
4. 重启后原有的恢复逻辑仍然正常（项目、工作区、任务、交接记录、已退出的终端）。
5. 回归：未签名构建仍然只给 GitHub 下载入口，绝不下载或替换。

## 测试

```sh
npm test                     # 单元测试（node --test，默认完全离线）
npm run test:e2e             # 端到端：真实 Electron 窗口走完整流程并截图到 screenshots/
npm run test:online          # 匿名真实探测：真的请求公开仓库，确认 releases API、zip 资产、latest-mac.yml 匿名可取
HALYARD_E2E_APP="$PWD/build/Halyard-darwin-arm64/Halyard.app/Contents/MacOS/Halyard" npm run test:e2e   # 同一套流程跑在打包产物上
```

端到端脚本用系统临时目录里的临时 Git 仓库和一个假代理命令，不会碰你的真实仓库。第一个阶段验证交接的三种情况：确认启动后等待 3 秒终端里也没有任务文本和回车、用户自己把任务文本粘贴进终端后代理能收到、代理启动后提前退出时记录为已退出。第二个阶段通过 `HALYARD_NO_PATH_FALLBACK=1` 和一个干净的 `PATH` 模拟「本机没有可用代理」。第三个阶段用一个启动后立刻退出的假代理验证「如实记录已退出」。第四个阶段验证更新检查与安装门控。第五个阶段是真实启动路径回归：不设 `HALYARD_E2E`、不注入模拟传输，只用 `HALYARD_UPDATE_CHECK=0` 关掉打包产物的自动检查，断言主窗口能开出来、更新模块用的是匿名传输且停在空闲、安装门控是手动下载、主进程没有报错——只走注入分支的端到端发现不了启动期的崩溃。

更新阶段通过注入模拟传输运行：`HALYARD_E2E=1` 加 `HALYARD_UPDATE_FIXTURE=<json 文件>` 让应用改用模拟传输，`HALYARD_UPDATE_FIXTURE_LOG=<文件>` 记录每次调用，`HALYARD_UPDATE_CHECK=0` 关掉自动检查以保证结果可复现。fixture 除了 Release 列表，还能表达 HTTP 失败形态（404、403 + 限流响应头、500）和请求阶段错误（超时、网络错误）。脚本还放了两重保险：

- `PATH` 最前面有一个假的 `gh`，一旦被调用就会留下标记文件；结束时断言它不存在。
- 源码模式通过命令行 `--require test/e2e/no-network.js`（必须放在应用路径之前，放在后面或用 `-r` 都不会进主进程）注入联网守卫，把主进程里每一次 `http`/`https` 请求记进 `HALYARD_E2E_NET_LOG`。守卫加载时会先写一行 `guard-loaded`，端到端每次启动后都断言这行出现，统计请求时忽略它；注入失败会直接判失败，不会让「没有记录到请求」变成空断言。

打包模式注入不了守卫（Playwright 的启动器会删掉 `NODE_OPTIONS`，打包应用也不支持 `--require`），所以打包模式的步骤不声称有守卫，不联网由 fixture 调用日志和 `state.update.source === 'fixture'` 证明。

`npm run test:online` 不属于默认的 `npm test`：它会真的发起匿名请求（消耗 GitHub 匿名额度），并且断言最新正式版、zip 资产和 `latest-mac.yml` 都能匿名取到，同时打印限流响应头。它不使用 `gh`，也不发送任何 token。

## 代理探测

启动时会在 `PATH` 里查找 `claude`、`codex`、`qoderclicn`、`opencode`、`aider`、`gemini`，并用 `--version` 读版本号。从 Finder 或 Dock 启动时进程 `PATH` 很短，所以会额外补上 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；设置 `HALYARD_NO_PATH_FALLBACK=1` 可以关掉这个补充。

## 数据

项目、工作区索引、任务、交接记录和会话状态写在应用数据目录的 `workbench.json` 里（macOS 上是 `~/Library/Application Support/Halyard/workbench.json`），写入时先写临时文件再改名；文件损坏时会备份成 `workbench.json.bak` 并从空状态开始。
