/**
 * Browser half of dsh-session-status-title.
 *
 * Registers one page under Settings → 会话状态标题 with the master switch, the
 * retitle cadence, the type emoji vocabulary and the length budget. Values
 * live in the row's own config and are saved through the Host route that
 * index.js registers; saving reloads that row, so the page re-reads the
 * effective values after each save.
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-status-title',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const URL = '/plugins/dsh-session-status-title/config.json'
    const NS = 'session-status-title'

    /**
     * Read one route response. The host answers this path only while the plugin
     * row is active; a cold start or a disabled row yields the app's HTML 404
     * instead of JSON, and a bare response.json() would then fail with an
     * unhelpful "Unexpected end of JSON input".
     */
    async function readJson(response) {
      const text = await response.text()
      try {
        return { payload: JSON.parse(text), status: response.status }
      } catch {
        const hint = response.status === 404
          ? '插件未激活或刚重启，路由还没挂上'
          : '返回的不是 JSON（HTTP ' + response.status + '）'
        throw new Error(hint)
      }
    }

    const TEXT = {
      zh: {
        nav: '会话状态标题',
        title: '带类型表情的会话标题',
        intro: '根据整段对话自动生成「一个类型表情 + 内容」的标题，例如 💻 DSH 自动改名插件。表情比文字前缀省地方，内容能多显示一截。',
        enabled: '启用自动命名',
        enabledHint: '关闭后不再改写任何标题，已有标题保持不变，也不再产生辅助模型请求。',
        cadence: '重新命名的时机',
        everyPrompt: '每条新消息都评估',
        everyN: '每隔 N 条消息再评估一次',
        everyNHint: '第一次有内容的提问总会立即命名；之后每攒够这么多条有内容的消息才再改一次，能省掉大部分辅助请求。',
        firstAlways: '第一次命名不受这里影响：会话一出现真正的问题就会立即画一次标题。',
        ackIgnored: '「继续」「谢谢」这类消息不计入间隔，也不会触发请求。',
        preserve: '话题没变就保持原标题',
        preserveHint: '关闭后每次触发都会重写标题，哪怕话题没变。',
        skipAck: '「继续」「谢谢」这类消息不改名',
        skipAckHint: '这类消息不可能改变话题，直接沿用当前标题，不发起模型请求。',
        style: '标题格式',
        kinds: '类型表情',
        kindsHint: '写法：名称:表情。模型只能从名称里挑，标题里显示表情；留空则显示名称本身。',
        length: '标题总长度（中文字）',
        lengthHint: '含类型表情的整条标题上限，超出会被截断。',
        language: '标题语言',
        auto: '跟随对话',
        zhOnly: '始终中文',
        enOnly: '始终英文',
        window: '参与命名的消息条数',
        windowHint: '最早的发言永远保留作为锚点，其余取最近的若干条。',
        workspaces: '哪些工作区使用',
        workspacesHint: '只对勾选的工作区自动改名，其它工作区保持宿主默认标题。子目录算在所属工作区内。',
        wsAll: '所有工作区',
        wsOnly: '只用在这些工作区',
        wsExcept: '除了这些工作区',
        wsNone: '还没有可用的工作区，先打开一个工作区再回来设置。',
        wsMissing: '这个工作区不在当前列表里，可能已被移除：',
        keywordRules: '关键词锁定',
        keywordRulesHint: '每行一条「关键词:类型」。对话里出现这个关键词时，类型一定用它，不问模型。例：论文:写作',
        keywordRulesEmpty: '还没有规则，标题类型完全由模型决定。',
        resetWorkspace: '重置某个工作区的对话命名',
        resetWorkspaceHint: '选一个工作区后一键重置：把该工作区下所有对话的现有标题清空重来，按当前配置重新生成标题。用于批量修复命名失败、停在首句截断的旧对话；手动改过名的对话也会被重置。',
        pickWorkspace: '请选择工作区…',
        noWorkspaceChoices: '还没有可用的工作区。',
        resetWorkspaceButton: '一键重置该工作区全部对话命名',
        resetWorkspaceRunning: '正在重置…',
        resetWorkspaceDone: '重置完成',
        resetWorkspaceError: '重置失败：',
        batchProcessed: '已处理',
        batchOk: '成功',
        batchSkipped: '跳过',
        batchFailed: '失败',
        batchRefreshTip: '完成后刷新页面，侧栏就会显示新标题。',
        batchBackup: '原会话日志与标题缓存已备份到：',
        batchNone: '这个工作区里没有找到对话。',
        skipNoPrompt: '没有可命名的用户发言',
        skipNoRoute: '没有可用的模型路由',
        skipNoLog: '找不到会话日志',
        notices: '最近的改名',
        noticesEmpty: '还没有改名记录。',
        noticeCreated: '新建',
        noticeUpdated: '更新',
        noticeReset: '重置',
        preview: '预览',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        reset: '恢复默认',
        loading: '读取中…',
        failed: '读取失败',
        noEditor: '这个 profile 不支持保存配置，只能改 cordis.patch.yml。',
        saveFailed: '保存失败',
        note: '保存会重载插件行，之后从下一条消息开始生效。手动改过名的会话不会被覆盖。',
      },
      en: {
        nav: 'Status titles',
        title: 'Session titles with status',
        intro: 'Builds "type emoji + content" titles from the whole conversation, e.g. 💻 DSH auto-rename plugin. An emoji takes far less room than a text prefix.',
        enabled: 'Automatic renaming',
        enabledHint: 'When off, no title is rewritten and no auxiliary model request is made.',
        cadence: 'When to retitle',
        everyPrompt: 'Evaluate every new message',
        everyN: 'Evaluate every N messages',
        everyNHint: 'The first real question is always titled at once; after that, wait for this many new messages before retitling, which saves most auxiliary requests.',
        firstAlways: 'The first naming ignores this: a session gets its title as soon as it has a real question.',
        ackIgnored: 'Messages like "thanks" or "continue" neither count towards the interval nor trigger a request.',
        preserve: 'Keep the title while the topic is unchanged',
        preserveHint: 'Turn off to rewrite on every trigger even when the topic is unchanged.',
        skipAck: 'Ignore acknowledgements',
        skipAckHint: 'Messages like "thanks" or "continue" cannot change the topic, so no request is made.',
        style: 'Title shape',
        kinds: 'Type emoji',
        kindsHint: 'Written as name:emoji. The model picks a name, the title shows the emoji; an entry without an emoji shows the name itself.',
        length: 'Total title length (CJK characters)',
        lengthHint: 'Upper bound for the whole title including the type emoji; longer text is clipped.',
        language: 'Title language',
        auto: 'Follow the conversation',
        zhOnly: 'Always Chinese',
        enOnly: 'Always English',
        window: 'Messages sent to the model',
        windowHint: 'The oldest prompt is always kept as an anchor; the rest is the newest window.',
        workspaces: 'Workspaces to rename',
        workspacesHint: 'Only the ticked workspaces are retitled; the rest keep the host default. A subdirectory counts as part of its workspace.',
        wsAll: 'All workspaces',
        wsOnly: 'Only these workspaces',
        wsExcept: 'All except these workspaces',
        wsNone: 'No workspace to choose from yet — open one first.',
        keywordRules: 'Keyword locks',
        keywordRulesHint: 'One "keyword:type" per line. When the keyword appears, that type always wins over the model. Example: 论文:写作',
        keywordRulesEmpty: 'No rules yet — the model picks every type.',
        resetWorkspace: 'Reset conversation names in a workspace',
        resetWorkspaceHint: 'Pick a workspace and reset it in one click: every conversation there is renamed again from scratch with the current settings. Use it to fix conversations stuck on a failed or truncated title. Manually renamed conversations are reset too.',
        pickWorkspace: 'Choose a workspace…',
        noWorkspaceChoices: 'No workspace available yet.',
        resetWorkspaceButton: 'Reset and rename every conversation in this workspace',
        resetWorkspaceRunning: 'Resetting…',
        resetWorkspaceDone: 'Reset finished',
        resetWorkspaceError: 'Reset failed: ',
        batchProcessed: 'processed',
        batchOk: 'ok',
        batchSkipped: 'skipped',
        batchFailed: 'failed',
        batchRefreshTip: 'Refresh the page when it finishes to see the new titles in the sidebar.',
        batchBackup: 'Original session logs and title caches were backed up to: ',
        batchNone: 'No conversations were found in this workspace.',
        skipNoPrompt: 'no human prompt to name',
        skipNoRoute: 'no model route available',
        skipNoLog: 'session log not found',
        notices: 'Recent renames',
        noticesEmpty: 'No renames yet.',
        noticeCreated: 'created',
        noticeUpdated: 'updated',
        noticeReset: 'reset',
        preview: 'Preview',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        reset: 'Restore defaults',
        loading: 'Loading…',
        failed: 'Could not load',
        noEditor: 'This profile cannot save configuration; edit cordis.patch.yml instead.',
        saveFailed: 'Save failed',
        note: 'Saving reloads the plugin row and applies from the next message. Sessions you renamed by hand are never overwritten.',
      },
    }

    const DEFAULTS = {
      enabled: true,
      trigger: 'every-n',
      everyNPrompts: 3,
      preserveAccurateTitle: true,
      skipAcknowledgements: true,
      language: 'auto',
      maxTitleCjkCharacters: 16,
      targetWords: 6,
      maxMessages: 12,
      statusKinds: '开发:💻、排查:🔍、写作:📝、调研:🔬、咨询:💬、运维:⚙️',
      workspaceMode: 'all',
      workspaces: [],
      keywordRules: '',
      maxRetries: 1,
    }

    /** Local mirror of core.js, for the live preview only. */
    const WIDE = /[\u00b7\u1100-\u115f\u2600-\u27bf\u2b00-\u2bff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\p{Extended_Pictographic}]/u
    const ZERO = /^[\u200d\ufe0e\ufe0f]$/u
    function width(text) {
      let sum = 0
      for (const char of String(text)) {
        if (ZERO.test(char)) continue
        sum += WIDE.test(char) ? 1 : 0.5
      }
      return sum
    }
    function entriesOf(value) {
      return String(value ?? '')
        .split(/[,，、|/]/u)
        .map(item => item.trim())
        .filter(Boolean)
        .map(item => {
          const index = item.search(/[:：]/u)
          if (index < 0) return { label: item, glyph: item }
          return { label: item.slice(0, index).trim(), glyph: item.slice(index + 1).trim() }
        })
        .filter(entry => entry.label.length > 0)
    }
    function previewTitle(draft) {
      const kinds = entriesOf(draft.statusKinds)
      const kind = kinds[0]?.glyph ?? ''
      const prefix = kind ? kind + ' ' : ''
      const budget = Math.max(2, (draft.maxTitleCjkCharacters ?? 16) - width(prefix))
      const sample = draft.language === 'en' ? 'Session title plugin' : 'DSH 自动改名插件'
      let body = ''
      for (const char of sample) {
        if (width(body + char) > budget) break
        body += char
      }
      return prefix + body
    }

    function styles() {
      return {
        page: {
          display: 'flex', flexDirection: 'column', gap: 20,
          color: 'var(--dsw-alias-label-primary)',
          fontSize: 13, lineHeight: 1.55,
        },
        card: {
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          borderRadius: 10, padding: '14px 16px',
          display: 'flex', flexDirection: 'column', gap: 10,
        },
        heading: { fontSize: 14, fontWeight: 600, margin: 0 },
        intro: { color: 'var(--dsw-alias-label-secondary)', margin: 0 },
        row: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 },
        rowText: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
        label: { fontWeight: 500 },
        hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
        switch: (on) => ({
          appearance: 'none', border: 'none', cursor: 'pointer', flex: 'none',
          width: 40, height: 22, borderRadius: 11, padding: 2, marginTop: 2,
          background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-state-idle-primary)',
          transition: 'background 120ms ease',
          display: 'flex', alignItems: 'center',
        }),
        knob: (on) => ({
          width: 18, height: 18, borderRadius: 9, background: '#fff',
          transform: on ? 'translateX(18px)' : 'translateX(0)',
          transition: 'transform 120ms ease',
        }),
        select: {
          minWidth: 200, padding: '6px 8px', fontSize: 13, borderRadius: 8,
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l2)',
        },
        text: {
          width: 240, padding: '6px 8px', fontSize: 13, borderRadius: 8,
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l2)',
        },
        number: {
          width: 72, padding: '6px 8px', fontSize: 13, borderRadius: 8, textAlign: 'right',
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l2)',
        },
        wsList: {
          display: 'flex', flexDirection: 'column', gap: 6,
          border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
          padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-2)',
        },
        wsItem: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
        wsTitle: { fontWeight: 500, flex: 'none' },
        wsPath: {
          color: 'var(--dsw-alias-label-secondary)', fontSize: 12, minWidth: 0,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        },
        noticeList: {
          display: 'flex', flexDirection: 'column', gap: 4,
          border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
          padding: '8px 10px', background: 'var(--dsw-alias-bg-layer-2)',
        },
        noticeRow: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 },
        noticeTitle: { fontWeight: 500, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        noticeKind: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, flex: 'none' },
        preview: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 13, padding: '8px 10px', borderRadius: 8,
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l1)',
          whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        },
        actions: { display: 'flex', alignItems: 'center', gap: 10 },
        primary: {
          padding: '7px 16px', fontSize: 13, borderRadius: 8, cursor: 'pointer',
          color: '#fff', background: 'var(--dsw-alias-brand-primary)', border: 'none',
        },
        secondary: {
          padding: '7px 14px', fontSize: 13, borderRadius: 8, cursor: 'pointer',
          color: 'var(--dsw-alias-label-primary)', background: 'transparent',
          border: '1px solid var(--dsw-alias-border-l2)',
        },
        status: (kind) => ({
          fontSize: 12,
          color: kind === 'error'
            ? 'var(--dsw-alias-state-error-primary)'
            : kind === 'ok' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
        }),
        note: {
          fontSize: 12, color: 'var(--dsw-alias-label-secondary)',
          borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 10,
        },
      }
    }

    function Switch({ checked, onChange, label }) {
      const s = styles()
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label,
        style: s.switch(checked), onClick: () => onChange(!checked),
      }, h('span', { style: s.knob(checked) }))
    }

    function Row({ label, hint, children }) {
      const s = styles()
      return h('div', { style: s.row },
        h('div', { style: s.rowText },
          h('span', { style: s.label }, label),
          hint ? h('span', { style: s.hint }, hint) : null),
        children)
    }

    /**
     * Tick list of known workspaces.
     *
     * Paths already saved but no longer in the registry stay visible, so a
     * removed workspace is shown as such instead of vanishing silently and
     * leaving a filter the user cannot see or undo.
     */
    function workspacePicker({ t, s, draft, choices, patch }) {
      const selected = Array.isArray(draft.workspaces) ? draft.workspaces : []
      const known = choices.map(choice => choice.path)
      const stale = selected.filter(path => !known.includes(path))
      const rows = [...choices, ...stale.map(path => ({ path, title: path }))]
      const toggle = path => patch({
        workspaces: selected.includes(path)
          ? selected.filter(item => item !== path)
          : [...selected, path],
      })
      if (rows.length === 0) return h('p', { style: s.hint }, t.wsNone)
      return h('div', { style: s.wsList },
        rows.map(row => h('label', { key: row.path, style: s.wsItem },
          h('input', {
            type: 'checkbox',
            checked: selected.includes(row.path),
            onChange: () => toggle(row.path),
            disabled: !draft.enabled,
          }),
          h('span', { style: s.wsTitle }, row.title),
          h('span', { style: s.wsPath }, row.path))))
    }

    /** Human-readable reason for one skipped conversation in a workspace reset. */
    function skipReason(t, reason) {
      if (reason === 'no-human-prompt') return t.skipNoPrompt
      if (reason === 'no-route') return t.skipNoRoute
      if (reason === 'no-log') return t.skipNoLog
      return reason ?? ''
    }

    function SettingsPage(props) {
      const locale = props?.locale ?? 'zh'
      const t = TEXT[locale] ?? TEXT.zh
      const s = styles()
      const [doc, setDoc] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [status, setStatus] = React.useState({ kind: 'idle', text: t.loading })
      const [canSave, setCanSave] = React.useState(true)
      const [choices, setChoices] = React.useState([])
      const [notices, setNotices] = React.useState([])
      const [resetWorkspace, setResetWorkspace] = React.useState('')
      const [startingReset, setStartingReset] = React.useState(false)
      const [resetError, setResetError] = React.useState(null)
      const [job, setJob] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        /** The route can appear a moment after the page mounts; retry before failing. */
        const load = async (attempt) => {
          try {
            const response = await fetch(URL, { cache: 'no-store' })
            const { payload } = await readJson(response)
            if (!alive) return
            if (!response.ok) throw new Error(payload?.error ?? ('HTTP ' + response.status))
            setDoc(payload.config)
            setDraft(payload.config)
            setCanSave(payload.canSave !== false)
            const workspaceChoices = Array.isArray(payload.workspaceChoices) ? payload.workspaceChoices : []
            setChoices(workspaceChoices)
            if (Array.isArray(payload.notices)) setNotices(payload.notices)
            if (payload.resetJob !== undefined) setJob(payload.resetJob)
            if (workspaceChoices.length === 1) setResetWorkspace(current => current || workspaceChoices[0].path)
            setStatus({ kind: 'idle', text: '' })
          } catch (error) {
            if (!alive) return
            if (attempt < 3) {
              setTimeout(() => { if (alive) load(attempt + 1) }, 700)
              return
            }
            setStatus({ kind: 'error', text: t.failed + ': ' + error.message })
          }
        }
        load(0)
        return () => { alive = false }
      }, [])

      // Renames and the workspace reset job happen in the background, so the page polls.
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const response = await fetch(URL, { cache: 'no-store' })
            const { payload } = await readJson(response)
            if (!alive || !response.ok) return
            if (Array.isArray(payload.notices)) setNotices(payload.notices)
            if (payload.resetJob !== undefined) setJob(payload.resetJob)
          } catch {
            /* the page keeps the last list; the next tick tries again */
          }
        }
        const timer = setInterval(tick, 1500)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      /** Ask the host to reset and re-name every conversation of the chosen workspace. */
      const startReset = async () => {
        if (resetWorkspace === '') {
          setResetError(t.noWorkspaceChoices)
          return
        }
        setStartingReset(true)
        setResetError(null)
        try {
          const response = await fetch(URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'reset-workspace', workspace: resetWorkspace }),
          })
          const { payload } = await readJson(response)
          if (!response.ok) throw new Error(payload?.error ?? ('HTTP ' + response.status))
          if (payload?.ok !== true) throw new Error(payload?.error ?? t.resetWorkspaceError)
          if (payload.resetJob !== undefined) setJob(payload.resetJob)
          if (Array.isArray(payload.workspaceChoices)) setChoices(payload.workspaceChoices)
        } catch (error) {
          setResetError(t.resetWorkspaceError + (error instanceof Error ? error.message : String(error)))
        } finally {
          setStartingReset(false)
        }
      }

      const patch = next => setDraft(current => ({ ...current, ...next }))

      const save = async () => {
        if (draft === null) return
        setStatus({ kind: 'idle', text: t.saving })
        try {
          const response = await fetch(URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(draft),
          })
          const { payload } = await readJson(response)
          if (!response.ok) throw new Error(payload?.error ?? ('HTTP ' + response.status))
          setDoc(payload.config)
          setDraft(payload.config)
          if (Array.isArray(payload.workspaceChoices)) setChoices(payload.workspaceChoices)
          setStatus({ kind: 'ok', text: t.saved })
        } catch (error) {
          setStatus({ kind: 'error', text: t.saveFailed + ': ' + error.message })
        }
      }

      if (draft === null) {
        return h('div', { style: s.page }, h('p', { style: s.status(status.kind) }, status.text))
      }

      const dirty = JSON.stringify(draft) !== JSON.stringify(doc)

      return h('div', { style: s.page },
        h('div', { style: s.card },
          h('h2', { style: s.heading }, t.title),
          h('p', { style: s.intro }, t.intro),
          h('div', { style: s.row },
            h('div', { style: s.rowText },
              h('span', { style: s.label }, t.enabled),
              h('span', { style: s.hint }, t.enabledHint)),
            h(Switch, { checked: draft.enabled, label: t.enabled, onChange: value => patch({ enabled: value }) }))),

        h('div', { style: s.card },
          h(Row, { label: t.cadence, hint: draft.trigger === 'every-n' ? t.everyNHint : null },
            h('select', {
              style: s.select, value: draft.trigger, 'aria-label': t.cadence, disabled: !draft.enabled,
              onChange: event => patch({ trigger: event.target.value }),
            },
              h('option', { value: 'every-prompt' }, t.everyPrompt),
              h('option', { value: 'every-n' }, t.everyN))),
          draft.trigger === 'every-n'
            ? h(Row, { label: t.everyN, hint: t.everyNHint },
              h('input', {
                type: 'number', min: 1, max: 50, style: s.number,
                value: draft.everyNPrompts, 'aria-label': t.everyN, disabled: !draft.enabled,
                onChange: event => patch({ everyNPrompts: Number(event.target.value) }),
              }))
            : null,
          h('p', { style: s.hint }, t.firstAlways),
          h('p', { style: s.hint }, t.ackIgnored),
          h('div', { style: s.row },
            h('div', { style: s.rowText },
              h('span', { style: s.label }, t.preserve),
              h('span', { style: s.hint }, t.preserveHint)),
            h(Switch, {
              checked: draft.preserveAccurateTitle, label: t.preserve,
              onChange: value => patch({ preserveAccurateTitle: value }),
            })),
          h('div', { style: s.row },
            h('div', { style: s.rowText },
              h('span', { style: s.label }, t.skipAck),
              h('span', { style: s.hint }, t.skipAckHint)),
            h(Switch, {
              checked: draft.skipAcknowledgements, label: t.skipAck,
              onChange: value => patch({ skipAcknowledgements: value }),
            }))),

        h('div', { style: s.card },
          h(Row, { label: t.workspaces, hint: t.workspacesHint },
            h('select', {
              style: s.select, value: draft.workspaceMode, 'aria-label': t.workspaces, disabled: !draft.enabled,
              onChange: event => patch({ workspaceMode: event.target.value }),
            },
              h('option', { value: 'all' }, t.wsAll),
              h('option', { value: 'only' }, t.wsOnly),
              h('option', { value: 'except' }, t.wsExcept))),
          draft.workspaceMode === 'all'
            ? null
            : workspacePicker({ t, s, draft, choices, patch })),

        h('div', { style: s.card },
          h('h3', { style: s.heading }, t.style),
          h(Row, { label: t.kinds, hint: t.kindsHint },
            h('input', {
              type: 'text', style: s.text, value: draft.statusKinds, 'aria-label': t.kinds,
              onChange: event => patch({ statusKinds: event.target.value }),
            })),
          h(Row, { label: t.language },
            h('select', {
              style: s.select, value: draft.language, 'aria-label': t.language,
              onChange: event => patch({ language: event.target.value }),
            },
              h('option', { value: 'auto' }, t.auto),
              h('option', { value: 'zh' }, t.zhOnly),
              h('option', { value: 'en' }, t.enOnly))),
          h(Row, { label: t.preview },
            h('div', { style: s.preview }, previewTitle(draft)))),

        h('div', { style: s.card },
          h(Row, { label: t.length, hint: t.lengthHint },
            h('input', {
              type: 'number', min: 6, max: 60, style: s.number,
              value: draft.maxTitleCjkCharacters, 'aria-label': t.length,
              onChange: event => patch({ maxTitleCjkCharacters: Number(event.target.value) }),
            })),
          h(Row, { label: t.window, hint: t.windowHint },
            h('input', {
              type: 'number', min: 1, max: 60, style: s.number,
              value: draft.maxMessages, 'aria-label': t.window,
              onChange: event => patch({ maxMessages: Number(event.target.value) }),
            }))),

        h('div', { style: s.card },
          h('h3', { style: s.heading }, t.keywordRules),
          h('p', { style: s.hint }, t.keywordRulesHint),
          h('textarea', {
            rows: 4,
            style: { ...s.text, width: '100%', minHeight: 84, resize: 'vertical', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
            value: draft.keywordRules ?? '',
            'aria-label': t.keywordRules,
            onChange: event => patch({ keywordRules: event.target.value }),
          }),
          (draft.keywordRules ?? '').trim().length === 0
            ? h('p', { style: s.hint }, t.keywordRulesEmpty)
            : null),

        h('div', { style: s.card },
          h('h3', { style: s.heading }, t.resetWorkspace),
          h('p', { style: s.hint }, t.resetWorkspaceHint),
          h('div', { style: s.actions },
            h('select', {
              style: { ...s.select, minWidth: 0, flex: '1 1 auto' },
              value: resetWorkspace, 'aria-label': t.resetWorkspace,
              disabled: startingReset || (job !== null && job.status === 'running'),
              onChange: event => { setResetWorkspace(event.target.value); setResetError(null) },
            },
              h('option', { value: '', disabled: true }, choices.length === 0 ? t.noWorkspaceChoices : t.pickWorkspace),
              choices.map(choice => h('option', { key: choice.path, value: choice.path }, choice.title + ' — ' + choice.path))),
            h('button', {
              type: 'button', style: s.primary,
              disabled: startingReset || resetWorkspace === '' || (job !== null && job.status === 'running'),
              onClick: () => { void startReset() },
            }, job !== null && job.status === 'running' ? t.resetWorkspaceRunning : t.resetWorkspaceButton)),
          resetError !== null
            ? h('p', { style: s.status('error') }, resetError)
            : null,
          job !== null
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('p', { style: s.status(job.status === 'error' ? 'error' : job.status === 'done' ? 'ok' : 'idle') },
                  (job.status === 'running' ? t.resetWorkspaceRunning : t.resetWorkspaceDone)
                  + ' · ' + t.batchProcessed + ' ' + job.processed + '/' + job.total
                  + ' · ' + t.batchOk + ' ' + job.succeeded
                  + ' · ' + t.batchSkipped + ' ' + job.skipped
                  + ' · ' + t.batchFailed + ' ' + job.failed),
                job.status === 'error' && job.error
                  ? h('p', { style: s.status('error') }, String(job.error))
                  : null,
                job.status === 'done'
                  ? h('p', { style: s.hint }, job.total === 0 ? t.batchNone : t.batchRefreshTip)
                  : null,
                Array.isArray(job.items) && job.items.length > 0
                  ? h('div', { style: { ...s.noticeList, maxHeight: 220, overflowY: 'auto' } },
                    job.items.slice().reverse().map(item => h('div', { key: item.sessionId, style: s.noticeRow },
                      h('span', {
                        style: s.noticeTitle,
                        title: item.status === 'ok' ? (item.before ?? item.after ?? item.sessionId) : (item.error ?? item.reason ?? ''),
                      }, item.status === 'ok'
                        ? (item.after ?? item.before ?? item.sessionId)
                        : item.status === 'failed'
                          ? t.batchFailed + ' · ' + (item.before ?? item.sessionId)
                          : t.batchSkipped + ' · ' + (item.before ?? item.sessionId)),
                      h('span', { style: s.noticeKind },
                        item.status === 'ok'
                          ? t.batchOk
                          : item.status === 'failed'
                            ? (item.error ?? '')
                            : skipReason(t, item.reason)))))
                  : null,
                job.status === 'done' && job.succeeded > 0
                  ? h('p', { style: s.hint }, t.batchBackup + ' ' + job.backupDir)
                  : null)
            : null,
          h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 } },
            h('span', { style: s.label }, t.notices),
            notices.length === 0
              ? h('p', { style: s.hint }, t.noticesEmpty)
              : h('div', { style: s.noticeList },
                notices.slice(0, 10).map(notice => h('div', { key: notice.id, style: s.noticeRow },
                  h('span', { style: s.noticeTitle }, notice.title),
                  h('span', { style: s.noticeKind }, notice.kind === 'created' ? t.noticeCreated : notice.kind === 'reset' ? t.noticeReset : t.noticeUpdated)))))),

        h('div', { style: s.actions },
          h('button', {
            type: 'button', style: s.primary,
            disabled: !canSave || !dirty || status.text === t.saving,
            onClick: save,
          }, status.text === t.saving ? t.saving : t.save),
          h('button', {
            type: 'button', style: s.secondary,
            onClick: () => patch(DEFAULTS),
          }, t.reset),
          h('span', { style: s.status(status.kind) }, status.text)),

        !canSave ? h('p', { style: s.status('error') }, t.noEditor) : null,
        h('p', { style: s.note }, t.note))
    }

    return {
      // Only slots is a hard requirement: without it there is no settings page
      // at all. sessions/uiSession are read lazily through ctx.get(), so a
      // profile that lacks one still shows the page.
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: NS,
          order: 56,
          label: () => TEXT.zh.nav,
        }, SettingsPage))
      },
    }
  },
})
