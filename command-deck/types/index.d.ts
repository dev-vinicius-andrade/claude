export type SessionRow = {
  id: string
  title: string
  state: string
  section: string | null
  sectionId: string | null
  pinned: boolean
  prNumber: number | null
  prState: string | null
  link: string | null
}

export type PrRow = {
  id: string
  title: string
  number: number
  url: string
  reasons: string[]
  link: string | null
}

export type ErrRow = { id: string; tool: string; text: string; at: number }

export type Attention = {
  waiting: SessionRow[]
  prs: PrRow[]
  errors: ErrRow[]
  at: number
}

export type SectionInfo = { id: string; name: string; count: number }

export type Targets = {
  presets: { name: string; where: string }[]
  hosts: { name: string; folders: string[] }[]
  folders: string[]
}

export type Sections = {
  list: SectionInfo[]
  sessions: SessionRow[]
  targets: Targets
  at: number
}

// Per-section default start config, kept in $.store under "sectionCfg".
export type SectionCfg = { env: string; folder: string }

declare module 'claude-code' {
  interface PluginState {
    'command-deck': {
      attention: Shaped<Attention>
      sections: Shaped<Sections>
      query: string
      busy: boolean
      expanded: string[]
      picked: string
      moveMode: boolean
      configFor: string
    }
  }
}
