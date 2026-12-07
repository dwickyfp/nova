import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Editor, { type Monaco, type OnMount } from "@monaco-editor/react";
import hljs from "highlight.js/lib/core";
import sql from "highlight.js/lib/languages/sql";
import python from "highlight.js/lib/languages/python";
import { useTheme } from "@/context/theme-provider";
import { cn } from "@/lib/utils";
import { applyLakeSpaceCellTheme } from "../monaco-theme";
import type { CellKind } from "./types";

type MonacoEditor = Parameters<OnMount>[0];

hljs.registerLanguage("sql", sql);
hljs.registerLanguage("python", python);

const LINE_HEIGHT = 18;
// Frame 03: code lines are 18 px with 2 px above and below (the source block adds 4).
const PADDING = 2;
const MAX_HEIGHT = 560;
/**
 * Frame 03 gutter, shared by Monaco and the static preview: numbers right-aligned
 * in 36 px, then 8 px, the 2 px run-state line and 10 px before the code (x 56).
 */
const GUTTER_CHARS = 3;
const NUMBERS_WIDTH = 36;
const CODE_LEFT = 56;

export type CellKeyAction = "run" | "run-next" | "run-insert" | "escape";

/**
 * The editor is as tall as its lines, open or not, so focusing a cell never
 * moves the page; past MAX_HEIGHT it scrolls inside.
 */
function heightFor(source: string): number {
  return clampHeight(source.split("\n").length * LINE_HEIGHT + PADDING * 2);
}

function clampHeight(contentHeight: number): number {
  return Math.min(MAX_HEIGHT, Math.max(LINE_HEIGHT + PADDING * 2, contentHeight));
}

/**
 * One cell's code editor. Monaco mounts only once the cell is opened for
 * editing, so a notebook with hundreds of cells stays fast; until then the
 * source is syntax-highlighted at the same size; a click or Enter opens it.
 */
export function CellEditor({
  cellId,
  kind,
  value,
  active,
  readOnly,
  onActivate,
  onChange,
  onKey,
}: {
  cellId: string;
  kind: Exclude<CellKind, "markdown"> | "markdown";
  value: string;
  active: boolean;
  readOnly?: boolean;
  onActivate: () => void;
  onChange: (value: string) => void;
  onKey: (action: CellKeyAction) => void;
}) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(active);
  const [decorations, setDecorations] = useState(CODE_LEFT - NUMBERS_WIDTH);
  // Monaco loads asynchronously: the static preview stays on screen until the
  // editor has painted, so opening a cell never flashes an empty box.
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(() => heightFor(value));
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const clickPoint = useRef<{ x: number; y: number } | null>(null);
  const editorRef = useRef<MonacoEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const appliedDark = useRef<boolean | null>(null);
  const [themeName, setThemeName] = useState(resolvedTheme === "dark" ? "vs-dark" : "vs");

  // Follow the page's own light/dark class (what its colors come from), and
  // rebuild the cell theme from its tokens whenever that class changes.
  const syncTheme = useCallback(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    const pageDark = document.documentElement.classList.contains("dark");
    if (appliedDark.current === pageDark) return;
    appliedDark.current = pageDark;
    setThemeName(applyLakeSpaceCellTheme(monaco, pageDark));
  }, []);

  useEffect(() => {
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [syncTheme]);
  const keyHandler = useRef(onKey);
  keyHandler.current = onKey;

  useEffect(() => {
    if (active) setMounted(true);
  }, [active]);

  useEffect(() => {
    if (active && editorRef.current && !editorRef.current.hasTextFocus()) {
      editorRef.current.focus();
    }
  }, [active, mounted]);

  const language = kind === "python" ? "python" : kind === "sql" ? "sql" : "markdown";

  const showPreview = !mounted || !ready;
  const highlighted = useMemo(() => {
    if (!showPreview || !value || kind === "markdown") return null;
    return hljs.highlight(value, { language }).value;
  }, [showPreview, value, kind, language]);

  const handleMount: OnMount = (editor, monaco: Monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    appliedDark.current = null;
    syncTheme();
    // Monaco sizes the numbers from the font; widen them to the frame's 36 px
    // (the CSS min-width below) and let the decoration gap make up the rest.
    // Kept in state: the Editor re-applies its options prop on every render.
    const measured = editor.getLayoutInfo().lineNumbersWidth;
    setDecorations(Math.max(NUMBERS_WIDTH, measured) + CODE_LEFT - NUMBERS_WIDTH - measured);
    // Resize in the same frame as the keystroke: waiting for a React render
    // lets Monaco scroll the new line into a too-short viewport and then jump
    // back, which makes Enter feel sticky. editor.layout() can report a new
    // content height synchronously, so the state is set before it: the
    // innermost, latest measurement is the one that stays.
    const fit = (contentHeight: number) => {
      const next = clampHeight(contentHeight);
      setHeight(next);
      const wrapper = wrapperRef.current;
      if (wrapper && wrapper.style.height !== `${next}px`) {
        wrapper.style.height = `${next}px`;
        editor.layout({ width: wrapper.clientWidth, height: next });
      }
    };
    editor.onDidContentSizeChange((event) => fit(event.contentHeight));
    // Monaco mounts at a few pixels wide, where word wrap puts every character
    // on its own line. Lay it out at the cell's width before measuring.
    const wrapper = wrapperRef.current;
    if (wrapper) editor.layout({ width: wrapper.clientWidth, height: wrapper.clientHeight });
    fit(editor.getContentHeight());
    const { KeyMod, KeyCode } = monaco;
    editor.addCommand(KeyMod.Shift | KeyCode.Enter, () => keyHandler.current("run-next"));
    editor.addCommand(KeyMod.Alt | KeyCode.Enter, () => keyHandler.current("run-insert"));
    editor.addCommand(
      KeyCode.Escape,
      () => keyHandler.current("escape"),
      "!suggestWidgetVisible && !findWidgetVisible",
    );
    // Put the caret where the preview was clicked, as if the editor had
    // been there all along.
    const point = clickPoint.current;
    clickPoint.current = null;
    if (point) {
      const target = editor.getTargetAtClientPoint(point.x, point.y);
      if (target?.position) editor.setPosition(target.position);
    }
    if (active) editor.focus();
    requestAnimationFrame(() => setReady(true));
  };

  const preview = (() => {
    const lines = (value || (kind === "sql" ? "SELECT …" : kind === "python" ? "# Python" : "Text")).split("\n");
    return (
      <button
        type="button"
        aria-label={`Edit ${kind === "sql" ? "SQL" : kind === "python" ? "Python" : "Markdown"} cell`}
        data-cell-preview={cellId}
        tabIndex={mounted ? -1 : undefined}
        aria-hidden={mounted || undefined}
        onMouseDown={(event) => {
          clickPoint.current = { x: event.clientX, y: event.clientY };
        }}
        onClick={onActivate}
        onFocus={onActivate}
        className={cn(
          "grid w-full cursor-text grid-cols-[auto_1fr] overflow-hidden text-left font-mono text-xs leading-[18px]",
          !value && "text-muted-foreground",
        )}
        style={{ minHeight: height, maxHeight: MAX_HEIGHT, paddingBlock: PADDING }}
      >
        <span
          aria-hidden
          className="text-right text-disabled tabular-nums select-none"
          style={{ minWidth: NUMBERS_WIDTH, paddingRight: CODE_LEFT - NUMBERS_WIDTH, boxSizing: "content-box" }}
        >
          {lines.map((_, index) => (
            <span key={index} className="block">
              {index + 1}
            </span>
          ))}
        </span>
        {highlighted !== null ? (
          <span
            className="hljs min-w-0 pr-3 break-words whitespace-pre-wrap text-foreground"
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          <span className="min-w-0 pr-3 break-words whitespace-pre-wrap text-foreground">
            {lines.map((line, index) => (
              <span key={index} className="block min-h-[18px]">{line}</span>
            ))}
          </span>
        )}
      </button>
    );
  })();

  if (!mounted) return preview;

  return (
    <div
      ref={wrapperRef}
      data-cell-editor
      style={{ height }}
      className="relative min-w-0 overflow-hidden [&_.margin-view-overlays_.line-numbers]:min-w-9"
      onFocusCapture={onActivate}
    >
      {ready ? null : <div className="absolute inset-0 z-10 bg-subtle">{preview}</div>}
      <Editor
        height="100%"
        language={language}
        theme={themeName}
        value={value}
        onChange={(next) => onChange(next ?? "")}
        onMount={handleMount}
        loading={null}
        options={{
          readOnly,
          minimap: { enabled: false },
          fontSize: 11,
          fontFamily: "'Geist Mono', ui-monospace, monospace",
          lineHeight: LINE_HEIGHT,
          lineNumbers: "on",
          glyphMargin: false,
          folding: false,
          lineDecorationsWidth: decorations,
          lineNumbersMinChars: GUTTER_CHARS,
          automaticLayout: true,
          wordWrap: "on",
          scrollBeyondLastLine: false,
          renderLineHighlight: "none",
          overviewRulerLanes: 0,
          overviewRulerBorder: false,
          hideCursorInOverviewRuler: true,
          scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 8 },
          padding: { top: PADDING, bottom: PADDING },
          wordBasedSuggestions: kind === "python" ? "currentDocument" : "off",
          ariaLabel: `${kind === "sql" ? "SQL" : kind === "python" ? "Python" : "Markdown"} cell editor`,
        }}
      />
    </div>
  );
}
