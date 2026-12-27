# dsh-review-tune（审查白名单与压缩模型）

适配 **DSH 0.4.0-rc.1**：为 Auto review 提供两份白名单以跳过评审请求，并为 `/compact` 指定模型与思考强度。

| 能力 | 触发 | 说明 |
| --- | --- | --- |
| Auto review 白名单 | 会话处于 Auto 权限预设时，每次工具调用前 | 命中任意一份白名单就跳过评审请求，不花评审 token；未命中时交给 DSH 官方审查流程 |
| Auto review 模型 | 同上 | **自 DSH 0.4.0-rc.1 起由官方辅助模型设置管理**：`设置 → 模型 → 辅助模型` 或插件页中的自动审查任务（设置行 `auxiliary-model-auto-review`）。本插件不再提供、也不改写审查模型与思考强度，避免与官方设置冲突 |
| `/compact` 模型 | 手动压缩命令、自动压缩 | 本插件在 `llm/stream` 上覆盖 `purpose: 'compaction'` 的 provider/model/思考强度；未配置时保持 DSH 默认（`compaction-basic` 的 `summarizationProvider/Model` → 最近请求头 → AgentOptions） |

白名单有两种，命中任意一份都会跳过评审请求（不花评审 token）：

- **工具白名单**（`toolWhitelist`）：按**工具名精确匹配**，命中的工具调用不再检查参数。初版只做名称匹配；按名放行等于信任该名字下的所有调用、参数、路径与目标，请只添加在所有可达目标下都愿意免审的工具（详见下文安全说明）。
- **命令白名单**（`whitelist`）：**YAML 结构体规则数组**（`cmd` / `sub` / `shell` / `env` / `flags` / `args`）。单行 `pwsh`/`bash` 命令会按 `&&` / `||` / `;` / `|`（POSIX 另含 `|&`）拆段，**每段都要命中**某条规则才跳过评审请求。

评审之后的流程（审批策略、沙箱、其它插件）不变。

配置通过左侧栏「审查白名单与压缩」面板修改，写入 profile 的 `cordis.patch.yml`，经 Loader 热重载立即生效。

设计说明见仓库内 `docs/superpowers/specs/2026-11-30-dsh-review-tune-structured-whitelist-design.md` 与 `2026-12-12-dsh-review-tune-tool-whitelist-design.md`（不随 npm 包发布）。

## 安装

```bash
dsh plugin --profile desktop add dsh-review-tune
```

装好后左侧栏出现「审查白名单与压缩」图标。运行要求：DSH `0.4.0-rc.1` 及以上（`package.json` 的 `engines.dsh` 为 `^0.4.0-rc.1`）。

## 配置

面板写入的是 profile 的 `cordis.patch.yml`（`%USERPROFILE%\.dsh\profiles\<profile>\`）。`whitelist` 直接存原生 YAML 对象数组；`toolWhitelist` 存原生字符串数组（面板里每行写一个名称，保存时转成数组）：

```yaml
- id: review-tune
  config:
    autoReview:                     # 只放白名单；审查模型由 DSH 官方辅助模型设置管理
      whitelist:                    # 结构体规则数组，省略 = 不允许任何命令免评审
        - cmd: [cd, Set-Location]
          args:
            min: 1
            max: 1
            allow: '/^[^;&|<>]+$/'
        - cmd: go
          sub: test
          env:
            CGO_ENABLED: ['0', '1']
            GOOS: [linux, windows, darwin]
          flags:
            -v: true
            -count: '/^\d+$/'
            -run: '/^[A-Za-z0-9_/^$.*+|?()-]+$/'
          args:
            allow:
              - './...'
              - '/^\.\/[A-Za-z0-9_./-]+$/'
      toolWhitelist:                # 精确工具名数组，省略 = 不按工具名放行
        - read
        - glob
        - grep
    compact:
      provider: <provider>
      model: <model>
      reasoningEffort: medium
```

## 规则说明

### 单条规则字段

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `cmd` | 是 | `string \| string[]` | 主命令，精确字面量（禁止正则）。含空格请写到 `sub` |
| `sub` | 否 | `string \| string[]` | 必选子命令词，按顺序匹配，可与 options 交错 |
| `shell` | 否 | `'posix' \| 'powershell'` | 限定该规则适用的 shell；省略表示两种都适用 |
| `env` | 否 | `Record<string, Pattern>` | 允许的环境变量；省略 = 不允许任何环境变量 |
| `flags` | 否 | `Record<string, true \| Pattern \| Array<true \| string>>` | 允许的选项。`true` = 纯布尔开关，`Pattern` = 必带一个值，数组 = 可裸写也可带值 |
| `args` | 否 | `{ min?, max?, allow }` | 位置参数：个数上下限 + 每个都必须命中 `allow`；省略 = 不允许任何额外位置参数 |

### 值（Pattern）写法

| 写法 | 含义 |
| --- | --- |
| `'linux'`、`'./...'` | 精确字面量全串匹配（`.` `+` `$` 等不当正则） |
| `'/^\d+$/'`、`'/body/i'` | 全串锚定正则，自动编译为 `^(?:body)$`；仅支持无标志或 `i` |
| `[p1, p2]` | 多模式 OR，任一命中即通过 |

想把 `/tmp/` 这类字面量当字符串匹配，请用正则转义写法（如 `'/\\/tmp\\//'`）。

### 严格子集匹配

- 选项、位置参数与环境变量**顺序不限**，但命令中出现的**每一项都必须是规则允许集合的元素**：`env` 里没声明的环境变量、`flags` 里没声明的 `-` 开头选项都不会回落到 `args`，直接判为不命中。
- POSIX 下 `cmd` / `sub` / `flags` 键 / `env` 键**大小写敏感**；PowerShell 下不敏感（值的大小写由 Pattern 自身决定）。
- 允许开关可选值写法：POSIX `-flag=val`，PowerShell 另支持 `-Param:Val`；`--` 终结符需显式声明 `'--': true` 才放行。

其余配置规则：

- `autoReview` 与 `compact` 两节各自独立：`autoReview` 只接受 `whitelist` / `toolWhitelist`；`compact` 只接受模型目标与 `reasoningEffort`。
- **旧版 `autoReview.provider` / `autoReview.model` / `autoReview.reasoningEffort` 已移除**：出现时记录配置错误并忽略，同节的白名单继续生效；面板保存或「恢复默认」会整体替换配置从而清掉这些残留字段。审查模型请改到 DSH 官方辅助模型设置。
- `compact` 缺失 = 不覆盖压缩模型，保持 DSH 原有行为；存在时 `provider` + `model` 必须成对且非空，只填一个按配置错误处理，整节不生效。
- `compact.reasoningEffort` 省略或空串 → 交给 adapter 默认；指定的档位不被该模型支持时**忽略档位并警告**，模型仍生效。
- 面板保存时会校验 compact 的 provider/model 是否已注册、档位是否属于该模型、白名单 YAML 语法与每条规则字段、工具名清单是否合法；任何一条校验失败都会阻止保存（不落半成品）。

## 工具白名单

`autoReview.toolWhitelist` 是**精确工具名数组**，每项一个工具名（区分大小写，不支持 `/正则/`，也不做通配符）：

```yaml
autoReview:
  toolWhitelist:
    - read
    - glob
    - grep
    - mcp__openviking__read
```

- 命中即让该调用跳过评审请求，**不检查参数**：写进白名单等价于放行该工具的**所有调用与所有参数 / 路径 / 目标**。只读不等于低风险（例如读取生产配置、凭据、私钥），请只添加在所有可达目标下都愿意免审的工具。
- **Auto 权限预设下，评审就是最后一道风险授权**：DSH 的 Auto 预设使用 `danger-full-access` + 审批 `ask`，只有评审拒绝才会转人工询问；白名单合成 allow 不会触发询问，因此不要假设后面还有沙箱或人工复核兜底（其它预设或插件可能另有策略，但不要依赖）。
- 授权按**名称**绑定，不绑定实现：DSH 允许 agent 作用域注册的工具遮蔽全局同名工具；同名工具被替换或作用域覆盖后，新实现会继承这条免审授权。
- 已知 shell 工具（`pwsh` / `powershell` / `bash` / `sh` / `zsh` / `shell`）**不能**写进 `toolWhitelist`：配置归一化会报错丢弃，运行时也不会按名放行。shell 命令请用 `whitelist` 结构体规则。
- 工具改名后该条会静默失效（安全方向）；重复项静默去重，空项、含空白项、`/正则/` 写法逐条报配置错误。
- 配置错误展示在面板顶部「配置问题」区；错误项被丢弃，其余合法项继续生效。
- 对 Auto review 的原生调用与 PTC 内部调用同样生效；`compact` 不支持该字段。

## 白名单怎么生效

白名单**不注册 `tools/pre-execute`**，而是并入 `llm/stream` 拦截器：

1. 只处理 `purpose === 'auto-review'` 的请求；
2. 从评审请求的最后一条消息（待审调用的 JSON）取出工具名与参数；
3. **先查工具白名单**：工具名在 `toolWhitelist` 中精确命中，且不是**已知** shell 工具（`pwsh` / `powershell` / `bash` / `sh` / `zsh` / `shell`）→ 直接合成 allow，不再解析参数；第三方 shell 封装若名字不在已知集合里，可以按名命中；
4. 再查命令白名单，**按 shell 工具隔离语法**：`bash`/`sh`/`zsh`/`shell` 按 POSIX 解析，`pwsh`/`powershell` 按 PowerShell 解析；**未知 shell 不参与命令规则匹配**（该条命令走评审），只有显式写进 `toolWhitelist` 才按名放行，不会退回旧的整串匹配；
5. **单行词法扫描**（`lib/parse.js`）：引号与转义按 shell 分别处理；`(`、`)`、`{`、`}`、`[`、`]` 等块结构字符、单个 `&`（后台 / 调用运算符）、`<` 输入重定向、多行、变量展开、命令替换、here-string、`--%` 一律拒绝；
6. **管道切分**：按 `&&` / `||` / `;` / `|`（POSIX 另含 `|&`）拆段；行首/连续分隔符/悬空管道判为空段并拒绝；段间统一 AND；
7. **重定向精确识别**：只剥离并放行「不写文件」的重定向 —— POSIX 的 fd 合并/关闭（`2>&1`、`2>&-`）与 `/dev/null`（`>/dev/null`、`2>/dev/null`、`&>`、`&>>`），PowerShell 的 `[2-6*]>&1` 与**未加引号的裸 `$null`**；写文件重定向（`> f`、`>> f`）、输入重定向（`<`、`<<`、`<<<`）、`>'$null'` / `>"$null"` / `>NUL` 等变体一律拒绝；
8. **结构体严格子集匹配**（`lib/rule.js`）：先按 `shell` / `cmd` 过滤，再校验 `env` 严格子集，然后把 `argv[1..]` 顺序无关地拆成 options / 位置参数，最后校验 `sub` 与 `args`；任一项越界即该段不命中；
9. 工具名命中，或命令的所有段都命中 → 直接合成 `{"risk":"low","decision":"allow"}` 评审结果，不发起模型请求；
10. 任一环节失败 → 正常评审。

DSH 0.4.0-rc.1 的 auto review 改为 `auxiliary-model` 选路 + `ctx.llm.prepareCall()` / `prepared.stream()`。prepared 调用内部仍会经过 `llm/stream` waterfall，因此白名单仍在请求到达 adapter 前短路：命中时直接返回合成结果、不调用 `next()`，不会触发 `INVALID_PREPARED_CALL`；未命中时正常 `next()` 交给 prepared 分发。本插件不再改写 auto review 的 `provider/model/reasoningEffort`。

**不兼容旧正则**：旧版「每行一条 JavaScript 正则」的配置（包括 `whitelist` 写成多行字符串、或数组里出现纯正则字符串条目）不再生效 —— 归一化时会记录带索引的配置错误并丢弃该条，错误展示在面板顶部「配置问题」区，请改写为结构体规则或删除。启动时不再有其他警告。

因为只短路评审本身，auto review 之后的 `next()`、下游 `tools/pre-execute` 监听器、审批策略与沙箱流程都照常执行；但如上文所述，Auto 预设下它们**不一定**构成额外的风险拦截，请按「评审就是最后一道授权」来配置白名单。PTC 内部调用同样适用。

**失效方向是安全的**：工具名不在列表、解析器认不出的语法、未知 shell（且未显式列入 `toolWhitelist`）、旧格式配置，结果都是「不命中、走正常评审」，不会误放行。

## 压缩模型改写怎么生效

`llm/stream` 拦截器只对 `purpose === 'compaction'` 的请求改写模型；`purpose === 'auto-review'` 的请求只做白名单短路，永不被改写：

- 浅拷贝请求，替换 `provider` / `model` / `reasoningEffort`，其余字段（messages、temperature、maxTokens、sessionId、purpose、signal 及新增的 toolHistory 等）原样保留；
- 重新进入 `this.stream(rewritten)`（而不是直接调 adapter），以保留 retry / replay / routing 中间件；
- 改写标记 + 「路由已一致」双保险防止递归；
- 跨 adapter 时历史消息的 `replayState` 由 LLM 运行时自动剥离；
- `compaction-basic` 仍通过 `ctx.llm.stream()` 发摘要请求，因此继续经过本拦截器；配置了本插件的 `compact` 后，插件覆盖优先于 `compaction-basic` 的 `summarizationProvider/Model` 等默认路由。

compact 的 provider/model 未注册时保持 DSH 原生失败语义：compact 报错。

## 面板

- 两张卡片：自动审查白名单（工具名清单 + 命令白名单 YAML 编辑框）、压缩模型（provider / 模型 / 思考强度三个下拉）。
- 自动审查卡片明确提示：审查模型与思考强度改由 DSH 官方辅助模型设置管理（设置 → 模型 → 辅助模型，或插件页中的自动审查任务，设置行 `auxiliary-model-auto-review`）；本页不再出现审查模型的 provider/model/档位下拉。
- 工具名清单是普通文本区，每行一个名称；命令白名单是 YAML 编辑框，带两条规则的示例占位符；两者都可纵向拖高。
- 保存时由宿主分别解析并校验 YAML 与工具名清单（shell 工具、正则写法、含空白项都会被拒绝），任何一条失败都阻止保存；保存会用规范化配置整体替换本插件行，清掉旧版 `autoReview` 模型字段残留。
- 首次打开且没有配置时，压缩用最近活跃会话的 provider/model/effort 预填；白名单留空。
- 「恢复默认」删除本插件的配置块（白名单与压缩覆盖），自动审查模型不受影响。
- 找不到可编辑的插件行时降级为只读，显示可粘贴的 YAML 片段（`autoReview` 仅含白名单示例，不含审查模型字段）。

## 开发与测试

```bash
node test/parse.test.mjs
node test/rule.test.mjs
node test/config.test.mjs
node test/whitelist.test.mjs
node test/override.test.mjs
node test/wiring.test.mjs
```

或一次跑完：`npm test`（同上 6 个文件顺序执行）。

（沙箱环境下 `node --test` 的多进程隔离会触发 `spawn EPERM`，所以逐个文件直接运行。）

核心单测覆盖：

| 文件 | 覆盖点 |
| --- | --- |
| `test/parse.test.mjs` | 管道 `\|` / `\|&`、空段与悬空管道、两种 shell 的引号/转义、重定向放行与拦截矩阵（含 `>$null` 跨 shell 与引号变体）、POSIX 段内 env、PowerShell `$env:K=V` 跨段传播、变量展开/命令替换/块/多行拒绝 |
| `test/rule.test.mjs` | Pattern 字面量/全串锚定/`/i`/非法正则、规则校验与未知字段、参数乱序、`sub` 与 `flags` 交错、`-flag val` / `-flag=val` / `-Param:Val`、布尔与可选值开关、`--` 终结符、未知 flag 拦截、`args` 数量与内容子集、POSIX 与 PowerShell 大小写差异 |
| `test/config.test.mjs` | autoReview 只归一化白名单、旧审查模型字段报错并忽略、compact 模型字段校验、工具名清单归一化（去重/非法项报错/拒绝 shell 工具与正则写法）、旧正则字符串报错丢弃、`toRawConfig` 往返与空白名单省略 |
| `test/whitelist.test.mjs` | 端到端复合命令 + 管道 + 无害重定向放行、写文件重定向拦截、未知 shell 不匹配命令规则、工具名精确匹配与 shell 运行期兜底、待审消息精确形态校验 |
| `test/override.test.mjs` | auto review 白名单命中时合成 allow 且不改写审查路由、冻结请求（模拟 prepared 调用）、compact 请求改写/防递归/档位警告 |
| `test/wiring.test.mjs` | 宿主 `panel-service` 的白名单视图、旧审查模型字段错误暴露、保存整体替换并清理旧字段、YAML/工具名清单校验、客户端与宿主描述符一致性 |

全套 163 项单测（parse 55、rule 44、config 18、whitelist 23、override 13、wiring 10）。

## 发布（GitHub Actions）

仓库带两份工作流：

- `.github/workflows/ci.yml`：push 到默认分支或 PR 时跑 `npm ci`、语法检查、`npm test`、`npm pack --dry-run`（Node 20 / 22 矩阵）。
- `.github/workflows/release.yml`：push `v*` tag（或手动触发）后跑测试、打包 tgz + sha256、创建 GitHub Release、发布到 npm（OIDC 可信发布 + `--provenance`）。

发版前需要在 npmjs.com 配置 **Trusted Publisher（OIDC）**，不使用 `NPM_TOKEN`：

- 打开包 `dsh-review-tune` 的 **Settings → Trusted Publisher → GitHub Actions**，填写：
  - **Organization or user**：`littleplus`
  - **Repository**：`dsh-review-tune`
  - **Workflow filename**：`release.yml`
  - **Allowed actions**：勾选 `npm publish`
- 工作流使用 Node 24 + 固定 npm `11.21.3`（可信发布要求 npm ≥ 11.5.1、Node ≥ 22.14），发布时由 GitHub Actions 的 OIDC 换取短期 npm 凭证。
- 仓库需要是 **public**，且 `package.json` 的 `repository` 与 GitHub 仓库一致，否则 npm provenance 会失败。
- 版本策略：默认只递增 patch（`x.y.z` 的 `z`）；只有明确要求变更 `x` 或 `y` 时才调整主/次版本号。
- 先把 `package.json` 的 `version` 改成新版本并提交，再打 tag：

```bash
git tag v0.3.2
git push origin v0.3.2
```

workflow 会拒绝 tag 与 `package.json` 版本不一致、以及 npm 上已存在的版本；只想补建/更新 GitHub Release 时，可手动触发 Release 并勾选 `skip_published`。

注意：本仓库 origin 是自建 `git.runode.com`，GitHub Actions 只在代码推到 GitHub 的 `littleplus/dsh-review-tune` 后运行；两处需要保持同步。

## 已知限制

- 白名单依赖 auto review 的评审请求格式：最后一条 user 消息必须恰好一个 text 块，且是 `kind:'tool-call'` / `role:'fact'` / `mode:'native'|'ptc-inner'` / 字符串 `arguments` 的 JSON；格式偏离时白名单会静默失效（安全方向）。
- 白名单只能短路已经到达 `llm/stream` 的评审请求。DSH 0.4.0-rc.1 的 auto review 会先用官方 `auxiliary-model` 解析并 `prepareCall`；若官方审查模型配置本身无效（例如显式档位不被所选模型支持、缺少主模型等），失败发生在进入 `llm/stream` 之前，白名单也不会生效，调用按 fail-closed 失败。
- 工具白名单初版**只看工具名、不看参数**：同一工具的任何参数、路径与目标都会免评审，请只添加在所有目标下都愿意免审的工具；也不支持通配符或正则。
- 已知 shell 工具不能按名放行，必须写成 `whitelist` 命令规则；第三方 MCP 的 shell 封装若不在已知名字集合里，可以被 `toolWhitelist` 按名放行（等于信任该封装的所有调用）。
- 不支持多行脚本、子 shell `(...)`、脚本块 `{...}`、命令替换 `$()` / 反引号、进程替换 `<()` / `>()`、后台 `&` 或动态调用 `& $cmd`。
- 不按路径对写文件重定向做细粒度放行：**命令白名单路径下**所有写文件重定向统一交由 LLM 评审；显式列入 `toolWhitelist` 的工具不经过命令解析，也就不会检查重定向。
- 不做短选项自动拆包（`-sb` 不会拆成 `-s -b`），需要时请分别声明。
- 不保留旧版纯正则字符串配置的兼容运行；旧配置会被判为配置错误。
- 命令规则只覆盖已知 shell；第三方 shell 封装（如 MCP 的 shell 封装）不匹配命令规则，若要免评审只能按名写进 `toolWhitelist`（等于信任它的所有调用，且不检查重定向与参数）。
- 只支持一个全局配置，不支持按会话 / 按工具区分。
- 面板不做正则执行超时防护：避免写灾难性回溯的正则。
- 不改 auto review 的评审策略文本，也不改写 auto review 的模型 / 思考强度；不改 compaction 的 `maxTokens` 等其它请求字段。
- 旧版 `autoReview.provider` / `model` / `reasoningEffort` 只报配置错误并被忽略，不再兼容其覆盖审查模型的行为；需要自定义审查模型请使用 DSH 官方辅助模型设置。
- `compact` 在 `llm/stream` 层覆盖请求模型：DSH 官方 `compaction-basic` 的 `summarizationProvider/Model`、`modelPolicies` 与 `compaction/summary` 记录仍按改写前的路由预计算和记录。若把压缩请求改到不同上下文窗口的模型，可能出现 `maxTokens`/容量判断或 summary 路由记录与实际请求模型不一致。需要严格一致时请改用官方 `compaction-basic` 配置；本插件的 `compact` 覆盖适合快速切换模型/思考强度，二者同时配置前请知悉此限制。

## 手动验收清单

开发环境里无法自动点击 UI，以下流程由使用者在真实 DSH 中执行：

1. 打开左侧栏「审查白名单与压缩」，确认能读到 provider/模型列表；首次打开时压缩卡片应预填当前会话的模型，自动审查卡片只显示工具名清单与命令白名单，不再出现审查模型/档位下拉，并提示审查模型改到 DSH 官方辅助模型设置。
2. 工具名清单与命令白名单均为空时，分别显示 `read` / `glob` / `grep` 与规则占位示例；把上面「配置」一节的内容粘贴进去后保存，确认无报错，且两个编辑框都能正常回车换行、纵向拖高。
3. 修改压缩模型/思考强度并保存，确认无报错、面板刷新后仍是新值；在「设置 → 模型 → 辅助模型」或「插件 → 自动授权审查 → 设置」为自动审查任务选择模型/档位，保存后确认与插件配置互不覆盖。
4. 在命令白名单框里写一段语法错误的 YAML 保存：应看到「白名单 YAML 语法错误」并阻止保存；改成顶层不是数组（如 `cmd: git`）：应被拒绝并提示需要以 `- cmd:` 开头。
5. 在命令规则里写一个未知字段（如 `cmds: git`）或非法正则（如 `'/[a-/'`）：保存应失败并给出带索引的错误。
6. 在工具名清单里分别写 `pwsh`、`read glob`、`/^read/`：保存应分别提示「不能是 shell 工具」「含空白」「只支持精确工具名」，并阻止保存。
7. 切到 Auto 权限预设，执行一条**不在**白名单里的命令：应看到正常的评审行为（与安装前一致）。
8. 在命令白名单加入 `- cmd: git` + `sub: status` 的规则，执行 `git status`：不应产生评审请求，命令照常执行。
9. 在工具名清单加入 `read`，让模型读取一个文件（产生 `read` 工具调用）：不应产生评审请求，工具照常执行；把 `read` 换成 `readx` 后应恢复评审。
10. 在工具名清单加入 `glob`，让模型搜索文件：应免评审；执行 `write` / `edit` 应照常评审。
11. 执行 `git status | Select-Object -First 5`（或 POSIX `git status | head -5`）：两段都命中时免评审；换成 `git log | rm -rf build` 应照常评审。
12. 执行 `git status > leak.txt`、`git status < /etc/passwd`、`echo $env:SECRET`：均应照常评审（重定向/输入重定向/变量展开被拦截）。
13. PowerShell 下分别试 `git status 2>&1`（应免评审）与 `git status >'$null'`、`git status >NUL`（应照常评审）；POSIX 下 `git status >/dev/null` 免评审、`git status >$null` 走评审。
14. 执行 `LD_PRELOAD=/tmp/x.so git status` 或 `git status --exec=evil`：应照常评审（未声明的 env / 未知选项）。
15. 若已启用 `/compact`：执行一次压缩，确认请求打到插件配置的模型与档位。
16. 在官方辅助模型设置中给自动审查换一个模型：未命中白名单的调用应发往该官方模型，命中白名单的调用仍免评审；不再出现插件覆盖官方审查模型的情况。
17. 用旧配置（`autoReview` 里仍带 `provider`/`model`/`reasoningEffort`）启动：面板顶部应显示这些字段「不再生效」的配置错误，白名单仍生效；点保存或「恢复默认」后旧字段被清除。
18. 点「恢复默认」，确认本插件配置块被删除，压缩与白名单回到 DSH 默认；官方辅助模型设置中的审查模型保持不变。
