# 发到插件市场，让别人从市场安装

DSH 的「插件市场」是一个 **索引源（index source）** 列表：每个源是一个 format-1 JSON，里面写着包名、版本、图标，以及**这个版本从哪儿装**（公共 npm 或某个 Git 提交）。所以"发到市场"= 两件事：

1. 让包能被装到（发布到 npm，或推到 GitHub）；
2. 让市场能列出它（把 `index.json` 托管在一个公网 URL）。

索引已经生成好了，就在 `market/site/`：

| 目录 | 版本来源 | 前提 |
| --- | --- | --- |
| `site/npm/index.json` | 公共 npm | 需要 npm 账号 `npm publish` 一次 |
| `site/git/index.json` | Git 仓库固定 commit | 只需 GitHub 账号，无需 npm |

两份都通过了 DSH 自带解析器校验，解析出的安装目标分别是：

```
npm → dsh-multi-model-council@1.0.0            （registry 用客户端默认）
git → git+https://github.com/<你>/<仓库>.git#<40 位 commit>
```

---

## 路线 A：npm（推荐，安装最稳）

### 1. 发布包

```bash
cd dsh-model-council
pnpm pack --pack-destination dist     # 产物已在 dist/ 里
npm login                              # 用你自己的 npm 账号
npm publish --access public
```

包名 `dsh-multi-model-council` 已确认在公共 registry **未被占用**。发布后：

```bash
npm view dsh-multi-model-council version   # 应输出 1.0.0
```

### 2. 托管索引

把 `market/site/npm/` 整个目录丢到任意静态托管（GitHub Pages / Cloudflare Pages / Vercel / 自己的域名），确保这两个文件可直接 GET：

```
https://<你的域名>/npm/index.json
https://<你的域名>/npm/icon.svg
```

GitHub Pages 最省事：

```bash
mkdir -p docs && cp -r market/site/npm/* docs/
git add docs && git commit -m "market index" && git push
# 仓库 Settings → Pages → Source: main / docs
# 索引源地址：https://<用户名>.github.io/<仓库>/index.json
```

### 3. 别人怎么装

在 DSH 里：**插件市场 → 索引源 → 添加** 上面那个 `index.json` 地址 → 搜「多模型协同」→ 点安装。

---

## 路线 B：GitHub（不需要 npm 账号）

### 1. 推代码

```bash
cd dsh-model-council
git init && git add -A && git commit -m "dsh-multi-model-council 1.0.0"
git remote add origin https://github.com/<你>/<仓库>.git
git push -u origin main
git rev-parse HEAD        # 记下这 40 位 commit
```

### 2. 用真实仓库重建 git 版索引

```bash
node market/publish.mjs build --git https://github.com/<你>/<仓库>.git <40位commit>
node market/publish.mjs check        # 应该全部 ✓
```

如果包不在仓库根目录，加 `--dir dsh-model-council`。

### 3. 托管 + 安装

同路线 A 的第 2、3 步，用 `site/git/` 那份。安装时 pnpm 会从 GitHub 拉那个 commit 的 tarball —— 仓库必须是公开的，或使用者机器上有对应凭据。

---

## 发布前自检

```bash
node market/publish.mjs check
```

它检查：包名是否被占用、`dist/` 里有没有对应版本的 tgz、两份索引声明的版本是否与 `package.json` 一致、是否在 git 仓库里、npm 是否已登录。全绿再发。

## 发布后验证（别只看自己机器）

1. 在一台**没装过这个插件**的 DSH 上加索引源，确认市场里能看到条目、图标、简介。
2. 点安装，看结果是否为 `application: applied`（`failed` 时按返回的诊断修）。
3. 装完刷新页面，左侧栏应有「多模型协同」。
4. 在输入框敲 `/council`，应返回当前配置摘要。

## 常见错误

| 现象 | 原因 |
| --- | --- |
| 市场里搜不到 | 索引 URL 拼错 / 静态托管没生效 / `format` 不是 `1` |
| 条目能看见，安装报 `ERR_PNPM_404` / `NO_MATCHING_VERSION` | 路线 A 里包还没 `npm publish`，或版本号对不上 |
| 安装报 `ERR_MODULE_NOT_FOUND` | 包里有未声明的运行时依赖；这个插件是零依赖，正常不会出现 |
| 条目显示 `incompatible` | `engines.dsh` 要求高于使用者内核；本插件写的是 `>=0.2.0` |
| 装完左侧栏没有入口 | 没刷新页面；或看控制台是否 `slot entry crashed` |

## 文件说明

```
market/
  build-index.mjs     生成 site/{npm,git}/index.json
  validate-index.mjs  用 DSH 自带解析器校验索引
  publish.mjs         check / build，发布前自检
  serve.mjs           本机演示用：小型 npm registry + 索引源（不用于公网）
  site/npm/           公共 npm 来源的索引，可直接托管
  site/git/           Git 提交来源的索引，可直接托管
```

`serve.mjs` 只是让"市场安装"这条链在本机跑通做验证用（已实测），公网发布请用 `site/`。
