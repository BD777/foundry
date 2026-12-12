// Live data: server data kept current for the views that show it (see
// resources/index.ts for the catalog, docs/live-data-design.md for the design).

export {
  defineLiveResource,
  type LiveChange,
  type LiveChangedBy,
  type LiveFallback,
  type LiveResource,
  type LiveScope,
} from "./define";
export type { LiveSnapshot } from "./live-store";
export {
  liveStore,
  useDocumentVisible,
  useLive,
  useLiveMutation,
  useLiveRefresh,
  type LiveValue,
  type UseLiveOptions,
} from "./use-live";
export { readUntil, type ReadUntilOptions } from "./poll-until";
export * from "./resources";
