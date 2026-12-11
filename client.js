/**
 * dsh-review-tune —— 浏览器半区（普通 ES 模块，由宿主模块表加载）。
 *
 * 三件事：
 * 1. 在左侧栏注册一个入口（`sidebar.panellist`）；
 * 2. 在中央主区注册同名 key 的整页（`main`）——两个用途的模型/思考强度 + 白名单；
 * 3. 所有写入都交给宿主 configEditor（经本包 Remote 服务），本文件从不直接碰 YAML。
 *
 * 数据全部走本包自己的 Remote 命名空间（`remote.review-tune`）：
 * - `state()`   读快照；
 * - `efforts()` 查某模型支持的思考强度档位；
 * - `save()`    校验并写回配置；
 * - `reset()`   删除本插件配置，回到 DSH 默认行为。
 *
 * 这里不 import 任何宿主 Client 包（宿主明确禁止），样式只用 `--dsw-alias-*` 令牌。
 * Remote 描述符的**入参必须用 strict codec**：客户端的 `$mount` 只认 `mode: 'strict'`。
 */
window.__ModuleLoader__.load({
  id: 'dsh-review-tune',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 客户端字典命名空间。 */
    const NS = 'review-tune'
    /** 侧栏行 id 与中央主区 key 必须一致。 */
    const PANEL_ID = 'review-tune'
    /** 宿主侧 Remote 命名空间（与插件行 id、service key 相同）。 */
    const REMOTE_NS = 'review-tune'
    /** 包名，用于 wire 描述符 id 与类型符号。 */
    const PACKAGE = 'dsh-review-tune'

    // ── 字典 ────────────────────────────────────────────────────────────────
    const en = {
      nav: 'Review tune',
      title: 'Review & compaction model',
      subtitle: 'Pick the model and reasoning effort used by Auto review and /compact. The whitelists skip review for tools listed by name, or for shell commands whose every segment matches a structured YAML rule.',
      refresh: 'Refresh',
      loading: 'Loading…',
      loadFailed: 'Could not read the current settings.',
      saveFailed: 'Could not save.',
      saved: 'Saved. The change applies immediately.',
      resetDone: 'Configuration removed; DSH defaults apply again.',
      save: 'Save',
      reset: 'Restore defaults',
      confirmReset: 'Click again to remove this configuration',
      autoReview: 'Auto review',
      autoReviewHint: 'Used once per tool call while the session runs the Auto permission preset.',
      compact: 'Compaction (/compact)',
      compactHint: 'Used when the session compacts its history.',
      provider: 'Provider',
      model: 'Model',
      effort: 'Reasoning effort',
      effortDefault: 'Default',
      toolWhitelist: 'Tool whitelist (one tool name per line)',
      toolWhitelistHint: 'Exact, case-sensitive tool names. A listed tool skips the review request entirely, without checking its arguments — e.g. read, glob, grep. Known shell tools (pwsh, bash, …) cannot be listed here; use the command rules below for them.',
      toolWhitelistWarn: 'Listing a name grants every call, argument, path and target under it. In the DSH Auto preset (danger-full-access), review is the final risk authorization: a synthesized allow never reaches the approval prompt, so do not assume a sandbox or human check remains. A different tool registered under the same name inherits the grant. Only list tools you would allow for every reachable target; a tool being read-only does not make every read low risk.',
      toolWhitelistPlaceholder: ['read', 'glob', 'grep'].join('\n'),
      whitelist: 'Command whitelist (YAML rules)',
      whitelistHint: 'A YAML array of structured rules. Each rule may use cmd, sub, shell, env, flags and args. Flags, arguments and environment variables may appear in any order, but everything present in the command must be a strict subset of what the rule allows. Single-line pwsh/bash commands are split on && , || , ; and | (plus POSIX |&) — every segment needs its own matching rule. Only redirections that never write a file pass through (e.g. 2>&1, POSIX /dev/null, PowerShell bare $null); file-write redirections, input redirection, variable expansion, command substitution, blocks and multi-line commands always go to review.',
      whitelistWarn: 'Matching commands skip the review request entirely. Everything after the review — approval policy, sandbox, other plugins — still applies. Shell tools the plugin does not recognise and legacy regex entries never match.',
      whitelistPlaceholder: [
        '- cmd: [cd, Set-Location]',
        '  args:',
        '    min: 1',
        '    max: 1',
        "    allow: '/^[^;&|<>]+$/'",
        '- cmd: go',
        '  sub: test',
        '  flags:',
        '    -v: true',
        '  args:',
        "    allow: './...'",
      ].join('\n'),
      noProviders: 'No LLM provider is registered in this profile.',
      noModels: 'This provider exposes no models.',
      errors: 'Config problems',
      autoReviewOff: 'The Auto review plugin is not enabled in this profile. The auto review settings below have no effect until it is.',
      readOnlyTitle: 'Read-only: no editable config row yet',
      readOnlyBody: 'Add this row to your profile cordis.patch.yml, save it, then refresh this page. After that this page writes there directly.',
      copy: 'Copy',
      copied: 'Copied',
      effective: 'Currently effective',
      defaultsNote: 'Sections are required together: choose a provider and a model for each.',
      resetHint: 'Removes the review-tune config block and returns both calls to DSH defaults.',
    }

    const zh = {
      nav: '审查与压缩模型',
      title: '审查与压缩模型',
      subtitle: '为 Auto review 与 /compact 指定模型和思考强度。按工具名列出的调用，或逐段命中 YAML 结构体规则的 shell 命令，会跳过评审请求。',
      refresh: '刷新',
      loading: '加载中…',
      loadFailed: '读取当前设置失败。',
      saveFailed: '保存失败。',
      saved: '已保存，立即生效。',
      resetDone: '配置已删除，恢复 DSH 默认行为。',
      save: '保存',
      reset: '恢复默认',
      confirmReset: '再点一次确认删除配置',
      autoReview: '自动审查',
      autoReviewHint: '会话处于 Auto 权限预设时，每次工具调用前使用一次。',
      compact: '压缩（/compact）',
      compactHint: '会话压缩历史时使用。',
      provider: 'Provider',
      model: '模型',
      effort: '思考强度',
      effortDefault: '默认',
      toolWhitelist: '工具白名单（每行一个工具名）',
      toolWhitelistHint: '按工具名精确匹配（区分大小写）。命中的工具调用会跳过评审请求，不检查参数，例如 read、glob、grep。已知 shell 工具（pwsh、bash 等）不能写在这里，请用下面的命令规则。',
      toolWhitelistWarn: '按名放行会授予该名字下所有调用、参数、路径与目标。DSH Auto 预设是 danger-full-access，评审就是最终风险授权：合成 allow 不会进入审批询问，不要假设还有沙箱或人工复核兜底。同名工具被替换后会继承这条授权。只添加在所有可达目标下都愿意免审的工具；只读不等于低风险。',
      toolWhitelistPlaceholder: ['read', 'glob', 'grep'].join('\n'),
      whitelist: '命令白名单（YAML 规则）',
      whitelistHint: 'YAML 结构体规则数组，每条规则可写 cmd、sub、shell、env、flags、args。选项、位置参数与环境变量顺序不限，但命令里出现的每一项都必须是规则允许集合的严格子集。单行 pwsh/bash 命令会按 && 、|| 、; 、| 拆分（POSIX 另含 |&），每一段都要各自命中。仅放行不写文件的重定向（如 2>&1、POSIX /dev/null、PowerShell 未加引号的裸 $null）；写文件重定向、输入重定向、变量展开、命令替换、括号块与多行命令一律走评审。',
      whitelistWarn: '命中的命令会完全跳过评审请求；评审之后的流程（审批策略、沙箱、其它插件）仍然生效。插件不认识的 shell 工具与旧版纯正则条目永远不会命中。',
      whitelistPlaceholder: [
        '- cmd: [cd, Set-Location]',
        '  args:',
        '    min: 1',
        '    max: 1',
        "    allow: '/^[^;&|<>]+$/'",
        '- cmd: go',
        '  sub: test',
        '  flags:',
        '    -v: true',
        '  args:',
        "    allow: './...'",
      ].join('\n'),
      noProviders: '当前 profile 没有注册任何 LLM provider。',
      noModels: '该 provider 没有暴露模型。',
      errors: '配置问题',
      autoReviewOff: '当前 profile 没有启用 Auto review 插件；在启用之前，下面的自动审查设置不会生效。',
      readOnlyTitle: '只读：还没有可编辑的配置行',
      readOnlyBody: '把下面这行加进 profile 的 cordis.patch.yml，保存后刷新本页。之后本页会直接写回那里。',
      copy: '复制',
      copied: '已复制',
      effective: '当前生效',
      defaultsNote: '两节都必填：每节都要选 provider 和 model。',
      resetHint: '删除 review-tune 的配置块，让两个调用都回到 DSH 默认。',
    }

    // ── Remote 贡献 ─────────────────────────────────────────────────────────
    const srcJson = () => ({ mode: 'src-json' })
    const strict = (typeSymbol, parse) => {
      let cached
      return {
        mode: 'strict',
        typeSymbol,
        create() {
          cached ??= { parse }
          return cached
        },
      }
    }
    const objectPayload = (label, parse) =>
      strict(`${PACKAGE}#${label}`, (value) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} 需要一个对象`)
        return parse(value)
      })

    const target = (value, field) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${field} 必须是对象`)
      for (const key of ['provider', 'model', 'reasoningEffort']) {
        if (typeof value[key] !== 'string') throw new TypeError(`${field}.${key} 必须是字符串`)
      }
      return { provider: value.provider, model: value.model, reasoningEffort: value.reasoningEffort }
    }

    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: [
        {
          id: `${PACKAGE}#${REMOTE_NS}/state`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'state',
          invocation: { kind: 'direct' },
          parameters: [],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/efforts`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'efforts',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'payload',
              wire: 'payload',
              source: 'json',
              codec: objectPayload('EffortsPayload', (value) => {
                if (typeof value.provider !== 'string' || typeof value.model !== 'string') {
                  throw new TypeError('efforts 需要 { provider, model } 两个字符串')
                }
                return { provider: value.provider, model: value.model }
              }),
            },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/save`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'save',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'payload',
              wire: 'payload',
              source: 'json',
              codec: objectPayload('SavePayload', (value) => {
                if (typeof value.whitelist !== 'string') throw new TypeError('whitelist 必须是字符串')
                if (typeof value.toolWhitelist !== 'string') throw new TypeError('toolWhitelist 必须是字符串')
                return {
                  autoReview: target(value.autoReview, 'autoReview'),
                  compact: target(value.compact, 'compact'),
                  whitelist: value.whitelist,
                  toolWhitelist: value.toolWhitelist,
                }
              }),
            },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/reset`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'reset',
          invocation: { kind: 'direct' },
          parameters: [],
          result: srcJson(),
        },
      ],
    }

    // ── 样式 ────────────────────────────────────────────────────────────────
    // 只用主题令牌：令牌改名最坏是外观退化，不会破坏渲染。
    const CSS = `
.RT_page { height:100%; overflow:auto; padding:26px 30px 44px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; box-sizing:border-box; }
.RT_inner { max-width:880px; margin:0 auto; }
.RT_head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:14px; }
.RT_headLeft { min-width:0; }
.RT_title { margin:0; font-size:17px; font-weight:600; }
.RT_sub { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; max-width:640px; }
.RT_actions { display:flex; gap:8px; flex-shrink:0; }
.RT_btn { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:8px; padding:6px 12px; font-size:12px; cursor:pointer; }
.RT_btn:hover { border-color:var(--dsw-alias-border-l2); }
.RT_btn:disabled { opacity:.5; cursor:not-allowed; }
.RT_btnPrimary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:#fff; }
.RT_btnDanger { color:var(--dsw-alias-state-error-primary); }
.RT_note { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; padding:10px 12px; margin:10px 0; background:var(--dsw-alias-bg-layer-1); font-size:12px; }
.RT_noteError { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.RT_noteWarn { border-color:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-state-warn-primary); }
.RT_noteOk { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
.RT_card { border:1px solid var(--dsw-alias-border-l1); border-radius:12px; padding:16px 18px; margin:12px 0; background:var(--dsw-alias-bg-layer-1); }
.RT_cardHead { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:4px; }
.RT_cardTitle { font-size:14px; font-weight:600; }
.RT_cardHint { color:var(--dsw-alias-label-secondary); font-size:12px; margin:0 0 12px; }
.RT_grid { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:10px; }
.RT_field { display:flex; flex-direction:column; gap:4px; min-width:0; }
.RT_label { font-size:11px; color:var(--dsw-alias-label-secondary); }
.RT_select, .RT_area { width:100%; box-sizing:border-box; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); padding:6px 8px; font-size:12px; font-family:inherit; }
.RT_area { min-height:180px; resize:vertical; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; line-height:1.6; }
.RT_areaSmall { min-height:84px; }
.RT_fieldHint { font-size:11px; color:var(--dsw-alias-label-secondary); margin:6px 0 0; }
.RT_snippet { white-space:pre; overflow:auto; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:10px; background:var(--dsw-alias-bg-base); font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:11px; margin:8px 0 0; }
.RT_footer { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:16px; }
.RT_footerLeft { color:var(--dsw-alias-label-secondary); font-size:11px; }
.RT_errors { margin:0; padding-left:18px; }
`

    /** 注入一次样式表（页面卸载不回收：类名带前缀，重复注入是幂等的）。 */
    function useStyles() {
      React.useEffect(() => {
        const id = 'RT_styles'
        if (document.getElementById(id) !== null) return
        const style = document.createElement('style')
        style.id = id
        style.textContent = CSS
        document.head.appendChild(style)
      }, [])
    }

    // ── 图标 ────────────────────────────────────────────────────────────────
    function PanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('path', {
          d: 'M12 3.2 19 6v5.3c0 4.1-2.9 7.5-7 9.5-4.1-2-7-5.4-7-9.5V6l7-2.8Z',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'm9 11.4 2.1 2.1 3.9-4',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    // ── 纯函数 ──────────────────────────────────────────────────────────────
    /** 找 provider 的模型列表。 */
    function modelsOf(snap, providerId) {
      const provider = snap?.providers?.find((entry) => entry.id === providerId)
      return provider?.models ?? []
    }

    /** 表单初值：已存配置 → 当前生效目标 → provider 的第一个模型。 */
    function initialForm(snap) {
      const build = (section, effective) => {
        const source = section ?? effective
        // 已存的 provider 可能已从 profile 移除：退回目录里的第一个 provider。
        const known = snap.providers.some((entry) => entry.id === source?.provider)
        const provider = known ? source.provider : (snap.providers[0]?.id ?? '')
        const models = modelsOf(snap, provider)
        const model = models.some((entry) => entry.id === source?.model) ? source.model : (models[0]?.id ?? '')
        return { provider, model, effort: section?.reasoningEffort ?? effective?.reasoningEffort ?? '' }
      }
      return {
        autoReview: build(snap.config.autoReview, snap.effective),
        compact: build(snap.config.compact, snap.effective),
        whitelist: snap.config.autoReview?.whitelistYaml ?? '',
        toolWhitelist: (snap.config.autoReview?.toolWhitelist ?? []).join('\n'),
      }
    }

    /** 思考强度下拉：默认 + 该模型支持的档位；保留已配置但已不支持的档位以免静默丢失。 */
    function effortOptions(list, current) {
      const options = [{ id: '', name: null }]
      for (const effort of list) options.push({ id: effort.id, name: effort.name })
      if (current !== '' && !list.some((effort) => effort.id === current)) options.push({ id: current, name: current })
      return options
    }

    // ── 页面 ────────────────────────────────────────────────────────────────
    function PanelPage(props) {
      const { t, call } = props
      useStyles()

      const [snap, setSnap] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [efforts, setEfforts] = React.useState({ autoReview: [], compact: [] })
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [confirmReset, setConfirmReset] = React.useState(false)
      const [copied, setCopied] = React.useState(false)

      const load = React.useCallback(async () => {
        const value = await call('state')
        setSnap(value)
        setForm(initialForm(value))
        setError(null)
      }, [call])

      React.useEffect(() => {
        load().catch((cause) => setError(String(cause?.message ?? cause)))
      }, [load])

      // provider/model 变化时按需查询档位；两个用途各查各的。
      React.useEffect(() => {
        if (form === null) return
        let cancelled = false
        const run = async () => {
          for (const key of ['autoReview', 'compact']) {
            const { provider, model } = form[key]
            if (provider === '' || model === '') {
              if (!cancelled) setEfforts((prev) => ({ ...prev, [key]: [] }))
              continue
            }
            try {
              const value = await call('efforts', { provider, model })
              if (!cancelled) setEfforts((prev) => ({ ...prev, [key]: value.efforts ?? [] }))
            } catch {
              if (!cancelled) setEfforts((prev) => ({ ...prev, [key]: [] }))
            }
          }
        }
        run()
        return () => {
          cancelled = true
        }
      }, [call, form?.autoReview.provider, form?.autoReview.model, form?.compact.provider, form?.compact.model])

      if (error !== null && snap === null) {
        return h('div', { className: 'RT_page' }, h('div', { className: 'RT_inner' }, h('p', { className: 'RT_note RT_noteError' }, `${t('loadFailed')} ${error}`)))
      }
      if (snap === null || form === null) {
        return h('div', { className: 'RT_page' }, h('div', { className: 'RT_inner' }, h('p', { className: 'RT_sub' }, t('loading'))))
      }

      const update = (key, patch) => setForm((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))

      const changeProvider = (key, provider) => {
        const models = modelsOf(snap, provider)
        update(key, { provider, model: models[0]?.id ?? '', effort: '' })
      }

      const changeModel = (key, model) => update(key, { model, effort: '' })

      const canSave =
        !busy &&
        form.autoReview.provider !== '' && form.autoReview.model !== '' &&
        form.compact.provider !== '' && form.compact.model !== ''

      const save = async () => {
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          await call('save', {
            autoReview: {
              provider: form.autoReview.provider,
              model: form.autoReview.model,
              reasoningEffort: form.autoReview.effort,
            },
            compact: {
              provider: form.compact.provider,
              model: form.compact.model,
              reasoningEffort: form.compact.effort,
            },
            whitelist: form.whitelist,
            toolWhitelist: form.toolWhitelist,
          })
          setNotice(t('saved'))
          await load()
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        } finally {
          setBusy(false)
        }
      }

      const reset = async () => {
        if (!confirmReset) {
          setConfirmReset(true)
          return
        }
        setConfirmReset(false)
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          await call('reset')
          setNotice(t('resetDone'))
          await load()
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        } finally {
          setBusy(false)
        }
      }

      const copySnippet = async () => {
        try {
          await navigator.clipboard.writeText(snap.snippet)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          setCopied(false)
        }
      }

      /** 一节的下拉组。 */
      const section = (key, title, hint) => {
        const value = form[key]
        const models = modelsOf(snap, value.provider)
        const list = efforts[key] ?? []
        return h(
          'div',
          { className: 'RT_card', key },
          h('div', { className: 'RT_cardHead' }, h('span', { className: 'RT_cardTitle' }, title)),
          h('p', { className: 'RT_cardHint' }, hint),
          h(
            'div',
            { className: 'RT_grid' },
            h(
              'label',
              { className: 'RT_field' },
              h('span', { className: 'RT_label' }, t('provider')),
              h(
                'select',
                { className: 'RT_select', value: value.provider, onChange: (event) => changeProvider(key, event.target.value) },
                snap.providers.map((provider) => h('option', { key: provider.id, value: provider.id }, provider.name)),
              ),
            ),
            h(
              'label',
              { className: 'RT_field' },
              h('span', { className: 'RT_label' }, t('model')),
              h(
                'select',
                { className: 'RT_select', value: value.model, onChange: (event) => changeModel(key, event.target.value) },
                models.length === 0
                  ? h('option', { value: '' }, t('noModels'))
                  : models.map((model) => h('option', { key: model.id, value: model.id }, model.name)),
              ),
            ),
            h(
              'label',
              { className: 'RT_field' },
              h('span', { className: 'RT_label' }, t('effort')),
              h(
                'select',
                {
                  className: 'RT_select',
                  value: value.effort,
                  onChange: (event) => update(key, { effort: event.target.value }),
                },
                effortOptions(list, value.effort).map((effort) =>
                  h('option', { key: effort.id, value: effort.id }, effort.id === '' ? t('effortDefault') : effort.name ?? effort.id),
                ),
              ),
            ),
          ),
          key === 'autoReview'
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'RT_field' },
                  h('span', { className: 'RT_label' }, t('toolWhitelist')),
                  h('p', { className: 'RT_fieldHint' }, t('toolWhitelistHint')),
                  h('textarea', {
                    className: 'RT_area RT_areaSmall',
                    value: form.toolWhitelist,
                    placeholder: t('toolWhitelistPlaceholder'),
                    spellCheck: false,
                    onChange: (event) => setForm((prev) => ({ ...prev, toolWhitelist: event.target.value })),
                  }),
                  h('p', { className: 'RT_fieldHint' }, t('toolWhitelistWarn')),
                ),
                h(
                  'div',
                  { className: 'RT_field' },
                  h('span', { className: 'RT_label' }, t('whitelist')),
                  h('p', { className: 'RT_fieldHint' }, t('whitelistHint')),
                  h('textarea', {
                    className: 'RT_area',
                    value: form.whitelist,
                    placeholder: t('whitelistPlaceholder'),
                    spellCheck: false,
                    onChange: (event) => setForm((prev) => ({ ...prev, whitelist: event.target.value })),
                  }),
                  h('p', { className: 'RT_fieldHint' }, t('whitelistWarn')),
                ),
              )
            : null,
        )
      }

      const problems = snap.errors ?? []
      return h(
        'div',
        { className: 'RT_page' },
        h(
          'div',
          { className: 'RT_inner' },
          h(
            'div',
            { className: 'RT_head' },
            h(
              'div',
              { className: 'RT_headLeft' },
              h('h1', { className: 'RT_title' }, t('title')),
              h('p', { className: 'RT_sub' }, t('subtitle')),
            ),
            h(
              'div',
              { className: 'RT_actions' },
              h('button', { className: 'RT_btn', onClick: () => load().catch((cause) => setError(String(cause?.message ?? cause))) }, t('refresh')),
            ),
          ),

          snap.editable
            ? null
            : h(
                'div',
                { className: 'RT_note' },
                h('strong', null, t('readOnlyTitle')),
                h('p', { className: 'RT_sub' }, t('readOnlyBody')),
                h('pre', { className: 'RT_snippet' }, snap.snippet),
                h('button', { className: 'RT_btn', onClick: copySnippet }, copied ? t('copied') : t('copy')),
              ),

          problems.length > 0
            ? h(
                'div',
                { className: 'RT_note RT_noteError' },
                h('strong', null, t('errors')),
                h('ul', { className: 'RT_errors' }, problems.map((problem, index) => h('li', { key: index }, `${problem.scope}: ${problem.message}`))),
              )
            : null,

          snap.autoReviewEnabled
            ? null
            : h('div', { className: 'RT_note RT_noteWarn' }, t('autoReviewOff')),

          error !== null ? h('div', { className: 'RT_note RT_noteError' }, error) : null,
          notice !== null ? h('div', { className: 'RT_note RT_noteOk' }, notice) : null,

          snap.providers.length === 0
            ? h('div', { className: 'RT_note RT_noteWarn' }, t('noProviders'))
            : h(
                React.Fragment,
                null,
                section('autoReview', t('autoReview'), t('autoReviewHint')),
                section('compact', t('compact'), t('compactHint')),
              ),

          h(
            'div',
            { className: 'RT_footer' },
            h(
              'div',
              { className: 'RT_footerLeft' },
              h('div', null, t('defaultsNote')),
              snap.patchPath !== null ? h('div', null, `${snap.rowId} · ${snap.patchPath}`) : null,
            ),
            h(
              'div',
              { className: 'RT_actions' },
              h(
                'button',
                {
                  className: 'RT_btn RT_btnDanger',
                  disabled: busy || !snap.editable,
                  title: t('resetHint'),
                  onClick: reset,
                },
                confirmReset ? t('confirmReset') : t('reset'),
              ),
              h('button', { className: 'RT_btn RT_btnPrimary', disabled: !canSave || !snap.editable, onClick: save }, busy ? t('loading') : t('save')),
            ),
          ),
        ),
      )
    }

    // ── 插件体 ──────────────────────────────────────────────────────────────
    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'review-tune: dictionaries')
        const t = ctx.locale.bind(NS)
        const mount = ctx.remote.$mount(CONTRIBUTION)

        /** 统一的 Remote 调用：异常与 { ok:false } 都收敛成 throw。 */
        const call = async (method, ...args) => {
          await mount
          const remote = ctx.get(`remote.${REMOTE_NS}`)
          if (remote === null || typeof remote !== 'object' || typeof remote[method] !== 'function') {
            throw new Error(`remote.${REMOTE_NS}.${method} is unavailable`)
          }
          const result = await remote[method](...args)
          if (result === null || typeof result !== 'object') throw new Error(`${method}: malformed remote result`)
          if (!result.ok) {
            const detail = result.error ?? {}
            throw new Error(`${detail.message ?? ''}`.trim() || `${method}: unknown error`)
          }
          return result.value
        }

        // 左侧栏入口：order 7，排在 toolbox 之后。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 7,
              label: () => t('nav'),
              locale: NS,
            },
            PanelIcon,
          ),
        )

        // 中央主区整页：key 必须与上面的行 id 相同。
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ t, call }),
            },
            PanelPage,
          ),
        )
      },
    }
  },
})
