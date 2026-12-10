import { readToken } from "@/lib/read-token";
import type { CellRun } from "./use-notebook";
import type { CellOutput, NotebookCell } from "./types";

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function outputHtml(output: CellOutput): string {
  switch (output.type) {
    case "stream":
    case "text":
      return `<pre class="out">${escapeHtml(output.text)}</pre>`;
    case "status":
    case "truncated":
      return `<p class="note">${escapeHtml(output.text)}</p>`;
    case "markdown":
      return `<pre class="out">${escapeHtml(output.text)}</pre>`;
    case "error":
      return `<pre class="error">${escapeHtml(`${output.ename}${output.evalue ? `: ${output.evalue}` : ""}`)}</pre>`;
    case "image": {
      const mime = output.mime === "image/jpeg" ? "image/jpeg" : "image/png";
      // Base64 only: anything else is not an image the export embeds.
      return /^[A-Za-z0-9+/=\s]+$/.test(output.data)
        ? `<img alt="Cell output" src="data:${mime};base64,${output.data.replace(/\s/g, "")}">`
        : "";
    }
    case "table": {
      const head = output.table.schema.map((c) => `<th>${escapeHtml(c.name)}</th>`).join("");
      const rows = output.table.rows
        .map(
          (row) =>
            `<tr>${row.map((value) => `<td>${escapeHtml(value === null ? "null" : String(value))}</td>`).join("")}</tr>`,
        )
        .join("");
      return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
    }
    // HTML and SVG from code can carry scripts; the export leaves them out.
    case "html":
    case "svg":
      return `<p class="note">Interactive output is not included in the export.</p>`;
    default:
      return "";
  }
}

/**
 * A standalone page of the notebook as it stands: code, Markdown as text and
 * the last outputs. Everything is escaped; markup produced by code is left out.
 */
export function notebookHtml(title: string, cells: NotebookCell[], runs: Record<string, CellRun>) {
  const body = cells
    .map((cell) => {
      if (cell.kind === "markdown") {
        return `<section class="text"><pre>${escapeHtml(cell.source)}</pre></section>`;
      }
      const run = runs[cell.id];
      const name = cell.name ? ` as ${escapeHtml(cell.name)}` : "";
      const outputs = run ? run.outputs.map(outputHtml).join("") : "";
      return `<section class="cell"><p class="meta">${cell.kind === "sql" ? "SQL" : "Python"}${name}</p><pre class="code">${escapeHtml(cell.source)}</pre>${outputs}</section>`;
    })
    .join("\n");
  const ink = readToken("--foreground", "#18181b");
  const muted = readToken("--muted-foreground", "#71717a");
  const line = readToken("--border", "#e4e4e7");
  const subtle = readToken("--muted", "#f4f4f5");
  const danger = readToken("--destructive", "#b91c1c");
  const style = `body{font:14px/1.5 system-ui,sans-serif;max-width:780px;margin:24px auto;padding:0 16px;color:${ink}}section{margin:8px 0}.cell{border:1px solid ${line};border-radius:10px;padding:6px 8px 8px}.meta{margin:0 0 6px;color:${muted};font-size:12px}pre{white-space:pre-wrap;margin:0}.code{background:${subtle};border-radius:8px;padding:6px 8px;font:12px/18px ui-monospace,monospace}.out,.error{font:12px/18px ui-monospace,monospace;margin-top:6px}.error{color:${danger}}.note{color:${muted};font-size:12px}table{border-collapse:collapse;margin-top:6px;font-size:13px}td,th{border:1px solid ${line};padding:2px 8px;text-align:left}img{max-width:100%;margin-top:6px}.text pre{font:inherit}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${style}</style></head><body><h1>${escapeHtml(title)}</h1>\n${body}\n</body></html>`;
}

const tripleQuoted = (text: string) => `"""${text.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"')}"""`;

/** A task name from the notebook file name: letters, digits and underscores. */
export function taskName(fileName: string) {
  const base = fileName.replace(/\.ipynb$/i, "").replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1");
  return base || "notebook_task";
}

/**
 * A `CREATE TASK ... LANGUAGE PYTHON` statement that runs the notebook's code
 * cells in order: Python as written, SQL through lakespace (LakeSpace SQL
 * cells through the `lakespace` catalog), Markdown as comments. The person reviews
 * it in a SQL file and runs it; a new task starts suspended.
 */
export function notebookTaskSql(fileName: string, cells: NotebookCell[], packages: string[]) {
  const lines = ["import lakespace", "con = lakespace.connect()"];
  for (const cell of cells) {
    if (!cell.source.trim()) continue;
    lines.push("");
    if (cell.kind === "markdown") {
      lines.push(...cell.source.split("\n").map((line) => `# ${line}`.trimEnd()));
    } else if (cell.kind === "python") {
      lines.push(cell.source);
    } else {
      const query =
        cell.engine === "lakespace"
          ? `con.sql("SELECT * FROM mysql_query('lakespace', ?)", params=[${tripleQuoted(cell.source)}])`
          : `con.sql(${tripleQuoted(cell.source)})`;
      lines.push(cell.name ? `${cell.name} = ${query}` : `${query}.show()`);
    }
  }
  const script = lines.join("\n").replace(/\$\$/g, "$ $");
  const clauses = [
    `CREATE TASK ${taskName(fileName)}`,
    "  SCHEDULE EVERY (INTERVAL 1 DAY)",
    "  LANGUAGE PYTHON",
    "  RUNTIME_VERSION = '3.12'",
  ];
  if (packages.length) {
    clauses.push(`  PACKAGES = (${packages.map((p) => `'${p.replace(/'/g, "")}'`).join(", ")})`);
  }
  return [
    `-- Runs the code cells of ${fileName} on a schedule. Check the schedule, then run this statement.`,
    "-- A new task starts suspended: resume it on the Tasks page.",
    ...clauses,
    `AS $$\n${script}\n$$;`,
  ].join("\n");
}
