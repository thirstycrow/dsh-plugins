# dsh-plugins

DeepSeek Harness 的本地插件仓库。每个插件一个目录，通过用户级 host 补丁
(`~/.dsh/cordis.patch.yml` 的 `- insert:` 行) 挂载——插件代码加载进 host
组合，因此每个预设的会话都有这份插件。注意工具本身**不在 host 层注册**
（host 层 tools 会话不可见），而是插件在 `agent/created` 时向每个会话
自己的 scope 注册，详见下文"工具注册的 scope 机制"。

## 目录

- `dsh-browser/` — 浏览器工具插件（browser_open/extract/click/type/press/
  screenshot/eval/close，共 8 个工具，均带可选 `instance` 参数）。基于
  Playwright 原生 launch，支持 chromium/firefox/webkit 引擎
  （`config.engine`），每会话独立驱动进程、单会话多实例。关闭后的行为
  策略由用户提示词决定，插件只做朴素报错、不重建。

## 开发与生效

1. 改插件文件（仓库是 npm 包 `@thirstycrow/dsh-plugins`，见 `package.json`）；
2. 同步到 profile：`cd ~/.dsh/profiles/web && pnpm add file:/home/jianghua/Projects/dsh-plugins`
   （file: 链接，无需发布 npm；改完插件文件即自动同步，重装一次只为首次注册）；
3. 重启 `dsh web`（驱动源码在插件加载时编译进内存，改文件后必须重启）。

挂载点 `~/.dsh/cordis.patch.yml` 用**包名**引用插件，不再写绝对路径
（loader 的 baseUrl 锚定在 profile 目录，bare specifier 从
`~/.dsh/profiles/web/node_modules` 解析）。旧绝对路径行的备份在
`~/.dsh/cordis.patch.yml.bak`。

## 新增插件

```
- insert:
    - id: <plugin-id>
      name: '@thirstycrow/dsh-plugins/<plugin-name>/<plugin-name>.mjs'
```

`package.json` 的 `exports` 需要给每个插件文件加一条映射（`files` 同理），
改完执行上面的 `pnpm add` 同步。

## 设计结论与踩坑记录（跨会话记忆）

以下是 dsh-browser 开发过程中验证过的结论。新会话接手本仓库时先读这一节，
不必重新推导。

### 工具注册的 scope 机制（为什么 host 挂载还不够）

- `ctx.tools.register` 按调用方 ctx 的 scope 分层：在 host 组合行里注册的
  工具落进**会话不可见层**——agent 的 scope 链是 agent → preset standing
  scope → 根，不含 host 层。
- 会话工具视图 = `schemas(agent)`（无参 `schemas()` 是 global 视图）。
- **正确路径**：`ctx.on('agent/created')` 钩子里向 `agent.ctx` 注册——
  与 preset 行的注册路径同款，任何预设的会话都能看到工具。动态插件的
  runner（无 scope）注册进 global 层（会话也可见），但静态 host 插件
  必须走 agent/created。
- 每 agent 独立浏览器管理器：`agentCtx.effect(() => () => mgr.cleanup())`
  保证 agent 销毁时驱动进程一并终止。

### 驱动架构

- 插件内嵌驱动源码：`RAW_DRIVER_LINES` 字符串数组按行 join，**不要用
  模板字符串**——`\n`、反斜杠会被模板转义损坏，曾导致 SyntaxError 崩溃。
- 驱动是独立 Node 进程，经 `subprocess` 服务以 `node -e` 拉起，JSON-lines
  over stdio 通信；惰性启动（首次使用才 spawn），失败时透传原始错误、
  不静默吞掉。
- 驱动自找 Playwright：从 cwd 向上爬 `node_modules/.pnpm`，匹配
  `playwright@<版本>` 条目（deepseek-harness 部署里是
  `node_modules/.pnpm/playwright@1.61.1/...`）。
- 引擎选择：`config.engine`，chromium（默认，走系统可执行文件候选 +
  `headless: !headed`）/ firefox / webkit（后两者需 `playwright install`）。
  多浏览器引擎用 `PW[ENGINE_NAME] || PW.chromium` 兜底。
- 多实例：`instances` map + `currentInstance`；`withPage(params, fn,
  allowCreate)` 统一取页。**已关闭页面只 `delete instances[id]` 并透传
  原始错误**，不重建、不重试、无提示文案——关闭后的行为是模型的事，
  插件不管。

### 其它已验证事实

- 动态 Cordis 插件（cordis_define/run）是进程级的，重启即消失；要跨重启
  持久生效必须用本仓库的静态插件 + host 补丁挂载。
- Playwright 1.61 已移除 `browser.process()`：不要做退出追踪/exit-status，
  直接用原生 launch，browser 关闭由驱动侧 `browser.close()` 处理。
- `headless: !!headed` 是反转的（历史 bug），正确写法是 `headless: !headed`。
- 插件加载自用户 home 目录，Node 向上 node_modules walk 够不到 harness
  包：插件本体和驱动都**零 import**，驱动在运行时自找 playwright。
- 驱动在 ready **之后**崩溃时，`ready.reject` 已被置空（收到 ready 消息时
  清理）；`failDriver`/`cleanup` 必须判空再 reject，否则 TypeError 造成
  unhandled rejection（现代 Node 默认直接崩掉宿主进程）且状态残留、后续
  命令永久挂起。已修复，回归测试在 manager.spec 的 crash/cleanup 用例。
- 工具默认串行执行（无 `isConcurrencySafe` 声明 → exclusive）；若要并行，
  必须先给驱动侧 `ensurePage` 加 per-instance 锁，否则同实例并发命令会
  双重 launch 泄漏浏览器进程。

### 宿主环境注意（调试插件时）

- bash 工具跑在 bwrap 沙箱里，`/tmp` 每次调用独立、不持久；写 workspace
  之外（如本仓库）需要提权审批。
- **不要用 `pkill -f` 匹配含方括号的串**：`[...]` 是字符类正则，把整个
  模式串括起来会匹配一切进程。曾因此误杀 kwin/plasmashell 导致桌面崩溃。
  杀进程用 /proc 扫描 + 精确匹配。
- 弹窗 `~/.config/kde-openrc` / `google-chromerc` 是 KConfig 误报，仅调试
  期出现；已预创建空配置文件缓解（KDE 下弹 KConfig 对话框）。

### 插件验证方法

- `node --check <file>.mjs` 验证语法。
- `node --test dsh-browser/tests/*.spec.mjs` 跑完整测试套件（零依赖，
  用 node:test）：
  - `manager.spec.mjs` 用 stub 驱动进程（不依赖 Playwright/浏览器）
    覆盖 manager 层：命令往返、驱动崩溃后自动重启且无 unhandled
    rejection、崩溃时在途命令被拒绝、subprocess 缺失报可读错误、
    abort 取消与监听器清理、cleanup 行为、engine 配置校验。
  - `driver.spec.mjs` 用插件真实内嵌驱动 + Chromium 覆盖驱动层：
    端到端冒烟、未打开实例不留空槽、失败命令不切换默认实例、
    `browser_close(instance:"")` 语义；找不到 Playwright 时自动 skip。
- 测试通过 fake host ctx + fake subprocess 黑盒加载插件模块，工具注册
  路径与 harness 完全一致（`agent/created` → `agent.ctx` → `tools.register`）。
