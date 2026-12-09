# 把 dsh-model-council 当市场插件装

```
market/
  dsh-model-council-1.1.0.tgz   包本体（pnpm pack 产物）
  index.json                    插件市场索引（format 1，DSH 自带解析器已校验）
  build.mjs                     扫描 tgz → 生成 index.json
  serve.mjs                     最小 npm registry + 索引源（未知包代理到上游）
  start-hidden.vbs              无窗口启动 serve（给启动项用）
  validate.mjs                  用 @deepseek-ai/dsh-plugin-market-index 校验索引
```

## 三步

```powershell
$node = 'C:\Users\龍帝\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = 'C:\Users\龍帝\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
cd C:\Users\龍帝\Desktop\测试专区\dsh-model-council
& $node $pnpm pack --pack-destination market          # 1) 打包
& $node market\build.mjs http://127.0.0.1:3987       # 2) 重建索引
& $node market\serve.mjs 3987                        # 3) 起索引源 + registry（常开）
```

索引源两种加法（等价）：

- 界面：**插件市场 → 索引源 → 添加** `http://127.0.0.1:3987/index.json`；
- 配置：往 `$DSH_PROFILE_DIR/cordis.patch.yml` 追加

  ```yaml
  - id: plugin-market
    name: '@deepseek-ai/dsh-plugin-market'
    config:
      indexes:
        - http://127.0.0.1:3987/index.json
  ```

  保存后 Loader 会 reconcile，`plugin_market list_indexes` 立即可见。

## 安装按钮背后就是这两行

```text
plugin_manager install_bundle
  target   = dsh-model-council@1.1.0
  registry = http://127.0.0.1:3987/
```

实测结果：`+ dsh-model-council 1.1.0`、`application: applied`、profile 的 `dependencies."dsh-model-council"` 变成 `1.1.0`（不再是 `link:`），条目 `include:model-council` 的 `moduleName` 是 `dsh-model-council`、`fiberPhase: active`。

## 为什么 serve.mjs 要代理上游

pnpm 的 `--registry` 对**整次安装**生效，profile 里其它依赖也会向这个地址要。所以本地包之外的一切都转发到 `COUNCIL_UPSTREAM_REGISTRY`（默认 `registry.npmmirror.com`）。少了这层代理，安装会以 `ERR_PNPM_FETCH_404` 失败。

## 装好之后必须做的两件加固

1. **profile 里钉 registry**（`$DSH_PROFILE_DIR/.npmrc`）：

   ```ini
   registry=http://127.0.0.1:3987/
   ```

   原因很硬：`dsh-model-council` 这个名字**在公共 registry 上已经存在**（是别人的 `0.1.0`）。没有这行，pnpm 会把名字解析到那个 0.1.0，装其它插件时也可能因版本对不上直接失败：

   ```
   ERR_PNPM_NO_MATCHING_VERSION: No matching version found for dsh-model-council@1.1.0
   The latest release of dsh-model-council is "0.1.0".
   ```

   加了这行之后 `pnpm view dsh-model-council version` → `1.1.0`（走本地代理），profile 内所有 pnpm 操作都自洽。

2. **让 serve 常开**：`market/start-hidden.vbs` + 启动项快捷方式（用户级，不需要管理员）：

   ```
   %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\council-market.lnk
   ```

   （`schtasks /sc onlogon` 需要管理员，被拒；启动项不需要。）

## 已知副作用与事故记录

- **lockfile 改写**：带 `--registry` 安装会把 `pnpm-lock.yaml` 里各条 `resolution` 的 `tarball:` 改写成代理上游地址。恢复办法：把 `, tarball: https://registry.npmmirror.com/...` 从 `resolution: {…}` 里删掉（本仓库留了备份 `pnpm-lock.yaml.bak-registryinstall-*`）。
- **移除 link 安装会清空源目录**（实测 2026-12-09 06:17）：从目录 `link:` 安装后执行 `remove_bundle`，`C:\…\dsh-model-council` 被清空（只剩空目录）。根因未确证（plugin_manager 只调 `pnpm remove`）。已从 `$DSH_PROFILE_DIR/node_modules/dsh-model-council` 完整还原。**结论**：源目录不要直接 link 装再 remove，或先备份/入 git。

## 回滚

```powershell
# 退回本地目录安装（profile 不再依赖本地 registry）
plugin_manager remove_bundle  dsh-model-council
plugin_manager install_bundle target=C:\Users\龍帝\Desktop\测试专区\dsh-model-council
```

再把 `$DSH_PROFILE_DIR/.npmrc` 与启动项里的 `council-market.lnk` 删掉即可。

## 换成正式发布

- **npm**：发布一个不撞名的包（或改包名），索引里去掉 `source.registry`，安装目标不变。
- **git**：索引里改用 `{"type":"git","url":"https://…","commit":"<40 位 sha>","path":"dsh-model-council"}`，安装 spec 变成 `git+https://…#<sha>&path:/dsh-model-council`，profile 完全不依赖本地服务。
