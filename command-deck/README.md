# Command Deck

A Claude Code **mod** that adds a pane beside the chat with two jobs: surface what needs your attention, and search your sessions by sidebar section.

## What it does

**Needs attention** (fixed, top) — cards for:
- Sessions waiting on you (`needs_input` / `failed`)
- Open PRs that need a look (CI failing, merge conflict, changes requested, unresolved comments)
- Failed tool calls in this session

**Search by section** — a search box filters your sessions by title or section; results are grouped by sidebar section. Sections are collapsed by default, with collapse-all / expand-all controls.

**Act on sessions**
- Click any row to open that session in split view.
- `move` mode: pick a session, then click a section to file it there (or ungroup).
- Per-section `+`: spawn a task session filed into that section.
- Per-section `⚙`: set a default environment (local / SSH host / saved preset) and folder for sessions created there (saved across sessions).

## Controls

- `⟳` refresh · `⊟` collapse all · `⊞` expand all · `⇅` move mode
- Per section (hover to reveal): `+` new session · `⚙` settings

## Data

Reads live state through the desktop app's own tools: `ccd_session_mgmt`, `ccd_sidebar`, `ccd_pr`, `ccd_session`, `ccd_window`. Per-section config is stored locally via the mod store. Nothing leaves your machine.

## Install

```
/plugin install command-deck --marketplace dev-vinicius-andrade/claude
```
