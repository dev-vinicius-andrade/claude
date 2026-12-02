import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BgTask } from '../types'

const PANE = 'bg-output'
const TITLE = 'Background output'
const POLL_MS = 2000
const TAIL_BYTES = 48 * 1024
const KEPT_TASKS = 30
const SHORT_LINES = 30
const LONG_LINES = 400

// Change the tag when BgTask's fields change: it declines what an earlier
// version stored, which outlives a reload.
const tasks = atom({ plugin: 'bg-output', key: 'tasks' } as const, [], {
  shape: 'tasks-1',
})
const selected = atom({ plugin: 'bg-output', key: 'selected' } as const, '')
const isExpanded = atom(
  { plugin: 'bg-output', key: 'isExpanded' } as const,
  false,
)
const now = atom({ plugin: 'bg-output', key: 'now' } as const, 0)

// The tool's own answer names the file: "Output is being written to: <path>".
const OUTPUT_PATH = /Output is being written to:\s*(.+?\.output)/
// A pipe into a filter that prints only at its end, or only matching lines.
const FILTERED = /\|\s*(grep|head|tail|cut|sort|uniq|awk|sed|wc|Select-String|Select-Object)\b/

let isPolling = false

/** What a terminal would show of `raw`, with only tab and newline left. */
const clean = (raw: string, isCut: boolean): string => {
  const lines = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, '')
    .split('\n')
    .map(line => {
      const whole = line.replace(/\r+$/, '')
      const at = whole.lastIndexOf('\r')

      return (at < 0 ? whole : whole.slice(at + 1)).replace(
        /[\u0000-\u0008\u000b-\u001f\u007f]/g,
        '',
      )
    })

  // A range read starts mid-line: drop the piece.
  return (isCut ? lines.slice(1) : lines).join('\n').replace(/\n+$/, '')
}

const span = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`

  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

const folderOf = (path: string): string =>
  path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)

const tagOf = (text: string, tag: string): string =>
  new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1]?.trim() ?? ''

const open = ($: EngineInterface) => $.ui.open({ id: PANE, title: TITLE })

/** Starts following a command the engine just moved to the background. */
const track = async (
  $: EngineInterface,
  call: { id: string; tool: string; command: string; description: string },
  answer: string,
): Promise<void> => {
  const list = await read($, tasks)
  if (list.some(task => task.id === call.id)) return
  // A command backgrounded later (a timeout, ctrl+b) may not name its file:
  // every task of the session writes beside the others.
  const sibling = list.find(task => task.outputPath !== '')
  const outputPath =
    OUTPUT_PATH.exec(answer)?.[1] ??
    (sibling ? `${folderOf(sibling.outputPath)}${call.id}.output` : '')
  const startedAt = await $.clock.now()
  const task: BgTask = {
    ...call,
    outputPath,
    startedAt,
    endedAt: 0,
    status: 'running',
    summary: '',
    tail: '',
    size: 0,
    isSettled: false,
  }
  await update($, tasks, held =>
    held.some(one => one.id === task.id)
      ? held
      : [...held, task].slice(-KEPT_TASKS),
  )
  await update($, selected, () => task.id)
  await update($, now, () => startedAt)
  void open($)
}

/** Records how a followed task ended; its last bytes are read by the poller. */
const settle = async (
  $: EngineInterface,
  id: string,
  status: string,
  summary: string,
): Promise<void> => {
  if (id === '') return
  const endedAt = await $.clock.now()
  await update($, tasks, held =>
    held.map(task =>
      task.id === id && task.status === 'running'
        ? { ...task, status, summary, endedAt, isSettled: false }
        : task,
    ),
  )
}

/** Reads the end of each open task's output file when it grew. */
const poll = async ($: EngineInterface): Promise<void> => {
  if (isPolling) return
  isPolling = true
  try {
    const list = await read($, tasks)
    const pending = list.filter(
      task => !task.isSettled && task.outputPath !== '',
    )
    if (pending.length === 0) return
    const patches = new Map<string, Partial<BgTask>>()
    for (const task of pending) {
      const isDone = task.status !== 'running'
      const stat = await $.fs.stat(task.outputPath).catch(() => undefined)
      if (stat === undefined || stat.size === task.size) {
        if (isDone) patches.set(task.id, { isSettled: true })
        continue
      }
      const offset = Math.max(0, stat.size - TAIL_BYTES)
      const raw =
        stat.size === 0
          ? ''
          : await $.fs
              .read(task.outputPath, { offset, length: stat.size - offset })
              .catch(() => undefined)
      if (raw === undefined) continue
      patches.set(task.id, { size: stat.size, tail: clean(raw, offset > 0) })
    }
    if (patches.size > 0) {
      await update($, tasks, held =>
        held.map(task =>
          patches.has(task.id) ? { ...task, ...patches.get(task.id) } : task,
        ),
      )
    }
    if (list.some(task => task.status === 'running')) {
      const time = await $.clock.now()
      await update($, now, () => time)
    }
  } finally {
    isPolling = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'bg-output',
      description: 'Show the live output of background commands in a pane',
    })
    $.clock.every(POLL_MS, () => {
      void poll($).catch(() => undefined)
    })
    const list = await read($, tasks)
    if (list.length > 0) void open($)

    return next(e)
  })

  on('command.run', { command: 'bg-output' }, async $ => {
    await open($)

    return { text: 'Background output pane opened.' }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    const id =
      ran.deny === undefined && ran.isError !== true
        ? ran.result.backgroundTaskId
        : undefined
    if (id !== undefined) {
      await track(
        $,
        {
          id,
          tool: 'Bash',
          command: e.command,
          description: e.description ?? '',
        },
        ran.text ?? '',
      ).catch(() => undefined)
    }

    return ran
  })

  on('tool.call', { tool: 'PowerShell' }, async ($, e, next) => {
    const ran = await next(e)
    const id =
      ran.deny === undefined && ran.isError !== true
        ? ran.result.backgroundTaskId
        : undefined
    if (id !== undefined) {
      await track(
        $,
        {
          id,
          tool: 'PowerShell',
          command: e.command,
          description: e.description ?? '',
        },
        ran.text ?? '',
      ).catch(() => undefined)
    }

    return ran
  })

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) {
      await settle($, e.task_id ?? e.shell_id ?? '', 'killed', '').catch(
        () => undefined,
      )
    }

    return ran
  })

  // The engine tells the model a task ended with a notification row; the same
  // row tells the pane.
  on('session.append', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      const text = e.message.content
        .map(block => (block.type === 'text' ? block.text : ''))
        .join('\n')
      await settle(
        $,
        tagOf(text, 'task-id'),
        tagOf(text, 'status') || 'completed',
        tagOf(text, 'summary'),
      ).catch(() => undefined)
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Code } = $.ui.resolve(e)
    const list = await read($, tasks)
    const pick = await read($, selected)
    const isLong = await read($, isExpanded)
    const time = (await read($, now)) || (await $.clock.now())
    const running = list.filter(task => task.status === 'running')
    const task = list.find(one => one.id === pick) ?? list[list.length - 1]

    if (task === undefined) {
      return (
        <Box flexDirection="column">
          <Text dimColor>
            No background commands yet. One started with run_in_background
            (Bash or PowerShell) shows here with its live output.
          </Text>
        </Box>
      )
    }

    const lines = task.tail === '' ? [] : task.tail.split('\n')
    const isRunning = task.status === 'running'
    const ran = span((isRunning ? time : task.endedAt) - task.startedAt)
    const tint = isRunning
      ? 'yellow'
      : task.status === 'completed'
        ? 'green'
        : 'red'

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={tint}>{task.status}</Text> {ran}
            {running.length > 1 ? `  (+${running.length - 1} running)` : ''}
          </Text>
          <Text dimColor wrap="truncate-end">
            {lines[lines.length - 1] ?? task.description ?? task.command}
          </Text>
        </Box>
      )
    }

    const room = isLong
      ? LONG_LINES
      : Math.max(8, Math.min(SHORT_LINES, (e.viewport?.rows ?? 40) - 12))
    const shown = lines.slice(-room)
    const hidden = lines.length - shown.length

    return (
      <Box flexDirection="column">
        {list.length > 1 && (
          <Box flexDirection="column" marginBottom={1}>
            {list.slice(-8).map(one => (
              <Button
                key={`task-${one.id}`}
                plain
                dimColor={one.id !== task.id}
                onPress={() => update($, selected, () => one.id)}
              >
                {one.id === task.id ? '> ' : '  '}
                {one.status === 'running' ? 'runs' : one.status}{' '}
                {(one.description || one.command).slice(0, 60)}{' '}
                <Text dimColor>
                  {span(
                    (one.status === 'running' ? time : one.endedAt) -
                      one.startedAt,
                  )}
                </Text>
              </Button>
            ))}
          </Box>
        )}
        <Text>
          <Text color={tint} weight="bold">
            {task.status}
          </Text>{' '}
          {ran} <Text dimColor>{task.tool} {task.id}</Text>
        </Text>
        {task.description !== '' && <Text>{task.description}</Text>}
        <Text dimColor maxLines={3}>
          {task.command}
        </Text>
        {task.summary !== '' && <Text dimColor>{task.summary}</Text>}
        <Box marginTop={1} flexDirection="column">
          {hidden > 0 && (
            <Text dimColor>... {hidden} earlier lines not shown</Text>
          )}
          {shown.length > 0 && <Code source={shown.join('\n')} />}
          {shown.length === 0 && task.outputPath === '' && (
            <Text dimColor>The engine did not name this command's output file.</Text>
          )}
          {shown.length === 0 && task.outputPath !== '' && (
            <Text dimColor>
              {isRunning ? 'No output yet.' : 'It wrote no output.'}
              {FILTERED.test(task.command)
                ? ' The command pipes into a filter (grep, head, tail, cut ...), which holds or drops lines: little or nothing shows until it ends. Write the raw output with tee to see it live.'
                : ''}
            </Text>
          )}
        </Box>
        <Box marginTop={1} flexDirection="row" gap={1}>
          {lines.length > SHORT_LINES && (
            <Button
              key="length"
              onPress={() => update($, isExpanded, held => !held)}
            >
              {isLong ? 'Show less' : 'Show more'}
            </Button>
          )}
          {task.outputPath !== '' && (
            <Button
              key="copy-path"
              onPress={() =>
                $.ui.copy({ text: task.outputPath, surface: e.surface })
              }
            >
              Copy file path
            </Button>
          )}
          {list.some(one => one.status !== 'running') && (
            <Button
              key="clear"
              onPress={() =>
                update($, tasks, held =>
                  held.filter(one => one.status === 'running'),
                )
              }
            >
              Clear finished
            </Button>
          )}
        </Box>
      </Box>
    )
  })
}
