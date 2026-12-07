import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { BookMarked } from "lucide-react";
import type { DocsSearchHit } from "@/features/docs/content";

type DocsModule = typeof import("@/features/docs/content");

/**
 * Documentation pages matching the Home search. The docs index is loaded only
 * once the user types, so Home does not carry every page's text.
 */
export function DocsMatches({ query }: { query: string }) {
  const [docs, setDocs] = useState<DocsModule | null>(null);
  const trimmed = query.trim();

  useEffect(() => {
    if (!trimmed || docs) return;
    let active = true;
    void import("@/features/docs/content").then((module) => {
      if (active) setDocs(module);
    });
    return () => {
      active = false;
    };
  }, [trimmed, docs]);

  if (!trimmed || !docs) return null;
  const hits: DocsSearchHit[] = docs.searchDocs(trimmed, undefined, 4);
  if (hits.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      <h3 className="type-caption text-muted-foreground">From the docs</h3>
      <ul className="grid gap-2 md:grid-cols-2">
        {hits.map(({ page, heading }) => (
          <li key={docs.docsPath(page)}>
            <Link
              {...docs.docsLink(page)}
              hash={heading?.id}
              className="flex items-start gap-2.5 rounded-xl border border-border bg-surface px-3 py-2.5 transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BookMarked aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="block truncate type-body-medium">
                  {page.title}
                </span>
                <span className="line-clamp-1 type-caption text-muted-foreground">
                  {heading?.text ?? page.description}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
