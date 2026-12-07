import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";

/**
 * Catalogs on a hosted warehouse (Snowflake). The explorer and the database
 * picker draw these with the cloud glyph and every other catalog with the
 * database one (frames 02 and 02j).
 */
export function useHostedCatalogs(): ReadonlySet<string> {
  const catalogsQuery = useQuery({
    queryKey: ["workspaces", "catalog-types"],
    staleTime: 300_000,
    retry: false,
    queryFn: ({ signal }) =>
      api.get<{ catalogs: Array<{ name: string; catalog_type: string }> }>("/catalog/catalogs", signal),
  });
  return useMemo(
    () =>
      new Set(
        (catalogsQuery.data?.catalogs ?? [])
          .filter((catalog) => catalog.catalog_type.toLowerCase().includes("snowflake"))
          .map((catalog) => catalog.name),
      ),
    [catalogsQuery.data],
  );
}
