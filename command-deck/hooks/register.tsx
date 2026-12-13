import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type {
  Attention,
  ErrRow,
  PrRow,
  SectionCfg,
  SectionInfo,
  Sections,
  SessionRow,
  Targets,
} from '../types'

const PANE = 'command-deck'
const POLL_MS = 20000
const MAX_PR_LOOKUPS = 8
const UNGROUPED = '__ungrouped__'
const CFG_KEY = 'sectionCfg'

const emptyTargets: Targets = { presets: [], hosts: [], folders: [] }
const emptyAttention: Attention = { waiting: [], prs: [], errors: [], at: 0 }
const emptySections: Sections = {
  list: [],
  sessions: [],
  targets: emptyTargets,
  at: 0,
}

const attention = atom(
  { plugin: 'command-deck', key: 'attention' } as const,
  emptyAttention,
  { shape: 'att-1' },
)
const sections = atom(
  { plugin: 'command-deck', key: 'sections' } as const,
  emptySections,
  { shape: 'sec-2' },
)
const query = atom({ plugin: 'command-deck', key: 'query' } as const, '')
const busy = atom({ plugin: 'command-deck', key: 'busy' } as const, false)
const expanded = atom(
  { plugin: 'command-deck', key: 'expanded' } as const,
  [] as string[],
)
const picked = atom({ plugin: 'command-deck', key: 'picked' } as const, '')
const moveMode = atom(
  { plugin: 'command-deck', key: 'moveMode' } as const,
  false,
)
const configFor = atom(
  { plugin: 'command-deck', key: 'configFor' } as const,
  '',
)

async function readCfg(
  $: any,
): Promise<Record<string, SectionCfg>> {
  try {
    return ((await $.store.get(CFG_KEY)) as Record<string, SectionCfg>) ?? {}
  } catch {
    return {}
  }
}

async function writeCfg(
  $: any,
  sectionId: string,
  patch: Partial<SectionCfg>,
): Promise<void> {
  const all = await readCfg($)
  all[sectionId] = { env: 'local', folder: '', ...all[sectionId], ...patch }
  await $.store.set(CFG_KEY, all)
}

// Dig a session id out of start_session's result, whatever it calls the field.
function findSessionId(v: any): string | null {
  if (!v || typeof v !== 'object') return null
  for (const k of ['sessionId', 'session_id', 'id']) {
    if (typeof v[k] === 'string' && v[k].startsWith('local_')) return v[k]
  }
  for (const key of Object.keys(v)) {
    const got = findSessionId(v[key])
    if (got) return got
  }
  return null
}

// Call an MCP tool and parse its JSON text payload; null on any failure.
async function callJson(
  $: any,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  try {
    const ran = await $.tool.call({ tool, ...args })
    if (ran?.deny || ran?.isError || typeof ran?.text !== 'string') return null
    return JSON.parse(ran.text)
  } catch {
    return null
  }
}

function toSessionRow(s: any): SessionRow {
  return {
    id: String(s?.sessionId ?? ''),
    title: typeof s?.title === 'string' && s.title ? s.title : '(untitled)',
    state: typeof s?.state === 'string' ? s.state : 'idle',
    section: s?.group?.name ?? null,
    sectionId: s?.group?.id ?? null,
    pinned: Boolean(s?.pinned),
    prNumber: typeof s?.prNumber === 'number' ? s.prNumber : null,
    prState: typeof s?.prState === 'string' ? s.prState : null,
    link: typeof s?.link === 'string' ? s.link : null,
  }
}

function prReasons(st: any): string[] {
  const out: string[] = []
  const failing = Number(st?.checks?.failing ?? 0)
  if (st?.checks?.available && failing > 0) out.push(`${failing} CI fail`)
  if (st?.mergeable === 'CONFLICTING' || st?.mergeStateStatus === 'DIRTY')
    out.push('conflict')
  const review = st?.reviewDecision
  if (review === 'CHANGES_REQUESTED') out.push('changes requested')
  if (review === 'REVIEW_REQUIRED') out.push('review')
  const unresolved = Number(
    st?.unresolvedReviewComments ??
      st?.reviewComments ??
      st?.unresolvedComments ??
      0,
  )
  if (unresolved > 0)
    out.push(`${unresolved} comment${unresolved === 1 ? '' : 's'}`)
  return out
}

async function refresh($: any): Promise<void> {
  if (await read($, busy)) return
  await update($, busy, () => true)
  try {
    const rawSessions = (await callJson(
      $,
      'mcp__ccd_session_mgmt__list_sessions',
      { limit: 50 },
    )) as any[] | null
    const rawSections = (await callJson(
      $,
      'mcp__ccd_sidebar__list_sections',
    )) as any[] | null
    const rawTargets = await callJson($, 'mcp__ccd_session__list_start_targets')
    const targets: Targets = {
      presets: Array.isArray(rawTargets?.presets)
        ? rawTargets.presets.map((p: any) => ({
            name: String(p?.name ?? ''),
            where: String(p?.where ?? ''),
          }))
        : [],
      hosts: Array.isArray(rawTargets?.ssh)
        ? rawTargets.ssh.map((s: any) => ({
            name: String(s?.name ?? ''),
            folders: Array.isArray(s?.recentFolders) ? s.recentFolders : [],
          }))
        : [],
      folders: Array.isArray(rawTargets?.thisComputer?.recentFolders)
        ? rawTargets.thisComputer.recentFolders
        : [],
    }

    const rows: SessionRow[] = Array.isArray(rawSessions)
      ? rawSessions.map(toSessionRow).filter(r => r.id)
      : []

    const list: SectionInfo[] = []
    const seen = new Set<string>()
    if (Array.isArray(rawSections)) {
      for (const s of rawSections) {
        if (s?.kind !== 'manual' || s?.shown === false) continue
        list.push({
          id: String(s.id),
          name: String(s.name ?? ''),
          count: Number(s.session_count ?? 0),
        })
        seen.add(String(s.id))
      }
    }
    for (const r of rows) {
      if (r.sectionId && !seen.has(r.sectionId)) {
        seen.add(r.sectionId)
        list.push({ id: r.sectionId, name: r.section ?? r.sectionId, count: 0 })
      }
    }

    await update($, sections, () => ({
      list,
      sessions: rows,
      targets,
      at: Date.now(),
    }))

    const waiting = rows.filter(
      r => r.state === 'needs_input' || r.state === 'failed',
    )

    const prCandidates = rows
      .filter(r => r.prNumber != null && r.prState === 'OPEN')
      .slice(0, MAX_PR_LOOKUPS)
    const prs: PrRow[] = []
    for (const r of prCandidates) {
      const st = await callJson($, 'mcp__ccd_pr__get_status', {
        session_id: r.id,
      })
      if (!st?.bound || !st?.pr) continue
      const reasons = prReasons(st)
      if (reasons.length === 0) continue
      prs.push({
        id: r.id,
        title: r.title,
        number: Number(st.pr.number ?? r.prNumber),
        url: typeof st.pr.url === 'string' ? st.pr.url : '',
        reasons,
        link: r.link,
      })
    }

    await update($, attention, prev => ({
      waiting,
      prs,
      errors: prev.errors,
      at: Date.now(),
    }))
  } finally {
    await update($, busy, () => false)
  }
}

// Pane-level backgroundColor only paints on a fresh open, so close first.
async function openDeck($: any): Promise<void> {
  try {
    await $.ui.close({ id: PANE })
  } catch {
    // not open yet
  }
  await $.ui.open({
    id: PANE,
    title: 'Command Deck',
    backgroundColor: '#1f1f1f',
    columns: 90,
  })
}

const DOT: Record<string, string> = {
  needs_input: '●',
  failed: '●',
  working: '●',
  unread: '●',
  idle: '·',
}
const DOT_COLOR: Record<string, string | undefined> = {
  needs_input: 'warning',
  failed: 'error',
  working: 'success',
  unread: 'claude',
  idle: 'subtle',
}

export const register: Register = on => {
  let timer: { cancel: () => void } | null = null

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'deck',
      description: 'Open the Command Deck pane (attention + section search)',
    })
    await openDeck($)

    if (timer) timer.cancel()
    timer = $.clock.every(POLL_MS, () => void refresh($))
    void refresh($)

    return next(e)
  })

  on('command.run', { command: 'deck' }, async $ => {
    await openDeck($)
    void refresh($)
    return { text: 'Command Deck pane opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    try {
      const text =
        typeof (ran as any)?.text === 'string' ? (ran as any).text : ''
      // Skip self-noise: prompts the user dismissed, not real failures.
      const isNoise =
        e.tool === 'AskUserQuestion' ||
        /doesn't want to proceed|was rejected|user (rejected|cancel)/i.test(text)
      if (ran && (ran as any).isError && !isNoise) {
        const err: ErrRow = {
          id: e.tool_use_id,
          tool: e.tool,
          text: text.replace(/\s+/g, ' ').trim().slice(0, 120),
          at: Date.now(),
        }
        await update($, attention, prev => ({
          ...prev,
          errors: [...prev.errors, err].slice(-30),
        }))
      }
    } catch {
      // never let bookkeeping break a tool call
    }
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
    const att = await read($, attention)
    const sec = await read($, sections)
    const qRaw = await read($, query)
    const q = qRaw.trim().toLowerCase()
    const working = await read($, busy)
    const exp = await read($, expanded)
    const pick = await read($, picked)
    const inMove = await read($, moveMode)
    const cfgForId = await read($, configFor)
    const cfgAll = await readCfg($)

    const open = (id: string) =>
      void $.tool.call({
        tool: 'mcp__ccd_window__open_session_in',
        session_id: id,
        target: 'split',
      })

    const moveTo = async (sectionId: string | null, sessionId: string) => {
      await $.tool.call({
        tool: 'mcp__ccd_sidebar__move_sessions',
        session_ids: [sessionId],
        section_id: sectionId ?? 'sessions',
      })
      await update($, picked, () => '')
      void refresh($)
    }

    // Ask for a task brief in a modal, then start + file a session.
    const createInSection = async (sectionId: string, sectionName: string) => {
      const task = (
        await $.ui.ask(`New session in "${sectionName}" — type the task below`, {
          header: 'New session',
          options: ['Cancel'],
        })
      )?.trim()
      if (!task || ['Cancel', 'Yes', 'No', ''].includes(task)) return
      await startInSection(sectionId, task, sectionName)
    }

    const startInSection = async (
      sectionId: string,
      brief: string,
      sectionName: string,
    ) => {
      const task = brief.trim()
      if (!task) return
      const name = sectionName || sec.list.find(x => x.id === sectionId)?.name || ''
      const title = task.slice(0, 55)
      const background =
        `Created from the Command Deck pane, filed under the "${name}" ` +
        `sidebar section. Standalone task, no prior conversation context. ` +
        `Goal: ${task}`
      const cfg = cfgAll[sectionId]
      const env = cfg?.env || 'local'
      const folder = cfg?.folder || ''
      const args: Record<string, unknown> = {
        tool: 'mcp__ccd_session__start_session',
        initiation: 'user_asked',
        context: 'fresh',
        title,
        prompt: task,
        background,
      }
      if (env.startsWith('preset:')) {
        args.preset = env.slice(7)
      } else if (env.startsWith('ssh:')) {
        args.target = 'ssh'
        args.host = env.slice(4)
        if (folder) args.cwd = folder
      } else if (folder) {
        args.cwd = folder
      }
      const ran = await $.tool.call(args)
      try {
        const parsed =
          typeof (ran as any)?.text === 'string'
            ? JSON.parse((ran as any).text)
            : null
        const id = findSessionId(parsed)
        if (id) {
          await $.tool.call({
            tool: 'mcp__ccd_sidebar__move_sessions',
            session_ids: [id],
            section_id: sectionId,
          })
        }
      } catch {
        // session still started; filing just didn't happen
      }
      void refresh($)
    }

    // ── group matches by section id ──
    const matches = sec.sessions.filter(s => {
      if (!q) return true
      return (
        s.title.toLowerCase().includes(q) ||
        (s.section ?? '').toLowerCase().includes(q)
      )
    })
    const groups = new Map<
      string,
      { name: string; sectionId: string | null; rows: SessionRow[] }
    >()
    for (const s of matches) {
      const key = s.sectionId ?? UNGROUPED
      const g = groups.get(key) ?? {
        name: s.section ?? 'Ungrouped',
        sectionId: s.sectionId,
        rows: [],
      }
      g.rows.push(s)
      groups.set(key, g)
    }
    const groupKeys = [...groups.keys()].sort((a, b) =>
      groups.get(a)!.name.localeCompare(groups.get(b)!.name),
    )

    const pickedRow = pick ? sec.sessions.find(s => s.id === pick) : undefined
    const rows = e.viewport?.rows ?? 30

    // config panel data
    const cfgName = cfgForId
      ? sec.list.find(x => x.id === cfgForId)?.name ?? ''
      : ''
    const cur: SectionCfg = cfgAll[cfgForId] ?? { env: 'local', folder: '' }
    const tg = sec.targets ?? emptyTargets
    const envOptions = [
      { value: 'local', label: 'This computer (local)' },
      ...tg.hosts.map(h => ({
        value: 'ssh:' + h.name,
        label: h.name + ' (ssh)',
      })),
      ...tg.presets.map(p => ({
        value: 'preset:' + p.name,
        label: p.name + (p.where ? ' — ' + p.where : ''),
      })),
    ]
    const folderOptions = [
      { value: '', label: '(environment default)' },
      ...tg.folders.map(f => ({ value: f, label: f })),
      ...tg.hosts.flatMap(h =>
        h.folders.map(f => ({ value: f, label: f + '  (' + h.name + ')' })),
      ),
    ]

    const toggle = (key: string) =>
      void update($, expanded, list =>
        list.includes(key) ? list.filter(k => k !== key) : [...list, key],
      )

    const nothing =
      att.waiting.length === 0 && att.prs.length === 0 && att.errors.length === 0

    const sessionRow = (s: SessionRow) => (
      <Button
        key={'row:' + s.id}
        plain
        label={s.title}
        onPress={() =>
          inMove ? void update($, picked, () => s.id) : open(s.id)
        }
      >
        <Text>{'    '}</Text>
        <Text color={pick === s.id ? 'claude' : DOT_COLOR[s.state]}>
          {(pick === s.id ? '▸' : DOT[s.state] ?? '·') + ' '}
        </Text>
        <Text dimColor={inMove && pick !== s.id}>{s.title}</Text>
        {s.prNumber ? <Text dimColor>{'  #' + s.prNumber}</Text> : null}
      </Button>
    )

    return (
      <Box
        flexDirection="column"
        backgroundColor="#1f1f1f"
        width="100%"
        height="100%"
        minHeight={rows}
        marginX={-2}
        marginY={-1}
        paddingX={3}
        paddingY={1}
      >
        {/* ── attention ── */}
        <Box justifyContent="space-between">
          <Box>
            <Text dimColor>NEEDS ATTENTION</Text>
            <Text dimColor>{working ? '  …' : ''}</Text>
          </Box>
          <Button
            key="refresh"
            label="⟳"
            plain
            hotkey="r"
            dimColor
            hover={{ dimColor: false, color: 'text', scope: 'ctrls' }}
            onPress={() => void refresh($)}
          />
        </Box>

        {nothing ? (
          <Box
            borderStyle="round"
            borderColor="#333333"
            paddingX={1}
            marginTop={1}
          >
            <Text dimColor>nothing needs you</Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1} gap={1}>
            {att.waiting.map(s => (
              <Box
                key={'w:' + s.id}
                borderStyle="round"
                borderColor="#333333"
                paddingX={1}
              >
                <Button
                  key={'wb:' + s.id}
                  plain
                  label={s.title}
                  onPress={() => open(s.id)}
                >
                  <Text color={s.state === 'failed' ? 'error' : 'warning'}>
                    {'● '}
                  </Text>
                  <Text>{s.title}</Text>
                  <Text dimColor>{'   ' + s.state}</Text>
                </Button>
              </Box>
            ))}
            {att.prs.map(p => (
              <Box
                key={'pr:' + p.id}
                borderStyle="round"
                borderColor="#333333"
                paddingX={1}
              >
                <Button
                  key={'prb:' + p.id}
                  plain
                  label={'#' + p.number + ' ' + p.title}
                  onPress={() => open(p.id)}
                >
                  <Text color="error">{'● '}</Text>
                  <Text dimColor>{'#' + p.number + ' '}</Text>
                  <Text>{p.title}</Text>
                  <Text color="error">{'   ' + p.reasons.join(', ')}</Text>
                </Button>
              </Box>
            ))}
            {att.errors.slice(-4).map(err => (
              <Box
                key={err.id}
                borderStyle="round"
                borderColor="#333333"
                paddingX={1}
              >
                <Text dimColor>{'✗ ' + err.tool + ': ' + err.text}</Text>
              </Box>
            ))}
          </Box>
        )}

        {/* ── sections header + controls (icons; reveal on hover) ── */}
        <Box justifyContent="space-between" marginTop={1}>
          <Text dimColor>SECTIONS</Text>
          <Box>
            <Button
              key="collapse-all"
              label="⊟"
              plain
              dimColor
              hover={{ dimColor: false, color: 'text', scope: 'ctrls' }}
              onPress={() => void update($, expanded, () => [])}
            />
            <Text dimColor>{'  '}</Text>
            <Button
              key="expand-all"
              label="⊞"
              plain
              dimColor
              hover={{ dimColor: false, color: 'text', scope: 'ctrls' }}
              onPress={() => void update($, expanded, () => groupKeys)}
            />
            <Text dimColor>{'  '}</Text>
            <Button
              key="move-mode"
              plain
              label="move"
              onPress={() => {
                void update($, moveMode, m => !m)
                void update($, picked, () => '')
              }}
            >
              <Text
                color={inMove ? 'claude' : undefined}
                dimColor={!inMove}
                hover={{ dimColor: false, color: 'text', scope: 'ctrls' }}
              >
                ⇅
              </Text>
            </Button>
          </Box>
        </Box>

        {/* ── move banner ── */}
        {inMove && pickedRow ? (
          <Box>
            <Text color="claude">{'moving: ' + pickedRow.title + '  '}</Text>
            <Button
              key="ungroup"
              label="ungroup"
              plain
              onPress={() => void moveTo(null, pickedRow.id)}
            />
            <Text dimColor>{'  '}</Text>
            <Button
              key="cancel-move"
              label="cancel"
              plain
              onPress={() => void update($, picked, () => '')}
            />
          </Box>
        ) : inMove ? (
          <Text dimColor>{'pick a session, then a section'}</Text>
        ) : null}

        {/* ── section settings panel ── */}
        {cfgForId ? (
          <Box flexDirection="column">
            <Text color="claude">{'⚙ ' + cfgName + ' — default start'}</Text>
            <Select
              key="cfg-env"
              label="env "
              options={envOptions}
              value={cur.env}
              onSelect={(v: string) => void writeCfg($, cfgForId, { env: v })}
            />
            {cur.env.startsWith('preset:') ? (
              <Text dimColor>{'  folder comes from the preset'}</Text>
            ) : (
              <Select
                key="cfg-folder"
                label="dir "
                options={folderOptions}
                value={cur.folder}
                onSelect={(v: string) =>
                  void writeCfg($, cfgForId, { folder: v })
                }
              />
            )}
            <Button
              key="cfg-done"
              label="done"
              plain
              onPress={() => void update($, configFor, () => '')}
            />
          </Box>
        ) : null}

        {/* ── search ── */}
        <Box marginTop={1}>
          <Input
            key="search"
            placeholder="Search sessions…"
            value={qRaw}
            submitLabel="filter"
            onInput={(value: string) => void update($, query, () => value)}
            onSubmit={(value: string) => void update($, query, () => value)}
          />
        </Box>

        {matches.length === 0 ? (
          <Text dimColor>
            {sec.sessions.length === 0 ? '  loading…' : '  no matches'}
          </Text>
        ) : (
          groupKeys.map(key => {
            const g = groups.get(key)!
            const isExp = q ? true : exp.includes(key)
            return (
              <Box
                key={'g:' + key}
                flexDirection="column"
                marginBottom={isExp ? 1 : 0}
              >
                <Box key={'hb:' + key}>
                  <Button
                    key={'h:' + key}
                    plain
                    label={g.name}
                    onPress={() => toggle(key)}
                  >
                    <Text dimColor>
                      {(isExp ? '▾ ' : '▸ ') + g.name + '  ' + g.rows.length}
                    </Text>
                  </Button>
                  {inMove && pick && g.sectionId ? (
                    <Button
                      key={'mv:' + key}
                      label="  → here"
                      plain
                      onPress={() => void moveTo(g.sectionId, pick)}
                    />
                  ) : null}
                  {!inMove && g.sectionId ? (
                    <Button
                      key={'add:' + key}
                      label="  +"
                      plain
                      dimColor
                      hover={{ dimColor: false, color: 'success' }}
                      onPress={() =>
                        void createInSection(g.sectionId as string, g.name)
                      }
                    />
                  ) : null}
                  {!inMove && g.sectionId ? (
                    <Button
                      key={'cog:' + key}
                      label="  ⚙"
                      plain
                      dimColor
                      hover={{ dimColor: false, color: 'text' }}
                      onPress={() =>
                        void update($, configFor, () => g.sectionId as string)
                      }
                    />
                  ) : null}
                </Box>
                {isExp ? g.rows.map(s => sessionRow(s)) : null}
              </Box>
            )
          })
        )}

        {matches.length > 0 ? (
          <Text dimColor>
            {'  ' +
              matches.length +
              ' session' +
              (matches.length === 1 ? '' : 's') +
              ' · ' +
              groupKeys.length +
              ' section' +
              (groupKeys.length === 1 ? '' : 's')}
          </Text>
        ) : null}
      </Box>
    )
  })
}
