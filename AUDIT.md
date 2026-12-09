# 代码审计 · 1.3.0

对 `index.js`（Host 半）与 `client.js`（Client 半）做的一次完整检查、修复与补强。每一行都标注了判据。

## 一、发现并修复的缺陷

| # | 位置 | 问题 | 判据 | 修复 |
| --- | --- | --- | --- | --- |
| 1 | `client.js` `apply` | 第一行 `styles.insert(CSS)` 抛 `ReferenceError`，导致后面两个 `slots.inject` 全不执行 —— 侧栏入口永远是空的 | 静态 bundle 的 Client 半拿不到 `styles` builtin（那是动态包通道）；对照 `dsh-qq-access` 从不用它 | 样式改成 React `<style>` 元素渲染，组件卸载自动移除 |
| 2 | `index.js` `writeConfig` | 写配置后调 `fiber.update()` 重启插件，重启窗口内配置服务不是 ACTIVE，第二次写入直接失败。面板连点两下必 500 | cordis `configEditor.edit` 里有 `if (fiber.state !== 2) throw` | **架构层修复**：配置以插件内存为准，写盘成功后同步内存，不再触发重启 |
| 3 | `index.js` `writeConfig` | 传 `expectedRevision`，而写完触发重启会让 revision 跳变，形成自我冲突 | `settings.write` 内部重新 `describe()` 比对 revision | 去掉 `expectedRevision`（单用户面板无并发写者） |
| 4 | `index.js` `statePayload` | 一次请求里 `listCatalog()` 与 `resolveMembers()` **各拉一遍**模型目录（44 个模型，可能走网络） | 两个函数都调 `llm.listModels` | `resolveMembers` 接受 `catalog` 参数复用；`listCatalog` 加 60 秒 TTL 缓存 + `?refresh=1` 强制刷新 |
| 5 | `index.js` `liveConfig` | 每次调用都 `ctx.settings.describe()`，而 describe 会遍历全部配置条目并重建 schema | 读代码 + 每次 `/council/state` 都能感觉到延迟 | 内存配置后彻底不再调 describe |
| 6 | `index.js` `readJson` | 请求体无上限，超大 body 会累积字符串直到进程内存耗尽 | 缺少 size guard | 上限 256 KiB，超出返回明确错误 |
| 7 | `index.js` `sameOrigin` | 缺 `Origin` 头时一律放行 —— 本机任意进程都能改配置 | 写操作应可追溯来源 | POST 必须带同源 `Origin`，GET 宽松（只读） |
| 8 | `index.js` `writeConfig` | `{...rawConfig, ...entry.value, ...current, ...patch}` 叠了四层，旧值可能覆盖新值 | 冗余且顺序敏感 | 简化为内存值 + patch 两层 |
| 9 | `client.js` `save` | `setTimeout(() => load(), 400)` 未清理，面板关闭后仍会对已卸载组件 setState | React 生命周期 | 定时器登记在 `useRef`，卸载时清除 |
| 10 | `client.js` `probeMember` | `text: body.error ? '失败' : '失败'` —— 两个分支相同 | 冗余表达式 | 去掉三元 |
| 11 | `index.js` `resolveMembers` | 显式成员被 `maxMembers` 截断（8 人上限） | 用户要求不限数量 | 显式成员全保留；`maxMembers` 只管自动组阁取样 |

## 二、按用户要求放开的上限

| 项 | 之前 | 现在 |
| --- | --- | --- |
| 显式成员数 | 8 | 不限（`maxMembers` 只影响自动组阁） |
| `concurrency` | 16 | 999 |
| `maxTokens` | 32768 | 2,000,000 |
| `timeoutMs` | 10 min | 60 min |
| `autoTimeoutMs` | 2 min | 30 min |

保留硬顶是为防手滑（例如 `concurrency: 99999999` 会把 DSH 拖死），不是业务限制。

## 三、补强

- **`/council/test`**：单成员试跑，返回真实延迟与错误原文
- **`/council/state?refresh=1`**：绕过目录缓存
- **`/council/update`** 现在返回写入后的真实 `state`（内存已同步）
- **面板**：成员序号、`↑↓` 排序、多选批量添加、刷新目录按钮、跳过名单可加可删

## 四、验证

```bash
# 离线：Host 行为（模式/命令/HTTP/安全/不限数量）
node test-council.mjs
→ ALL TESTS PASSED (5 modes + auto + fallbacks + Config + /council + panel HTTP
                     + probe/skip/routes + 成员不限)

# 离线：Client 加载与注册（不提供 styles，验证无 builtin 依赖）
node test-client-load.mjs
→ register name=sidebar.panellist id=council order=6.5
→ register name=main key=council
→ client.js 加载与注册全部通过

# 真机：连续写入不再失败
连续 10 次混合字段写入 → 成功 10 / 失败 0

# 真机：安全收紧
POST 无 Origin → 403
POST 同源 Origin → 200
```

## 五、已知残留

- **启动窗口**：`set_bundle` 刚完成后的头几秒，插件实例可能还在装载，此时写入会返回 500。稳态下不出现，前端已提示"正在生效"。
- **面板渲染**未做视觉回归（当前环境无浏览器控制工具），仅验证了注册与数据链路。
