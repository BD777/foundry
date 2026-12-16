import { Button } from "./button";
import { Fragment, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command";
import { Dialog } from "./dialog";

export interface SlashSuggestion {
  /** Native token after the slash. */
  value: string;
  id?: string;
  label?: string;
  description?: string;
  tag?: string;
  group?: string;
  /** Replacement text without the trailing space. */
  insertion?: string;
  availability?: string;
  workspace?: { id: string; label: string };
}

export interface SlashMatches {
  items: SlashSuggestion[];
  more: boolean;
}

export interface ComposerSlashPicker {
  status?: string;
  pending?: boolean;
  onOpen: () => void;
  /**
   * The person is about to write (the composer took focus): a picker that
   * reads its suggestions lazily starts now, so they are there by "/".
   */
  onPrepare?: () => void;
  onPick: (item: SlashSuggestion) => void;
  search: (query: string, browseLimit?: number) => SlashMatches;
  searchWorkspaces?: (query: string) => SlashMatches;
}

export function slashSuggestionId(item: SlashSuggestion): string {
  return item.id ?? item.value;
}

const browseValue = "browse-all-skills";

function SkillLabel({ item }: { item: SlashSuggestion }) {
  return (
    <>
      <span className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 text-sm font-semibold break-all text-ink">
          {item.insertion ?? `/${item.label ?? item.value}`}
        </span>
        {item.tag ? (
          <span className="min-w-0 text-2xs break-words text-ink-faint">
            {item.tag}
          </span>
        ) : null}
        {item.availability ? (
          <span className="text-2xs text-ink-muted">{item.availability}</span>
        ) : null}
      </span>
      {item.description ? (
        <span className="line-clamp-2 text-2xs leading-[1.4] text-ink-faint">
          {item.description}
        </span>
      ) : null}
    </>
  );
}

interface SlashRowsProps {
  items: SlashSuggestion[];
  onSelect: (index: number) => void;
  keepFocus?: boolean;
}

function SlashRows({ items, onSelect, keepFocus }: SlashRowsProps) {
  return items.map((item, index) => (
    <Fragment key={slashSuggestionId(item)}>
      {item.group && item.group !== items[index - 1]?.group ? (
        <div className="px-2.5 pt-1.5 text-2xs font-semibold break-words text-ink-faint">
          {item.group}
        </div>
      ) : null}
      <CommandItem
        className="fdy-slash-item flex-col items-start gap-0.5"
        onMouseDown={keepFocus ? (event) => event.preventDefault() : undefined}
        onSelect={() => onSelect(index)}
        value={slashSuggestionId(item)}
      >
        <SkillLabel item={item} />
      </CommandItem>
    </Fragment>
  ));
}

export function SlashMenu({
  items,
  activeIndex,
  query,
  onSelect,
  onActiveIndex,
  browse,
  more,
  status,
  pending,
  onActiveOption,
}: {
  items: SlashSuggestion[];
  activeIndex: number;
  query: string;
  onSelect: (index: number) => void;
  onActiveIndex: (index: number) => void;
  browse?: boolean;
  more?: boolean;
  status?: string;
  pending?: boolean;
  onActiveOption: (listId: string, optionId?: string) => void;
}) {
  const { t } = useTranslation("ui");
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const option = list.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    );
    option?.scrollIntoView({ block: "nearest" });
    onActiveOption(list.id, option?.id);
  }, [activeIndex, items, onActiveOption]);

  return (
    <Command
      className="fdy-slash-menu absolute bottom-[calc(100%-6px)] left-0 z-40 w-[min(440px,90vw)] max-w-full p-1.5 shadow-panel-focus"
      label={t("slashMenu.label")}
      onValueChange={(value) => {
        const index =
          value === browseValue && browse
            ? items.length
            : items.findIndex((item) => slashSuggestionId(item) === value);
        if (index >= 0) onActiveIndex(index);
      }}
      shouldFilter={false}
      value={
        items[activeIndex]
          ? slashSuggestionId(items[activeIndex])
          : browse
            ? browseValue
            : ""
      }
      vimBindings={false}
    >
      <CommandList className="max-h-[252px]" ref={listRef}>
        {status ? (
          <div className="px-2.5 py-1.5 text-xs text-ink-faint" role="status">
            {status}
          </div>
        ) : null}
        {!pending && (!status || query) ? (
          <CommandEmpty>
            {query
              ? t("slashMenu.empty", { query })
              : t("slashMenu.unavailable")}
          </CommandEmpty>
        ) : null}
        <SlashRows items={items} onSelect={onSelect} keepFocus />
        {browse ? (
          <CommandItem
            value={browseValue}
            onMouseDown={(event) => event.preventDefault()}
            onSelect={() => onSelect(items.length)}
          >
            {t("slashMenu.browse")}
          </CommandItem>
        ) : null}
        {more && !browse ? (
          <div className="px-2.5 py-1.5 text-xs text-ink-faint">
            {t("slashMenu.refine")}
          </div>
        ) : null}
      </CommandList>
    </Command>
  );
}

export function SlashBrowse({
  picker,
  onPick,
  onClose,
  returnFocusTo,
}: {
  picker: ComposerSlashPicker;
  onPick: (item: SlashSuggestion) => void;
  onClose: () => void;
  returnFocusTo: HTMLTextAreaElement | null;
}) {
  const { t } = useTranslation("ui");
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const [limit, setLimit] = useState(60);
  const { items, more } = picker.search(query, limit);
  return (
    <Dialog
      title={t("slashMenu.browse")}
      onClose={onClose}
      initialFocus={input}
      returnFocusTo={returnFocusTo}
    >
      <Command
        shouldFilter={false}
        label={t("slashMenu.label")}
        vimBindings={false}
      >
        <CommandInput
          aria-label={t("slashMenu.search")}
          placeholder={t("slashMenu.search")}
          ref={input}
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setLimit(60);
          }}
        />
        <CommandList className="max-h-[min(50dvh,420px)]">
          {picker.status ? (
            <div className="px-2.5 py-1.5 text-xs text-ink-faint" role="status">
              {picker.status}
            </div>
          ) : null}
          {!picker.pending ? (
            <CommandEmpty>
              {query
                ? t("slashMenu.empty", { query })
                : t("slashMenu.unavailable")}
            </CommandEmpty>
          ) : null}
          <SlashRows
            items={items}
            onSelect={(index) => onPick(items[index]!)}
          />
        </CommandList>
        {more ? (
          <Button
            onClick={() => setLimit((count) => count + 60)}
            size="sm"
            variant="ghost"
          >
            {t("slashMenu.more")}
          </Button>
        ) : null}
      </Command>
    </Dialog>
  );
}
