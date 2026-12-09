<p align="center">
  <img src="./docs/banner.svg" alt="多模型协同" width="100%">
</p>

# 多模型协同

> 在一次对话里同时问好几个模型，再把它们的回答折回同一处 —— 并行、投票、辩论、接力、路由，五种协同方式随时切换。

[![版本](https://img.shields.io/badge/版本-1.3.4-blue)](https://github.com/)
[![许可](https://img.shields.io/badge/许可-MIT-green)](./LICENSE)
[![依赖](https://img.shields.io/badge/运行时依赖-零-成功)](#为什么是零依赖)
[![平台](https://img.shields.io/badge/平台-DSH%200.2-6c8cff)](#环境要求)

---

## 这是什么

一个 DeepSeek Harness（DSH）插件。装上之后，左侧栏多出一个「多模型协同」面板，可以：

- 把同一个问题**同时发给多个模型**，各自作答，结果一起回到当前会话
- 按需切换 **投票聚合 / 两轮辩论 / 串行接力 / 规则路由**
- 在面板里增删成员、调顺序、逐个测速 —— **成员数量不设上限**
- 每轮对话由你决定要不要自动召集，也可以只在需要时用工具或命令触发

它不改你的会话历史，不占用额外账号，用的是你 DSH 里**已经配好的 provider 和模型**。

---

## 为什么需要它

单个模型的回答，对不对你只能凭感觉。而多问几个的成本，以前是「开五个窗口、来回粘贴、自己比对」。

这个插件把那五步压成一步：一次调用、五份原文、并列摆出来。谁自信地错了、谁漏了前提、谁的回答在分歧点上孤立，一眼看得出来。

反过来，任务简单时也不该付多模型的代价 —— 所以有 `router` 只走一个模型，和 `pipeline` 分阶段接力。

---

## 五种协同方式

| 模式 | 运行机制 | 调用次数 | 适合 |
| --- | --- | --- | --- |
| **并行征询** `parallel`（默认） | 同一问题分发给所有成员，各自独立作答，原文全部返回 | N 次（并发） | 要多视角参考、交叉验证，但不需要统一结论 |
| **投票聚合** `vote` | 各自作答后先投票，再就分歧点给出最终结论 | N 次（并发，输出截短） | 关心「哪个说法更可靠」，想省去自己比对 |
| **两轮辩论** `debate` | 第一轮各自答；第二轮把别人的答案发回去，让每人挑错并修正 | 2N 次 | 题目有坑、答案容易自信地错，需要互相攻击 |
| **串行接力** `pipeline` | 前一个成员的输出作为后一个的输入，逐步传递 | N 次（串行） | 任务天然分阶段，后一步依赖前一步的产物 |
| **规则路由** `router` | 按正则规则只选一个模型作答 | 1 次 | 模型成本差异大，或问题类型明确、只需一个 |

> 成本从低到高：`router` < `parallel` ≈ `vote` < `pipeline` < `debate`

---

## 安装

### 环境要求

- DSH **0.2** 内核（桌面版或 Web 版都可以，只要能打开「插件」页）
- 不需要 Node 环境、不需要 `npm install`、不需要本地服务或账号

### 三步装上

1. **解压到固定目录**（不要放 `%TEMP%` 或临时文件夹 —— 目录安装是引用关系，源目录被清掉插件就没了）：

   ```bash
   mkdir -p ~/.dsh/local-plugins
   tar -xzf 多模型协同插件.zip -C ~/.dsh/local-plugins
   ```

   Windows PowerShell：

   ```powershell
   $dir = "$HOME\.dsh\local-plugins"
   New-Item -ItemType Directory -Force $dir | Out-Null
   Expand-Archive .\多模型协同插件.zip -DestinationPath $dir
   ```

2. DSH → **插件** → **添加插件** → 选中解压出来的 `多模型协同插件` 目录。

3. **刷新页面（Ctrl+R）**。左侧栏「插件市场」和「QQ 接入」之间会出现 **多模型协同**。

面板标题右边有版本号，例如 `v1.3.4`。**看不到或版本号不对，说明页面还是旧前端，再刷新一次。**

### 命令行安装

```bash
# 从本地目录
plugin_manager install_bundle target=<解压目录>

# 从 npm（发布后）
plugin_manager install_bundle target=dsh-multi-model-council@1.3.4
```

---

## 使用

### 面板

点左侧栏图标打开。五个区块：

| 区块 | 能做什么 |
| --- | --- |
| 头部 | 自动协同开关 —— 决定每轮对话是否自动召集 |
| 协同模式 | 五段式切换，下方一句话说明当前模式行为 |
| 参与模型 | 行式列表：模型名 + provider 徽章 + 状态点；`测` 跑一次显示真实延迟；`↑ ↓` 调接力顺序；`×` 移除；`添加模型` 支持搜索与**多选批量添加** |
| 高级设置 | 成员上限（只影响自动组阁）、并发、输出上限、工具超时、自动超时、跳过名单、路由规则、排除主模型 |
| 底部 | 保存结果提示 |

**成员数量不设上限** —— 想加多少加多少，也可以随时删减。`maxMembers` 只在你没指定成员、需要插件自动组阁时决定取几个。

### 状态标签

| 标签 | 含义 | 怎么办 |
| --- | --- | --- |
| `1.2s` | 正常，这是响应耗时 | 无需处理 |
| **限流** | 该模型在供应商侧额度冷却 | 换一个成员，或等冷却结束 |
| **超时** | 响应太慢 | 高级设置里调大「工具超时」 |
| **未授权** | 模型的 key / 额度有问题 | 检查 DSH 里的 provider 配置 |
| **模型不存在** | 名字写错或已下架 | 点「刷新目录」重新拉列表 |

### 命令

```text
/council                       # 当前模式、成员、开关、超时
/council models                # 列出可用 provider:model（· 标记已在名单）
/council add agent:glm-5.4     # 加成员
/council remove agent:hy4std   # 删成员
/council test agent:glm-5.4    # 试跑一次，看是否可用 + 延迟
/council mode debate           # 切模式
/council auto off              # 关自动协同（工具仍可用）
/council skip agent:hy4std     # 加入跳过名单
/council unskip agent:hy4std   # 移出跳过名单
/council set concurrency=8     # 改数值项
/council reset                 # 清空成员，恢复自动组阁
```

### 工具

模型自己也可以调用：

```
council(question: string, mode?: string, members?: string[])
```

---

## 配置项

全部可以在面板或「设置」页里改，不用重启 DSH。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `parallel` | 协同模式 |
| `members` | `[]` | 参与成员，格式 `provider:model`；留空则由插件自动组阁 |
| `maxMembers` | `3` | **仅自动组阁时**取几个；手写的成员不受它限制 |
| `skip` | `[]` | 排除名单，优先级高于 `members` |
| `routes` | `[]` | 路由规则，形如 `报错\|异常=>agent:glm-5.4` |
| `auto` | `each-turn` | `each-turn` 每轮自动召集 / `off` 关闭 |
| `concurrency` | `3` | 同时发出多少请求，上限 999 |
| `maxTokens` | `800` | 每个成员单次输出上限 |
| `timeoutMs` | `120000` | 工具调用超时 |
| `autoTimeoutMs` | `30000` | 自动协同超时（不拖慢你的回合） |
| `excludeHostModel` | `true` | 自动模式下排除当前会话正在用的模型 |

---

## 为什么是零依赖

插件只 `import` 了 `node:crypto` 和包内自带的 `schema.js`。

`schema.js` 是一个 6 KB 的小实现，用来满足 DSH 加载器对配置声明的三处契约：`~standard.validate`（cordis 解析配置）、`Symbol.for('schemastery')` 标记（宿主识别原生 schema）、`toJSON()`（设置页投影表单）。这样安装时不需要拉任何第三方包，解压即可运行。

---

## 常见问题

**左栏看不到入口？**
刷新页面。仍然没有，去「插件」页确认这一行是启用状态。

**面板能打开，但五个成员全红？**
看标签。如果是「限流」，那是供应商侧的问题 —— 点「全部试跑」串行测一遍（不会自己把配额打满），能用的会显示秒数。

**改了配置没立刻生效？**
面板写入后立即生效；通过「设置」页改动时 DSH 会重载这个插件，稍等一两秒。

**会不会改我的会话历史？**
不会。协同结果作为一条附加消息注入当前回合，不改写你已有的对话。

---

## 开发

```bash
# 目录结构
dsh-model-council/
├── index.js           # Host 半：路由、命令、工具、自动协同
├── client.js          # Client 半：侧栏入口与面板
├── schema.js          # 零依赖配置 schema
├── cordis.patch.yml   # 插件行声明
├── docs/              # 详细说明
├── AUDIT.md           # 代码审计记录
├── INSTALL.md         # 安装说明
└── PUBLISH.md         # 发布到插件市场

# 打包
pnpm pack --pack-destination dist

# 装本地改动
plugin_manager install_bundle target=<项目目录>
```

### 三个必须知道的约束

1. **静态 bundle 的 Client 半没有 `styles` builtin** —— 样式要作为 React 元素渲染（`<style>`），不能调 `styles.insert`，否则整个 `apply` 抛错、入口不注册。
2. **写配置不要传 `expectedRevision`** —— 写完会触发重载，revision 必跳，传了就自我冲突。
3. **`immediately: true` 的模块只在页面启动时加载**，新装插件要刷新页面才会出现入口。

---

## 许可

[MIT](./LICENSE)
