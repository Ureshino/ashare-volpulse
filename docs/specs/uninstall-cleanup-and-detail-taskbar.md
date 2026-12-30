# 应用内全量卸载清理、文档说明与 Windows 详情窗任务栏驻留

## Goal

当前应用在 Windows 上采用免安装 `.zip` 分发、在 macOS 上采用 `.dmg` 拖放分发，未提供卸载器；但 Windows 运行期间 Electron 45 原生通知激活器会自动在当前用户开始菜单写入快捷方式并在 `HKCU` 注册 COM 激活器，叠加本地 SQLite 数据库与开机自启设置，导致用户直接删除程序目录后会留存系统痕迹。同时，Windows 下打开详情浮层（含设置页）时因隐藏任务栏图标，用户切到其他窗口后难以从任务栏快速找回。

完成后，用户可在文档中清晰了解上述系统行为，并可在应用设置页或系统托盘右键菜单一键触发全量卸载清理（经二次确认后清理快捷方式、注册表残留、开机自启与本地数据目录并退出，跨 Windows / macOS 支持）；同时在 Windows 下打开详情/设置页时窗口正常驻留任务栏，收起后不再残留。

## Behavior

**应用内全量卸载清理（Windows & macOS）**
- 仅提供单一「全量清理并退出」能力，不拆分多档清理按钮，不处理历史旧版（`a-share-monitor`）残留。
- 提供两处触发入口，均进入同一套二次确认流程：
  - 详情浮层「设置」页底部的清理入口；
  - 系统托盘右键菜单中的「卸载清理…」菜单项（触发后唤起并聚焦二次确认流程）。
- 二次确认弹窗明确列出本次将要清理的具体路径与注册表项，并显式说明：
  - 不会删除程序本体目录（Windows 解压目录 / macOS `.app`），退出后手动删除即可完成彻底卸载；
  - 不会触碰用户全局同花顺凭据文件（`hithink-finance/credentials.env`）；
  - 当处于本地开发态时，显式提示当前为开发模式且将删除本机开发用数据目录。
- 用户取消确认时不做任何删除或退出操作。
- 用户确认执行后：
  - 先停止行情轮询与回放、注销全局老板键与托盘、关闭 SQLite 连接并关闭开机自启；
  - **Windows**：
    - 删除 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\A股能量看板.lnk`（仅当快捷方式确实属于本应用时删除）；
    - 删除 `HKCU\Software\Classes\CLSID\{...}` 中严格匹配本应用的 `Electron Notification Activator` 键，以及 `HKCU\Software\Classes\AppUserModelId\com.asharevolpulse.app`（若存在），并清理本应用在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的自启残留；
    - 删除当前 `userData` 目录下的 SQLite 文件（含 `-wal` / `-shm`）、软件内加密凭据（`hithink-key.enc`）及进程退出后由后台短任务清空剩余 `userData` 目录；
  - **macOS**：
    - 关闭登录自启；
    - 删除当前 `userData` 目录下的 SQLite 文件（含 `-wal` / `-shm`）、`hithink-key.enc` 及进程退出后由后台短任务清空剩余 `userData` 目录；
  - 清理触发成功后应用自动退出；若关键清理步骤失败，向用户提示具体错误信息而不是静默忽略。

**Windows 详情/设置页任务栏驻留**
- 在 Windows 下，详情浮层窗口（涵盖分时能量、复盘回放、自选股、异动事件流、设置等所有页签）打开可见时在 Windows 任务栏显示图标并支持通过任务栏点击切换/聚焦，且展示应用图标而非默认 Electron 占位图标。
- 详情浮层隐藏时（收起按钮、`Esc`、关闭按钮或老板键隐藏）不留任务栏项；再次打开时正常恢复显示。
- 紧凑悬浮窗 HUD 继续保持不占任务栏（`skipTaskbar: true`）；macOS 继续保持菜单栏驻留、不占用 Dock 图标。

**文档说明**
- 在 [README.md](../../README.md) 与 [docs/ARCHITECTURE.md](../ARCHITECTURE.md) 中补充说明：
  - Windows 下 Electron 45 原生通知激活器在触发系统通知时自动写入当前用户开始菜单快捷方式与 `HKCU\Software\Classes\CLSID\` 注册表项的行为；
  - Windows 与 macOS 的免安装彻底清理/卸载步骤及不会触碰的安全边界。

## Constraints

- 保持 Electron 进程隔离（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`），所有系统清理与预览扫描仅在主进程执行，通过类型安全 preload IPC 暴露给渲染进程。
- 所有清理操作限定在当前用户态（`HKCU` 与当前用户目录），无需管理员权限，不引入安装器或需要本地 MSVC 编译的新依赖。
- 清理 Windows 注册表与开始菜单快捷方式必须严格匹配本应用标识（`com.asharevolpulse.app` / 本应用 `.exe`），严禁误删其他 Electron 应用的激活器或快捷方式，严禁删除 `%APPDATA%\hithink-finance\credentials.env`（或 macOS 对应路径）。
- 详情页打开二次确认模态框期间抑制 `Esc` 直接收起详情窗口，仅关闭模态框。

## Out of Scope

- 新增 NSIS / MSI / Squirrel 等安装器或系统「添加或删除程序」注册项。
- 随 `.zip` 附带外部独立批处理/脚本卸载工具。
- 提供「仅清理痕迹保留数据」等分档清理选项，或兼容清理更名前旧版 `a-share-monitor` 目录。
- 自动删除程序本体 `.exe` 目录或 macOS `.app` 应用包。

## Acceptance Criteria

- 设置页与系统托盘右键菜单均可触发全量卸载清理二次确认；取消时无任何副作用，确认后准确列出并清理本应用快捷方式、注册表项、开机自启及 SQLite/`userData` 目录后自动退出。
- 自动化单测覆盖：Windows 快捷方式匹配防误删、CLSID 注册表三重匹配防误删（不触碰其他 Electron 应用）、`userData` 清理与退出后延迟删除命令构造（Windows & macOS）、全局 `credentials.env` 保护边界、开发态仍可执行但暴露开发态标记。
- 自动化单测覆盖：托盘右键菜单包含「卸载清理…」入口并正确触发回调；Windows 下详情窗口配置为在任务栏显示（`skipTaskbar: false`）且 HUD 保持 `skipTaskbar: true`，隐藏/老板键切换行为无回归。
- [README.md](../../README.md) 与 [docs/ARCHITECTURE.md](../ARCHITECTURE.md) 已准确补充 Electron 45 自动注册开始菜单/激活器行为与双端卸载清理指引。
- `npm run typecheck`、`npm run test`、`npm run build` 全部通过。
