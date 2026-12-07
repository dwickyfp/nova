import './monaco-setup'
import type { Monaco } from '@monaco-editor/react'
import { readModeToken, readToken } from '@/lib/read-token'

/**
 * Syntax roles, read from the --code-* tokens in theme.css so the worksheet
 * editor, the notebook cell and highlighted markdown share one palette.
 */
const TOKEN_COLORS: Record<string, string> = {
  keyword: '--code-keyword',
  'keyword.sql': '--code-keyword',
  'predefined.sql': '--code-keyword',
  'operator.sql': '--code-keyword',
  string: '--code-string',
  'string.sql': '--code-string',
  number: '--code-number',
  comment: '--code-comment',
  type: '--code-type',
  identifier: '--foreground',
  predefined: '--code-keyword',
}

// LakeSpace has two weights and no italic style (RULES.md 2): syntax roles
// differ by colour only.
const FONT_STYLES: Record<string, string> = {}

type Rule = { token: string; foreground: string; fontStyle?: string }

/** Monaco takes bare hex; `read` resolves a token for the mode being defined. */
function syntaxRules(read: (name: string) => string): Rule[] {
  return Object.entries(TOKEN_COLORS).map(([token, name]) => ({
    token,
    foreground: read(name).replace(/^#/, ''),
    ...(FONT_STYLES[token] ? { fontStyle: FONT_STYLES[token] } : {}),
  }))
}

/**
 * Editor chrome from the LakeSpace roles: every line number in text/disabled
 * (the current one too), and the suggest, hover and find widgets as
 * floating layers (bg/surface, border/default, the selected row bg/selected).
 */
function chromeColors(mode: 'light' | 'dark'): Record<string, string> {
  return {
    'editorLineNumber.foreground': readModeToken('--text-disabled', mode, '#A1A1AA'),
    // The current line keeps the same number colour; only its band is tinted (frame 02).
    'editorLineNumber.activeForeground': readModeToken('--text-disabled', mode, '#A1A1AA'),
    'editor.lineHighlightBorder': readModeToken('--accent', mode, '#EAF1FC'),
    'editorWidget.background': readModeToken('--popover', mode, '#FFFFFF'),
    'editorWidget.border': readModeToken('--border-default', mode, '#E8E8EB'),
    'editorSuggestWidget.background': readModeToken('--popover', mode, '#FFFFFF'),
    'editorSuggestWidget.border': readModeToken('--border-default', mode, '#E8E8EB'),
    'editorSuggestWidget.foreground': readModeToken('--foreground', mode, '#18181B'),
    'editorSuggestWidget.selectedBackground': readModeToken('--bg-selected', mode, '#EAF1FC'),
    'editorSuggestWidget.selectedForeground': readModeToken('--foreground', mode, '#18181B'),
    'editorSuggestWidget.highlightForeground': readModeToken('--accent-lake', mode, '#1A66CC'),
    'editorSuggestWidget.focusHighlightForeground': readModeToken('--accent-lake', mode, '#1A66CC'),
    'editorHoverWidget.background': readModeToken('--popover', mode, '#FFFFFF'),
    'editorHoverWidget.border': readModeToken('--border-default', mode, '#E8E8EB'),
    'list.hoverBackground': readModeToken('--bg-muted', mode, '#F3F3F5'),
  }
}

/**
 * Registers the two LakeSpace SQL themes on a Monaco namespace and selects one.
 *
 * Shared by the worksheet editor and the read-only version preview so a
 * snapshot looks exactly like the file it came from. Definition is idempotent:
 * Monaco replaces a theme of the same name, so mounting a second editor does
 * not append duplicates, and re-calling it after a theme switch re-reads the
 * CSS tokens instead of keeping the ones captured at first mount.
 *
 * Colors are read per mode via `readModeToken`, not off the live document: both
 * themes are defined in the same call, so reading the current class would bake
 * the active mode into both. `dark` only chooses which one is selected.
 */
export function applyLakeSpaceSqlTheme(monaco: Monaco, dark: boolean) {
  const lightForeground = readModeToken('--foreground', 'light', '#1e293b')
  const darkForeground = readModeToken('--foreground', 'dark', '#f7f8fa')
  monaco.editor.defineTheme('lakespace-light', {
    base: 'vs',
    inherit: true,
    rules: syntaxRules((name) => readModeToken(name, 'light', lightForeground)),
    colors: {
      'editor.background': readModeToken('--card', 'light', '#ffffff'),
      'editor.foreground': lightForeground,
      'editor.lineHighlightBackground': readModeToken('--accent', 'light', '#EAF1FC'),
      'editor.selectionBackground': readModeToken('--editor-selection', 'light', '#cfe0f1'),
      'editorCursor.foreground': readModeToken('--brand', 'light', '#2f6fb0'),
      ...chromeColors('light'),
    },
  })
  monaco.editor.defineTheme('lakespace-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: syntaxRules((name) => readModeToken(name, 'dark', darkForeground)),
    colors: {
      'editor.background': readModeToken('--card', 'dark', '#0f1117'),
      'editor.foreground': darkForeground,
      'editor.lineHighlightBackground': readModeToken('--accent', 'dark', '#13233D'),
      'editor.selectionBackground': readModeToken('--editor-selection', 'dark', '#24405f'),
      'editorCursor.foreground': readModeToken('--brand', 'dark', '#6aa5e0'),
      ...chromeColors('dark'),
    },
  })
  monaco.editor.setTheme(dark ? 'lakespace-dark' : 'lakespace-light')
}

/**
 * Notebook cell themes: the preview's syntax tokens on a transparent editor,
 * so the cell's own surface shows through in
 * either mode. Only the current mode is (re)defined, from the live page: read
 * per mode, a light theme built while the page is dark would get dark values.
 * Call again when the theme changes; pass the returned name to the editor.
 */
let cellThemeVersion = 0

export function applyLakeSpaceCellTheme(monaco: Monaco, dark: boolean): string {
  const mode = dark ? 'dark' : 'light'
  const clear = readToken('--editor-surface-clear', '#00000000')
  const foreground = readToken('--foreground', '#2c3e50')
  // A new name each time: Monaco does not repaint when the active theme is
  // redefined under the same name.
  cellThemeVersion += 1
  const name = `lakespace-cell-${mode}-${cellThemeVersion}`
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: syntaxRules((name) => readToken(name, foreground)),
    colors: {
      'editor.background': clear,
      'editorGutter.background': clear,
      'editor.lineHighlightBackground': clear,
      'editor.lineHighlightBorder': clear,
      'editorLineNumber.foreground': readToken('--text-disabled', '#9aa1ab'),
      'editorLineNumber.activeForeground': readToken('--text-secondary', '#4b5563'),
      'editor.foreground': readToken('--foreground', '#2c3e50'),
    },
  })
  monaco.editor.setTheme(name)
  return name
}
