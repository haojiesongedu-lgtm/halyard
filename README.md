# Halyard

本地单人开发工作台：在同一个窗口里管理 Git worktree、开真实终端、记录任务，并把任务手动交接给本机已有的编码代理。

首版只做本地：不联网、不做云同步、不做多人协作、不做远端执行、不做自动化流水线。应用不会自动启动任何代理，交接必须由你确认后才会发生；确认之后应用只启动代理，不会往终端里写任何内容。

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

## 测试

```sh
npm test                     # 单元测试（node --test）
npm run test:e2e             # 端到端：真实 Electron 窗口走完整流程并截图到 screenshots/
HALYARD_E2E_APP="$PWD/build/Halyard-darwin-arm64/Halyard.app/Contents/MacOS/Halyard" npm run test:e2e   # 同一套流程跑在打包产物上
```

端到端脚本用系统临时目录里的临时 Git 仓库和一个假代理命令，不会碰你的真实仓库。第一个阶段验证交接的三种情况：确认启动后等待 3 秒终端里也没有任务文本和回车、用户自己把任务文本粘贴进终端后代理能收到、代理启动后提前退出时记录为已退出。第二个阶段通过 `HALYARD_NO_PATH_FALLBACK=1` 和一个干净的 `PATH` 模拟「本机没有可用代理」。第三个阶段用一个启动后立刻退出的假代理验证「如实记录已退出」。

## 代理探测

启动时会在 `PATH` 里查找 `claude`、`codex`、`qoderclicn`、`opencode`、`aider`、`gemini`，并用 `--version` 读版本号。从 Finder 或 Dock 启动时进程 `PATH` 很短，所以会额外补上 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；设置 `HALYARD_NO_PATH_FALLBACK=1` 可以关掉这个补充。

## 数据

项目、工作区索引、任务、交接记录和会话状态写在应用数据目录的 `workbench.json` 里（macOS 上是 `~/Library/Application Support/Halyard/workbench.json`），写入时先写临时文件再改名；文件损坏时会备份成 `workbench.json.bak` 并从空状态开始。
