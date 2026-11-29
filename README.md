# dsh-review-tune（审查与压缩模型）

为 DSH 的两个**内置辅助调用**指定模型与思考强度：

| 用途 | 触发 | 默认行为 |
| --- | --- | --- |
| Auto review | 会话处于 Auto 权限预设时，每次工具调用前 | 用会话当前的 provider/model + adapter 默认档位 |
| `/compact` | 手动压缩命令、自动压缩 | `compaction-basic` 的 `summarizationProvider/Model` → 最近请求头 → AgentOptions |

另外给 Auto review 加一份**命令白名单**：每行一条正则；单行 `&&` / `||` / `;` 组成的复合命令会先拆成子命令，**每段都命中**才跳过评审请求（不花评审 token），评审之后的流程（审批策略、沙箱、其它插件）不变。

配置通过左侧栏「审查与压缩模型」面板修改，写入 profile 的 `cordis.patch.yml`，经 Loader 热重载立即生效。

## 安装

```bash
dsh plugin --profile desktop add dsh-review-tune
```

装好后左侧栏出现「审查与压缩模型」图标。

## 配置

面板写入的是 profile 的 `cordis.patch.yml`（`%USERPROFILE%\.dsh\profiles\<profile>\`）：

```yaml
- id: review-tune
  config:
    autoReview:
      provider: new            # 与 model 成对必填
      model: deepseek-flash
      reasoningEffort: high    # 可省略 = 模型默认档位
      whitelist:               # 每行一条正则；复合命令按子命令逐段匹配
        - '^cd [^;&|]+$'
        - '^go build \./\.\.\.$'
    compact:
      provider: new
      model: glm-5.3
      reasoningEffort: medium
```

规则：

- `autoReview` / `compact` 两节各自独立；**整节缺失 = 不覆盖**，保持 DSH 原有行为。
- 节存在时 `provider` + `model` 必须成对且非空；只填一个按配置错误处理，该节不生效。
- `reasoningEffort` 省略或空串 → 交给 adapter 默认；指定的档位不被该模型支持时**忽略档位并警告**，模型仍生效。
- `whitelist` 也接受一个多行字符串（YAML `|` 块写法）；无法编译的正则被丢弃并记错误，其余规则继续生效。
- 白名单按**子命令**匹配：`cd X && go build ./...` 只要 `cd X` 和 `go build ./...` 各自命中一条规则就免评审；哪一段没命中，整条照常评审。写入整串匹配复合命令的旧正则（含 `&&`、`||`、`;`）不会再命中，启动时会 warn。
- 面板保存时会校验 provider/model 是否已注册、档位是否属于该模型、正则能否编译。

## 白名单怎么生效

白名单**不注册 `tools/pre-execute`**，而是并入 `llm/stream` 拦截器：

1. 只处理 `purpose === 'auto-review'` 的请求；
2. 从评审请求的最后一条消息（待审调用的 JSON）取出工具名与参数；
3. 工具名是 `pwsh`/`bash`/`shell`/`sh`/`zsh`，或参数里有字符串 `command` 字段，才算 shell 命令；
4. 已知 shell 的命令先按 `&&` / `||` / `;` 拆成子命令（仅单行）；**每段**都要被某条正则 `test()` 命中（段内搜索语义、段间 AND）→ 直接合成 `{"risk":"low","decision":"allow"}` 评审结果，不发起模型请求；
5. 拆不出来（管道 `|`、命令替换 `$()`/反引号、括号或花括号块、多行、here-string、`--%` 等）→ 不白名单，整条照常评审。不认识的工具退回旧的整串匹配。

因为只短路评审本身，auto review 之后的 `next()`、下游 `tools/pre-execute` 监听器、审批策略、沙箱都照常生效。PTC 内部调用同样适用。

**失效方向是安全的**：如果上游改了评审请求的格式，解析失败会退回正常评审，不会误放行；切分器认不出的语法同样退回正常评审。

## 模型改写怎么生效

`llm/stream` 拦截器对 `purpose === 'auto-review' | 'compaction'` 的请求：

- 浅拷贝请求，替换 `provider` / `model` / `reasoningEffort`，其余字段（messages、temperature、maxTokens、sessionId、purpose、signal）原样保留；
- 重新进入 `this.stream(rewritten)`（而不是直接调 adapter），以保留 retry / replay / routing 中间件；
- 改写标记 + 「路由已一致」双保险防止递归；
- 跨 adapter 时历史消息的 `replayState` 由 LLM 运行时自动剥离。

provider/model 未注册时保持 DSH 原生失败语义：auto review fail-closed 拒绝调用并说明原因，compact 报错。

## 面板

- 两张卡片：自动审查（provider / 模型 / 思考强度 / 白名单）、压缩（三个下拉）。
- 首次打开且没有配置时，用最近活跃会话的 provider/model/effort 预填。
- 「恢复默认」删除本插件的配置块，两个调用回到 DSH 默认。
- 找不到可编辑的插件行时降级为只读，显示可粘贴的 YAML 片段。

## 开发与测试

```bash
node test/config.test.mjs
node test/split.test.mjs
node test/whitelist.test.mjs
node test/override.test.mjs
node test/wiring.test.mjs
```

（沙箱环境下 `node --test` 的多进程隔离会触发 `spawn EPERM`，所以逐个文件直接运行。）

核心单测覆盖：配置归一化与错误收集、命令切分（引号 / 转义 / 分隔符 / 拒绝面）、子命令 AND 匹配、请求改写与防递归、白名单合成结果。

## 已知限制

- 白名单依赖 auto review 的评审请求格式（最后一条 user 消息是待审调用 JSON）；上游改格式时白名单会静默失效（安全方向）。
- 切分只覆盖单行 `&&` / `||` / `;`；含管道、命令替换、括号/花括号块、here-string 的命令一律不走白名单，宁可多评审。
- 不认识的 shell 工具（如 MCP 的 shell 封装）仍按整串匹配，切分不生效。
- 只支持一个全局配置，不支持按会话 / 按工具区分。
- 面板不做正则执行超时防护：避免写灾难性回溯的正则。
- 不改 auto review 的评审策略文本，也不改 compaction 的 `maxTokens` 等其它请求字段。

## 手动验收清单

开发环境里无法自动点击 UI，以下流程由使用者在真实 DSH 中执行：

1. 打开左侧栏「审查与压缩模型」，确认能读到 provider/模型列表；首次打开时应预填当前会话的模型。
2. 改模型/思考强度并保存，确认无报错、面板刷新后仍是新值。
3. 切到 Auto 权限预设，执行一条**不在**白名单里的命令：应看到正常的评审行为（与安装前一致）。
4. 在白名单里加一条能命中该命令的正则（如 `^git status\b`），保存后再执行：不应产生评审请求，命令照常执行。
5. 再加一条 `^cd [^;&|]+$`，执行 `cd <某目录> ; git status`：应同样免评审；换成 `cd <某目录> ; rm -rf build`：应照常评审。
6. 若已启用 `/compact`：执行一次压缩，确认请求打到配置的模型与档位。
7. 点「恢复默认」，确认配置块被删除、行为回到 DSH 默认。
