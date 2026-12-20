# dsh-session-status-title

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的会话标题加上**类型表情**，并且按**整段对话**自动更新。

```
💻 DSH 自动改名插件
🔍 登录接口偶发超时
📝 产品发布公告
```

内置行为只看第一条消息，标题一旦定下就不再变；市场里已有的自动标题插件也只会重写内容部分。
这个插件补的是两件事：**标题带类型表情**，以及**标题随整段对话持续更新**。

---

## 为什么用表情而不是【】

早期版本写的是 `【开发·进行中】内容`。那个前缀占 **8 个显示格**，16 字的标题只剩 8 格给内容，
每次都被截成「对话标题自动重命…」。

换成一个类型表情之后，前缀只占 **1.5 格**（一个字形 + 一个空格），同样 16 字的标题能给出 **14 格**内容——
多出七成多可用空间，而且颜色更好认。

## 标题长什么样

`类型表情 + 空格 + 内容`

| 类型 | 表情 |
| --- | --- |
| 开发 | 💻 |
| 排查 | 🔍 |
| 写作 | 📝 |
| 调研 | 🔬 |
| 咨询 | 💬 |
| 运维 | ⚙️ |

词表能在设置页改，写法是 `名称:表情`。模型只看得到名称、只允许从名称里挑，
**表情由插件自己拼**——所以模型永远不会写错表情，也不会把表情混进正文。
词表里某一项不写表情也照样能用，只是标题里显示名称本身。

## 什么时候改名

**第一次有效提问立刻命名**，之后每 N 条有内容的消息再改一次：

1. 会话出现第一句真正的问题时，**立即**画一次标题（不受间隔设置影响）；
2. 之后的改写要等**距上次命名已有 N 条有内容的消息**，N 在设置页「重新命名的时机」里改（1–50，默认 3）；
3. 「继续」「好的」「谢谢」「ok」这类**不可能改变话题**的回应既不计数，也不发起请求；
   （关掉「跳过确认语」开关时它们照常计数）
4. 会话如果以一句寒暄开头，会等到第一句真正的问题再命名，不会拿「继续」当主题；
5. 当前标题仍然准确时，模型被要求原样返回类型和内容，标题保持稳定；
6. 模型这一轮没给出合法类型时，**沿用标题里已有的类型表情**，不会突然变成没头没脸的纯文字；
7. **手动改过名的会话不会被覆盖**——标题服务把用户来源的标题钉住。

> 宿主在插件之前会先写一个「首句截断」的兜底标题（`source.kind: 'fallback'`）。
> 插件按 `source` 判断「这个会话是不是我命过名」，不把兜底标题当成已有标题——
> 否则第一次命名永远不会发生。

一次标题请求就是一次很小的辅助调用：默认沿用当前会话的 provider / model，输入是「最早的发言 + 最近窗口」的 JSON，
输出上限 1500 token，超时 90 秒，**不阻塞正常回复**。

## 安装

### 一键脚本（推荐）

```bash
chmod +x install-macos.sh
./install-macos.sh            # 装进默认 profile：desktop
./install-macos.sh web        # 或装进指定 profile
```

脚本做三件事，全部幂等：

1. 把当前目录打成本地 tarball，放进 `$DSH_HOME/plugins/`；
2. 在 profile 的 `package.json` 写入 `dependencies`（`file:` 说明符）与 `dsh.profile.bundles`；
3. 用 DSH 自带的 pnpm 真正执行一次 `install`。

> **为什么必须用 `file:` 说明符**：本包未发布到 npm，写注册表式版本号会让 pnpm 去 registry 解析，
> 解析失败后 profile 管理器会回滚 `package.json` 并 prune 掉插件，表现为「装完重启就没」。

### 手动

```bash
PROFILE=~/.dsh/profiles/desktop
DEST="$PROFILE/node_modules/dsh-session-status-title"
mkdir -p "$DEST/locale"
cp package.json cordis.patch.yml README.md LICENSE index.js client.js core.js icon.svg "$DEST/"
cp locale/*.json "$DEST/locale/"
```

再把它加进 profile `package.json` 的 `dsh.profile.bundles`。

### 装完必须做的一步

**完全退出 DSH 再打开**（macOS 按 ⌘Q，⌘W 只是关窗口，进程还在）。
宿主半侧只在启动时挂载，浏览器半侧只在启动时编入启动图。

## 与内置 / 其他插件的关系

标题服务只接受**一个**标题 provider，所以 `cordis.patch.yml` 先禁用了内置的 `session-title-llm`，再插入本插件。

如果你还装着 `dsh-session-auto-title` 之类的插件，**只留一个**：

- 另一个把自己的 `enabled` 设为 `false`，或者直接从 bundles 里移除；
- 两个都注册时，先注册的占住 provider，本插件会记一条警告后安静退出，不会拖垮整个 profile；
- 想换回内置的「首条消息定标题」，把 `cordis.patch.yml` 里 `session-title-llm` 那行恢复启用，并禁用本插件。

## 设置页

**设置 → 会话状态标题**

| 项 | 作用 |
| --- | --- |
| 启用自动命名 | 总开关。关掉后不改写任何标题，也不再产生辅助请求 |
| 触发时机 | 每条新消息评估 / 每 N 条消息评估（N 可填 1–50） |
| 话题没变就保持原标题 | 关闭后每次触发都会重写，哪怕话题没变 |
| 「继续」「谢谢」这类消息不改名 | 这类消息直接沿用当前标题，不发起模型请求 |
| 类型表情 | `名称:表情`，顿号或逗号分隔，最多 12 项 |
| 标题语言 | 跟随对话 / 始终中文 / 始终英文 |
| 标题总长度（中文字） | 含类型表情的整条标题上限，默认 16 → 内容可用 14 格 |
| 参与命名的消息条数 | 最早发言永远保留作锚点，其余取最近窗口 |
| 关键词锁定 | 「关键词:类型」，命中时类型由它决定，不问模型 |
| 立刻重命名当前会话 | 不等间隔，直接重跑一次改名 |
| 预览 | 直接看到当前词表拼出来的标题长什么样 |

设置写进 profile 的 `cordis.patch.yml` 中 `session-status-title` 那一行，重启后依然有效；
保存会重载该行，从下一条消息开始生效。

## 配置文件里的字段

设置页只覆盖常用项，其余通过 `cordis.patch.yml` 的 `config` 调整：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `trigger` | `every-n` | `every-prompt` / `every-n` |
| `everyNPrompts` | `3` | `every-n` 的 N |
| `preserveAccurateTitle` | `true` | 标题仍准确时保持不变 |
| `skipAcknowledgements` | `true` | 纯回应消息不触发改名 |
| `language` | `auto` | `auto` / `zh` / `en` |
| `maxTitleCjkCharacters` | `16` | 整条标题的显示宽度上限 |
| `targetWords` | `6` | 非 CJK 标题的目标词数 |
| `statusKinds` | 见上表 | `名称:表情` 数组，或逗号分隔字符串 |
| `keywordRules` | 空 | 「关键词:类型」，每行一条；命中时类型由它决定 |
| `maxRetries` | `1` | 模型返回无法解析的内容时重试几次（0–3） |
| `maxInputBytes` | `8192` | 单次标题请求的输入字节上限 |
| `maxOutputTokens` | `1500` | 标题请求的输出 token 上限（思考模型的思考 token 也算在这里） |
| `timeoutMs` | `90000` | 单次标题请求超时 |
| `maxMessages` | `12` | 送入模型的用户消息条数 |
| `maxCharsPerMessage` | `600` | 单条消息的截断长度 |
| `provider` / `model` | 省略 | 省略时沿用当前主请求路由；同时填写可独立路由 |

插件不导出 schemastery 的 `Config` schema（profile 安装的是 tarball 或软链接，裸包名 `@deepseek-ai/*` 在那里无法解析），
配置由插件自己在激活时校验，非法值会让该行激活失败并在日志中报错。

## 给旧对话补标题

插件只在新消息到达时改写标题，所以升级前就存在的对话会保留旧标题。一次性补齐：

```bash
# 1. 列出某个工作区的会话、当前标题和人类发言
node bin/backfill.js list --workspace ~/.dsh/sessions/<工作区目录> > plan.json

# 2. 给每一项填上 title（以及可选的 messageSeqs），然后
node bin/backfill.js apply plan.json
```

`messageSeqs` 可以整项省略，脚本会自己挑：只引用**人类发言**
（`source.kind === 'user'`）、去重、且一定早于标题事件本身。这是宿主的硬性校验，
写错了整条会话会在下次加载时被判为 corrupt——所以 `apply` 会过滤一遍再落盘，
被丢掉的 seq 会在结果的 `droppedSeqs` 里列出来。

### 修坏掉的会话

如果日志里已经有非法的 `session/title`（表现为打开会话报
`stored log is corrupt: session/title messageSeqs must cite distinct earlier
human user/message events`）：

```bash
node bin/backfill.js repair             # 只体检，列出会被修正的会话
node bin/backfill.js repair --apply     # 真修；先备份到 backup-before-title-repair/
```

它就地改写那一帧的 `messageSeqs`，**标题本身（含状态表情）完整保留**，
其余事件与字节原样照搬。请先完全退出 DSH（⌘Q）再执行 `--apply`。

修复只动会话日志，不动投影缓存——缓存里存的是标题文本和行版本号，不含
`messageSeqs`，重写它等于在猜宿主的计数器。

`apply` 会先把每条会话的日志与投影缓存备份到
`~/.dsh/storages/session_projcache/backup-before-backfill/`，然后做两件事：

1. 往会话日志追加一条 `session/title` 事件（重启后侧栏读的就是它）；
2. 原子替换投影缓存里的 `title` 行（当前侧栏读的就是它）。

两处都改才不会出现「重启后标题又变回去」。改完刷新页面即可看到新标题，不需要重启。

> 正在进行的会话不要用 CLI 补标题：它持有自己的日志与投影，下一次落盘会覆盖掉你写的值。
> 直接给它发一条新消息，插件会自己改名。

## 只在指定的工作区改名

设置 → 会话状态标题 → **哪些工作区使用**，三选一：

| 选项 | 行为 |
| --- | --- |
| 所有工作区 | 默认，跟以前一样 |
| 只用在这些工作区 | 只有勾选的工作区会被改名 |
| 除了这些工作区 | 勾选的工作区保持宿主默认标题 |

勾选表直接读 `$DSH_HOME/storages/workspace.json`，标题和路径跟侧栏一致。
**列出的工作区连同它的子目录一起算在内**；已经被移除的工作区仍留在表里并保持勾选，
避免过滤条件悄悄失效。判断发生在每次改名请求时，被排除的会话不消耗模型调用。

想直接写配置文件的话：

```yaml
workspaceMode: only   # all | only | except
workspaces:
  - /Users/you/Downloads/项目A
```

路径会做归一化（去尾部斜杠、折叠重复斜杠、展开 `~/`），并按路径边界比较——
`/a/one` 不会误伤 `/a/onesie`。

## 看得见：改名反馈与手动触发

设置页底部有两块新东西：

- **立刻重命名当前会话**：不等间隔攒够消息，直接重跑一次改名。
  它走宿主的 `sessionTitle.refresh()`，顺带把手动改过的标题解锁，
  所以「先手动命名、之后还想让它自动更新」也能用。
- **最近的改名**：每 4 秒拉一次宿主记录，显示「标题已更新：🔍 登录超时排查」这样的条目。
  改名之前是完全没有反馈的——侧栏那一行悄悄变了，你只能靠对比才看得出来。

## 关键词锁定

设置页写「关键词:类型」，一行一条：

```text
论文:写作
部署:运维
```

对话里出现这个关键词时，**类型一定是它**，不问模型。最长匹配优先，
所以 `论文` 和 `论文格式` 可以共存。类型名不在词表里的规则会被丢弃，
不会让整行配置失败。

## 长会话不再停在最初的话题

采样时除了「最早一条 + 最近 N 条」，还会额外保留**最近一次说「换个话题 / 重新开始 /
改成…」的那条**。没有这个锚点时，模型只看得到会话开头，标题会一直停在最初的话题上。

## 限制与差异

- 只有用户消息参与命名；助手回复和工具调用不进入输入。
- 子代理会话同样会被命名——子代理标题在会话树里也看得见；把触发时机改成「每 N 条」可以降低开销。
- 宽度计算把每个表情算作 1 格。个别「宽版」表情在等宽字体里可能占 2 格，标题会略微偏短，不会溢出。
- 标题服务对标题有 80 字节的硬上限，中文约 26 字；本插件默认更短，不会撞到。
- 与内置 provider 的差异：本插件不写入 `session/title-llm-request` 事件（它记录辅助请求的完整原文）。
  标题本身仍以 `session/title` 事件落盘，包含所用的消息 seq 和路由。
- 关闭或卸载本插件后，`session-title-llm` 仍是禁用状态，会话会退化为「首条消息的前几个词」这种兜底标题。

## 验证

1. 设置页出现「设置 → 会话状态标题」，能读到当前配置，预览显示 `💻 DSH 自动改名插件`；
2. 随便开一个新会话，说一句有具体内容的话，侧栏标题变成 `💻 内容`（不是旧的 `【类型·进度】` 形式）；
3. 再说一句「谢谢」，标题保持不变（并且没有新的辅助请求）；
4. 手动改一次名，再说几句，标题仍是你改的那个。

## 开发

```bash
npm test
# 或直接：node --test test/core.test.js test/provider.test.js test/backfill.test.js
```

- `core.js` 不 import 任何 DSH 模块，全部纯函数：解析模型输出、宽度截断、消息采样、提示词拼装。
- `test/provider.test.js` 用假的 `ctx` / `ctx.llm` 驱动 `apply()`，覆盖首次命名、
  节流、关键词覆盖、重试、并发保护、工作区过滤、失败保留原标题等路径。
- `test/backfill.test.js` 在临时 `DSH_HOME` 里真实跑 `backfill.js` 的 `list` / `apply` / `repair`。
- `client.js` 只做设置页，形状与市场里其他 DSH 插件的客户端半侧一致（`window.__ModuleLoader__.load`）。
- `bin/backfill.js` 是给旧会话补标题、修复损坏日志的 CLI。

## 许可

MIT
