/** One background shell command the pane follows. */
export type BgTask = {
  /** The background task id, as TaskStop and the notification name it. */
  id: string
  /** The tool that started it: Bash or PowerShell. */
  tool: string
  command: string
  description: string
  /** The file the engine writes the command's output to; '' when unknown. */
  outputPath: string
  startedAt: number
  /** 0 while it runs. */
  endedAt: number
  /** running, completed, failed, killed, or another word the engine wrote. */
  status: string
  /** The notification's summary line ("... completed (exit code 0)"); '' while it runs. */
  summary: string
  /** The end of the output file, cleaned for drawing. */
  tail: string
  /** The output file's size at the last read, in bytes. */
  size: number
  /** True once the task ended and its last bytes were read. */
  isSettled: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'bg-output': {
      tasks: Shaped<BgTask[]>
      /** The id of the task shown; '' follows the newest. */
      selected: string
      /** Whether the pane draws the long tail. */
      isExpanded: boolean
      /** The poller's clock, so elapsed times redraw. */
      now: number
    }
  }
}
