# dsh-plugins

DeepSeek Harness 的本地插件仓库。每个插件一个目录，通过用户级 host 补丁
(`~/.dsh/cordis.patch.yml` 的 `- insert:` 行) 挂载到所有会话。

## 目录

- `dsh-browser/` — 浏览器工具插件（browser_open/extract/click/type/press/
  screenshot/eval/close）。基于 Playwright 原生 launch，支持
  chromium/firefox/webkit 引擎（`config.engine`），每会话独立驱动、
  支持多实例（`instance` 参数）。关闭后的行为策略由用户提示词决定，
  插件只做朴素报错、不重建。

## 开发与生效

1. 改插件文件；
2. 重启 `dsh web`（驱动源码在插件加载时编译进内存，改文件后必须重启）；
3. 挂载点在 `~/.dsh/cordis.patch.yml`，新增插件也在那里加一行 `- insert:`。

## 新增插件

```
- insert:
    - id: <plugin-id>
      name: /home/jianghua/Projects/dsh-plugins/<plugin-name>/<plugin-name>.mjs
```
