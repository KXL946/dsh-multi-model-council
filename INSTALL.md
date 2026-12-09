# 安装 · dsh-multi-model-council

在 DSH（DeepSeek Harness）里让多个模型协同处理同一个议题：并行征询、投票、两轮辩论、串行接力或规则路由，结果折回同一条会话。

- 需要 DSH **0.2 内核**（桌面版或 Web 版都可以，只要能打开「插件」页）
- **零运行时依赖**：只 import `node:crypto` 和包内自带的 `schema.js`，不需要 `pnpm install`
- 不需要任何本地服务、私有 registry、账号或 API Key（模型用的是你 DSH 里已配好的 provider）

---

## 方式 A：拖目录（最简单）

1. 解压到**一个不会被系统清理的固定目录**：

   ```bash
   mkdir -p ~/.dsh/local-plugins/dsh-multi-model-council
   tar -xzf dsh-multi-model-council-1.1.3.tgz -C ~/.dsh/local-plugins/dsh-multi-model-council --strip-components=1
   ```

   Windows PowerShell：

   ```powershell
   $dir = "$HOME\.dsh\local-plugins\dsh-multi-model-council"
   New-Item -ItemType Directory -Force $dir | Out-Null
   tar -xzf .\dsh-multi-model-council-1.1.3.tgz -C $dir --strip-components=1
   ```

   > **别解压到 `%TEMP%` / `/tmp`。** 目录安装是 `link:` 引用，源目录被清理后插件就没了，DSH 重载时直接报找不到模块。

2. 打开 DSH → **插件** → **添加插件** → 选中刚解压的目录。
3. 装好后**刷新页面**：左侧栏在「插件市场」和「QQ 接入」之间多一行 **多模型协同**。

## 方式 B：命令行

```text
plugin_manager  install_bundle  target=<解压后的 package 目录绝对路径>
```

（只在你有 `plugin_manager` 工具、或 DSH 提供 CLI 时可用；效果与方式 A 相同。）

## 方式 C：已发布到 npm 时

```text
plugin_manager  install_bundle  target=dsh-multi-model-council@1.1.3
```

需要 DSH 所在机器能访问 npm registry。

---

## 装完怎么用

**1. 左侧栏面板**（推荐）

点「多模型协同」：

- 模式：并行征询 / 投票聚合 / 两轮辩论 / 串行接力 / 规则路由
- 自动协同：每轮自动召集 或 关闭（只留工具）
- 成员：下拉选模型 → 添加；每个成员后面 `×` 直接删；「清空」回退到自动组阁
- 「本会话实际生效」告诉你插件真正会调用哪几个模型

**2. 输入框命令**

```text
/council                    当前配置
/council models             可用模型清单
/council add agent:glm-5.4  加一个成员
/council remove agent:hy4std
/council mode debate        切模式
/council auto off           关掉自动协同
/council set maxMembers=2
/council reset              清空成员
```

**3. 设置页**：「设置 → 插件 → 多模型协同」，所有字段（含 `members` / `skip` / `routes`）都能在这里改。

**4. 让模型自己召集**：模型可调用 `council` 工具，参数 `mode` 可临时覆盖配置。工具名固定为 `council`，不会跟其它插件冲突（各插件注册在各自作用域）。

---

## 卸载

**插件** 页里卸载，或：

```text
plugin_manager  remove_bundle  dsh-multi-model-council
```

面板、命令、工具会一起消失，会话行为恢复原样。你的配置（成员名单等）留在 profile 里，重装后还在。

---

## 出问题先查这三条

| 现象 | 原因 / 处理 |
| --- | --- |
| 左侧栏没有「多模型协同」 | 装完没刷新页面；或客户端模块没加载 —— 打开浏览器控制台看有没有 `slot entry crashed`，把报错贴出来 |
| 面板里「可选模型」是 0 个 | DSH 还没配任何模型路由：先到 **设置 → 模型** 里添加 provider |
| 命令列表里没有 `/council` | 插件未启用（插件页看那一行是否 enabled / active） |

---

## 兼容与边界

- 每轮自动协同 = 每位成员各一次模型请求（辩论翻倍、接力串行更慢），并等最慢的成员（自动模式默认 30 秒上限）。
- 成员只看到问题原文，看不到会话历史、工具输出和附件。
- 成员的输出是别的模型的结果，不是已核实的事实，也不算用户原话。
- 想彻底停掉额外请求：插件页禁用，或面板里把「自动协同」设为关闭（工具仍可用）。

---

## 给发布者：打成这个包

```bash
pnpm pack --pack-destination dist     # 产物：dist/dsh-multi-model-council-1.0.0.tgz
```

发布到 npm（需要 npm 账号，包名 `dsh-multi-model-council` 已确认未被占用）：

```bash
npm publish --access public
```

发布后方式 C 就可用；在此之前，方式 A/B 足够任何人装。
