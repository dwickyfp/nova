import {
  AppWindow,
  ChartColumn,
  ClipboardPaste,
  Columns3,
  Copy,
  FileCode,
  FileText,
  Gauge,
  Image,
  LayoutDashboard,
  MessageSquarePlus,
  Palette,
  PenTool,
  Presentation,
  Rows3,
  Scissors,
  Sheet,
  SquareDashedMousePointer,
  SquareFunction,
  Table,
  TextCursor,
  Trash,
  Wrench,
  type LucideIcon,
} from "lucide-react";

// Editors name their menu icons as Lucide kebab-case strings. A fixed map keeps
// the bundle to these icons; loading icons by name would ship the whole set.
const MENU_ICONS: Record<string, LucideIcon> = {
  "app-window": AppWindow,
  "chart-column": ChartColumn,
  "clipboard-paste": ClipboardPaste,
  "columns-3": Columns3,
  copy: Copy,
  "file-code": FileCode,
  "file-text": FileText,
  gauge: Gauge,
  image: Image,
  "layout-dashboard": LayoutDashboard,
  "message-square-plus": MessageSquarePlus,
  palette: Palette,
  "pen-tool": PenTool,
  presentation: Presentation,
  "rows-3": Rows3,
  scissors: Scissors,
  sheet: Sheet,
  "square-dashed-mouse-pointer": SquareDashedMousePointer,
  "square-function": SquareFunction,
  table: Table,
  "text-cursor": TextCursor,
  trash: Trash,
  wrench: Wrench,
};

export function menuIcon(name: string | undefined): LucideIcon | null {
  return name ? (MENU_ICONS[name] ?? null) : null;
}
