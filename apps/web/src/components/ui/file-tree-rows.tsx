import {
  ChevronDown,
  ChevronRight,
  File,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
} from "lucide-react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { useRef, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { Button } from "./button";
import { openContextMenuFromKeyboard } from "./context-menu-keyboard";
import {
  splitFileName,
  type FileTreeFileNode,
  type FileTreeFolderNode,
  type FileTreeRow,
} from "./file-tree-model";
import {
  ContextMenuEntry,
  ContextMenuSurface,
  RowMenu,
  type RowMenuItem,
} from "./row-menu";

export function fileIconForName(name: string, size = 15) {
  const extension = name.includes(".")
    ? name.slice(name.lastIndexOf(".") + 1).toLowerCase()
    : "";
  switch (extension) {
    case "md":
    case "markdown":
    case "mdx":
    case "txt":
    case "log":
    case "rtf":
    case "pdf":
    case "doc":
    case "docx":
      return <FileText aria-hidden="true" size={size} />;
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "py":
    case "go":
    case "rs":
    case "java":
    case "c":
    case "cpp":
    case "h":
    case "hpp":
    case "html":
    case "htm":
    case "css":
    case "scss":
    case "less":
    case "sh":
    case "bash":
    case "zsh":
    case "sql":
      return <FileCode aria-hidden="true" size={size} />;
    case "json":
    case "yaml":
    case "yml":
    case "toml":
    case "xml":
    case "csv":
    case "tsv":
    case "xlsx":
    case "xls":
      return <FileSpreadsheet aria-hidden="true" size={size} />;
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "svg":
    case "webp":
    case "ico":
      return <FileImage aria-hidden="true" size={size} />;
    default:
      return <File aria-hidden="true" size={size} />;
  }
}

const nameClass = "fdy-file-tree-name min-w-0 flex-1";

const statusTone: Record<string, string> = {
  created: "text-success-text",
  modified: "text-warning-text",
  deleted: "text-error-text",
};

/** What every row's button shares: depth, focus and its place in Tab order. */
export interface FileTreeRowFocus {
  depth: number;
  onFocus: () => void;
  rowRef: Ref<HTMLButtonElement>;
  tabbable: boolean;
}

/** A row's actions: its "…" button's name, and the items both menus list. */
export interface FileTreeRowActions {
  label: string;
  items: Array<Omit<RowMenuItem, "confirm">>;
}

/** One level of nesting, wide enough for a chevron to sit over its guide. */
const levelWidth = "w-3";

/** A thin line per ancestor level, under that ancestor's chevron. */
function IndentGuides({ depth }: { depth: number }) {
  if (depth === 0) return null;
  return (
    <span
      aria-hidden="true"
      className="fdy-file-tree-guides flex flex-none self-stretch"
    >
      {Array.from({ length: depth }, (_, level) => (
        <span className={levelWidth} key={level}>
          <span className="ml-[7px] block h-full w-px bg-line" />
        </span>
      ))}
    </span>
  );
}

const rowClass =
  "fdy-file-tree-row flex h-7 min-w-0 flex-1 justify-start gap-[5px] rounded-sm pr-1.5 pl-1 py-0 text-left text-xs font-[450] text-ink data-[selected=true]:font-[650] pointer-coarse:pr-8 max-[480px]:pr-8";

function rowButtonProps({
  depth,
  onFocus,
  rowRef,
  tabbable,
}: FileTreeRowFocus) {
  return {
    className: rowClass,
    "data-depth": depth,
    onFocus,
    ref: rowRef,
    tabIndex: tabbable ? 0 : -1,
    variant: "bare" as const,
  };
}

/**
 * A row's surface (the one hover, focus and selected fill), its button, and
 * its actions when it has any: a right click, a long press and Shift+F10 /
 * the context-menu key open the context menu; the "…" button opens the same
 * items. The "…" floats over the row's end on hover, focus and selection and
 * stays shown on touch and narrow screens, where the row keeps its room.
 * The row's button carries `data-kind`: it takes the focus back when the
 * menu closes.
 */
export function FileTreeRowFrame({
  actions,
  children,
  selected,
}: {
  actions?: FileTreeRowActions;
  children: ReactNode;
  selected: boolean;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const surface =
    "group/row relative flex min-w-0 items-center rounded-sm hover:bg-control-ghost-hover focus-within:bg-control-ghost-hover data-[selected=true]:bg-accent-soft";
  if (!actions || actions.items.length === 0)
    return (
      <div className={surface} data-selected={selected ? "true" : "false"}>
        {children}
      </div>
    );
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          className={surface}
          data-selected={selected ? "true" : "false"}
          onKeyDown={openContextMenuFromKeyboard}
          ref={frame}
        >
          {children}
          <span className="absolute inset-y-0 right-0.5 flex items-center bg-inherit opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 group-data-[selected=true]/row:opacity-100 pointer-coarse:opacity-100 max-[480px]:opacity-100">
            <RowMenu
              compact
              items={actions.items}
              label={actions.label}
              triggerTabIndex={-1}
            />
          </span>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenuSurface
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            frame.current?.querySelector<HTMLElement>("[data-kind]")?.focus();
          }}
        >
          {actions.items.map((item) => (
            <ContextMenuEntry
              disabled={item.disabled}
              icon={item.icon}
              key={item.key}
              onSelect={item.onSelect}
              reserveIcon={actions.items.some((entry) => Boolean(entry.icon))}
              tone={item.tone}
            >
              {item.label}
            </ContextMenuEntry>
          ))}
        </ContextMenuSurface>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

export function FileTreeFolderRow({
  actions,
  focus,
  node,
  onToggle,
  open,
}: {
  actions?: FileTreeRowActions;
  focus: FileTreeRowFocus;
  node: FileTreeFolderNode;
  onToggle: () => void;
  open: boolean;
}) {
  return (
    <FileTreeRowFrame actions={actions} selected={false}>
      <Button
        {...rowButtonProps(focus)}
        aria-expanded={open}
        className={cn(rowClass, "[&>svg:nth-of-type(2)]:text-warning-text")}
        data-kind="folder"
        onClick={onToggle}
        title={node.path}
      >
        <IndentGuides depth={focus.depth} />
        {open ? (
          <ChevronDown aria-hidden="true" size={14} />
        ) : (
          <ChevronRight aria-hidden="true" size={14} />
        )}
        {open ? (
          <FolderOpen aria-hidden="true" size={15} />
        ) : (
          <Folder aria-hidden="true" size={15} />
        )}
        <span className={cn(nameClass, "truncate")}>
          {node.name.split("/").join(" / ")}
        </span>
        <span className="flex-none text-2xs font-medium text-ink-faint">
          {node.fileCount}
        </span>
      </Button>
    </FileTreeRowFrame>
  );
}

export function FileTreeFileRow({
  actions,
  focus,
  node,
  onClick,
  row,
  selected,
}: {
  actions?: FileTreeRowActions;
  focus: FileTreeRowFocus;
  node: FileTreeFileNode;
  onClick: () => void;
  row: FileTreeRow;
  selected: boolean;
}) {
  const { t } = useTranslation("ui");
  const item = node.item;
  const { stem, extension } = splitFileName(node.name);
  return (
    <FileTreeRowFrame actions={actions} selected={selected}>
      <Button
        {...rowButtonProps(focus)}
        aria-pressed={selected}
        className={cn(rowClass, "[&>svg]:text-ink-muted")}
        data-kind="file"
        data-selected={selected ? "true" : "false"}
        onClick={onClick}
        title={item.title ?? item.path}
      >
        <IndentGuides depth={focus.depth} />
        {row.chevronGap ? (
          <span
            className="fdy-file-tree-indent w-3.5 flex-none"
            aria-hidden="true"
          />
        ) : null}
        {fileIconForName(node.name)}
        <span className={cn(nameClass, "flex")}>
          <span className="min-w-0 truncate">{stem}</span>
          {extension ? <span className="flex-none">{extension}</span> : null}
          {row.folder ? (
            <em className="ml-1.5 min-w-0 shrink-[4] truncate text-2xs font-[450] text-ink-faint not-italic">
              {row.folder}
            </em>
          ) : null}
        </span>
        {item.lineChanges ? (
          <span
            aria-label={t("fileTree.lineChanges", item.lineChanges)}
            className="fdy-file-tree-lines inline-flex flex-none gap-1 text-2xs font-medium tabular-nums"
            role="img"
          >
            <span className="text-success-text" data-tone="added">
              +{item.lineChanges.added}
            </span>
            <span className="text-error-text" data-tone="removed">
              −{item.lineChanges.removed}
            </span>
          </span>
        ) : null}
        {item.status ? (
          <span
            aria-label={item.statusLabel}
            className={cn(
              "fdy-file-tree-status flex-none text-2xs font-semibold text-ink-faint",
              item.tone && statusTone[item.tone],
            )}
            data-tone={item.tone}
            role={item.statusLabel ? "img" : undefined}
            title={item.statusLabel}
          >
            {item.status}
          </span>
        ) : null}
      </Button>
    </FileTreeRowFrame>
  );
}
