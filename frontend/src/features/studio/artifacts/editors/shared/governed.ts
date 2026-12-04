/**
 * Governed reads for artifact editors. An artifact never stores rows: a sheet
 * range or a chart names a dataset, and the rows are read here through the
 * native Dataviz dataset query, under the viewer's active role. A security
 * context change (role switch, sign-out) gives a new epoch and drops the rows.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth-store";
import type { DatasetQueryRequest, DatasetQueryResult } from "@/features/native-dataviz/contracts";
import { nativeDocuments } from "@/features/native-dataviz/documents";
import type { DataBinding } from "../../editor-contract";

/** A dataset reference in an artifact: the binding names it, the request says what to read. */
export function datasetOf(binding: DataBinding | undefined): string | null {
  return binding?.source.kind === "dataset" ? binding.source.ref : null;
}

export function useGovernedRows(binding: DataBinding | undefined, request: DatasetQueryRequest | null) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const datasetId = datasetOf(binding);
  return useQuery<DatasetQueryResult>({
    queryKey: ["studio-artifacts", "governed-rows", epoch, datasetId, JSON.stringify(request)],
    queryFn: ({ signal }) => nativeDocuments(epoch).queryDataset(datasetId!, request!, { signal }),
    enabled: Boolean(datasetId && request),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/** A cell of a governed result as a number (decimals arrive as strings) or text. */
export function cellOf(cell: DatasetQueryResult["rows"][number][number]): number | string | null {
  if (!cell) return null;
  if (cell.type === "integer" || cell.type === "decimal" || cell.type === "float") return Number(cell.value);
  if (cell.type === "boolean") return cell.value ? "TRUE" : "FALSE";
  return String(cell.value);
}
