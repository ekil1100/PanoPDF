# PanoPDF 的 Native Shell 界面

## 技术范围

项目采用 [Native Shell 0.11.1 的 Web 后端](https://nsh.dev/docs/web)。首页、最近阅读、常驻阅读栏和页码输入由 NSH TSX 编译，使用官方 JavaScript 播放器与 WebAssembly 引擎。应用入口仍为 Electron，浏览器也能预览。当前交付是混合桌面应用，未迁到独立 Win32、AppKit 或 GTK 宿主。

这样可以保留 PDF.js 的文字层、选区复制、链接、查找、高亮和本地 Worker，同时沿用现有文件访问授权、系统菜单、窗口控制及历史记录。Solid 负责桌面窗口与 NSH 的衔接、目录和搜索侧栏、精细设置、密码框、通知及错误恢复。NSH 资源加载失败时原有欢迎页和悬浮工具栏仍可操作。

## 目录与关键代码

```text
PanoPDF/
├── shell/
│   ├── App.tsx                 NSH 入口、Home、RecentRow、Dock、PageJump、Action
│   ├── nsh.json                NSH 入口与宿主能力声明
│   └── tsconfig.json           继承 NSH 生成的 TSX 声明
├── src/
│   ├── main.tsx                桌面与浏览器入口、热更新
│   ├── app.tsx                 控制器装配、状态投影与操作分发
│   ├── nsh-shell.ts            NSH 加载、键盘与拖拽转发、卸载
│   ├── shell.css               主页和阅读模式的容器几何与配色
│   ├── app-controller.ts       打开、关闭、启动、密码、恢复、保存
│   ├── app-effects.ts          Effect 错误和资源管理
│   ├── contracts.ts            阅读状态和桌面桥接协议
│   ├── reader.ts               PDF.js 文档、选区、搜索、锚点和滚动
│   ├── reader-layout.ts        同屏页数、缩放、滚轮计算
│   ├── components/             侧栏、精细设置、回退界面、窗口控件与对话框
│   │   └── ui/                 本地 shadcn-solid 组件
│   ├── lib/                    组件工具函数
│   ├── icons.ts                图标
│   └── reader.css、style.css、ui.css
├── electron/
│   ├── main.cjs、preload.cjs    系统菜单、窗口、隔离桥接及离线协议
│   └── security.cjs、settings.cjs、startup.cjs
├── scripts/
│   ├── setup-nsh.mjs           下载并校验项目专用工具链
│   ├── build-shell.mjs         构建 NSH、提取发布清单与模块入口
│   ├── dev.mjs、prepare-electron.mjs
│   └── measure-reader.ts
├── tests/                     单元测试及 e2e/ 真实桌面和浏览器测试
├── assets/、licenses/           品牌资源与授权
├── docs/、.impeccable/         产品、设计和验证资料
├── .github/workflows/          检查与发布
├── index.html、tokens.css、components.json
├── package.json、bun.lock、tsconfig.json
├── vite.config.ts、playwright.config.ts
└── README.md、DESIGN.md、PRODUCT.md、TODO.md、AGENTS.md
```

构建时 `shell/.nsh/` 存放编译器生成的类型，`build/web/PanoPDF/` 存放带散列的模块、WASM、授权与清单。Vite 将本地资源复制到 `dist/PanoPDF/`。这些目录可重新生成。

### 从点击到页面定位

1. [NSH 主界面](../shell/App.tsx) 的 `PageJump` 独立保存输入草稿。按回车后通过 `host.post('reader.action', { action, id })` 提交操作。`id` 在跳页时是页码文本，在最近阅读中是文件标识。
2. [播放器适配器](../src/nsh-shell.ts) 用 `Effect.all` 并行读取清单和运行时，再用 `Effect.flatMap` 创建播放器、载入已链接模块。播放器在同源空白子页面内运行，卸载时停止实例并移除页面，使其窗口监听器和观察器随之释放。
3. [应用控制层](../src/app.tsx) 的 `dispatch` 验证状态、页码范围和历史标识，调用 `ReaderController`。NSH 只收到渲染所需状态，不接收文件路径、PDF 字节或密码。子页面与主页面同源，真正的文件权限边界仍位于 Electron 主进程。
4. [阅读器](../src/reader.ts) 在横向跳页时保留页边距，避免高 DPI 下相邻完整页面被误判为当前页。阅读状态通过 `player.hostEvent('reader.state', ...)` 回到 NSH，输入中的草稿不被滚动刷新覆盖。

## 交互设计

| 场景       | 操作与反馈                                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 首次打开   | 浅灰蓝背景，青绿色主按钮，显示系统快捷键。可直接拖入单个本地 PDF，拖入时整块区域变色并提示松开。                                         |
| 继续阅读   | 最近五份文档显示文件名和最后页码。选择后恢复已有位置、缩放与布局。显式打开的文件优先于上次文档。                                         |
| 连续阅读   | 深蓝色 50 像素顶栏固定常用操作。左侧打开、目录和搜索，中间翻页和页码，右侧控制缩放、布局、工具及关闭。页码回车提交，点击百分比适应高度。 |
| 精细调整   | 点击“工具”固定高级面板，Esc 收起。可输入百分比、按一至四页适配、选滚动模式或纵向每行页数。窄窗口将布局切换保留在工具内。                 |
| 搜索和目录 | 侧栏共用固定区域，切换时保留阅读器实例。点击搜索聚焦输入，关闭面板后返回阅读。                                                           |
| 关闭与恢复 | 关闭文档返回最近阅读。窗口退出前等待位置保存。错误页支持重新选择文件，密码框支持取消与重试。                                             |

### Windows 实机截图

![首页和最近阅读](nsh-home.png)

![800 像素宽窗口中的阅读栏、全文搜索和横向阅读](nsh-reader.png)

## 验证记录

2026-12-27 在 Windows 上完成 NSH 编译、两个 TypeScript 工程检查、Vite+ 检查和生产构建。完整单元测试 111 项通过，Windows 跳过符号链接替换与 FIFO 两项。Electron 和 Chrome 端到端测试 39 项通过，macOS 专属窗口控制测试跳过。HTML 预览使用本机 Chrome，测试使用合成文档和独立用户目录。

并行测试期间发生过一次 Windows 临时设置文件替换失败（EPERM）。停止手动预览后，连续三轮单独运行安全测试以及完整单元测试均通过。没有确认文件占用来源。本轮未执行 macOS、Linux 实机验证或安装包签名、发布。

## 迁移与验证

使用 Node 24 LTS（至少 24.11）、Bun 1.4.0、curl 和系统 tar。Windows 使用系统自带的 bsdtar 解压 ZIP。首次安装需联网获取依赖、Electron、NSH 和 Web 组件。NSH 的 npm 同名包与此项目无关。

```bash
bun install --frozen-lockfile
bun run setup:nsh
bun run check
bun run test
bun run build
bun run start
```

`bun run setup:nsh` 针对系统和架构选择 0.11.1 官方包，校验 SHA-256，安装到 `build/nsh-cli/`。已安装相同版本并配置 Web 组件时，可以通过 `NSH_BIN` 指定可执行文件，或直接使用 PATH 中的 `nsh`。如果 Electron 的安装包尚未下载，执行 `node node_modules/electron/install.js`。

开发用 `bun run dev`，浏览器预览用 `bun run dev:web`。修改 `shell/` 后执行 `bun run shell` 再刷新。单独运行 `nsh run shell` 缺少宿主桥接，无法打开 PDF。浏览器预览只有会话记录，系统菜单和跨启动恢复需要桌面端。

构建完成后运行 `bunx playwright install chromium` 和 `bun run test:e2e`，也可以把 `PANO_PREVIEW_CHROMIUM` 指向已有 Chrome 可执行文件。重点覆盖 NSH 按钮和页码、横纵布局、文字选择、搜索目录、加密与扫描文档、关闭重开、热更新及 Worker 释放。生成平台安装包使用 `bun run dist`。

沿用原有 `com.panopdf.reader` 应用标识、`settings.json` 格式和用户数据目录。原地升级无需转换文件，原 PDF 保持不变。切换版本前正常退出应用以写回位置。回退时可用原版本打开同一份设置。跨系统复制设置时，旧记录中的绝对路径需要在新系统重新选择。
