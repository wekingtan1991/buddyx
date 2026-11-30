import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { EntryKind, EntrySummary, SortKey } from "../ipc/contract";
import { entryAt, isIndexSelected, type BrowserState } from "../features/browser/browserState";
import type { BrowserController, RenameTarget } from "../features/browser/useDirectoryBrowser";
import { extensionOf, formatModified, formatSize } from "../lib/format";

/** 行高固定，虚拟列表无需逐行测量；M2 做紧凑/舒适密度时可换成动态值。 */
const ROW_HEIGHT = 30;

/** 列宽与行共用同一套栅格，保证表头和数据行对齐。 */
const GRID_COLUMNS = "grid grid-cols-[minmax(0,1fr)_9.5rem_6.5rem_5.5rem] items-center gap-3";

const COLUMNS: { key: SortKey; labelKey: string; alignRight?: boolean }[] = [
  { key: "name", labelKey: "browser.columns.name" },
  { key: "modified", labelKey: "browser.columns.modified" },
  { key: "kind", labelKey: "browser.columns.kind" },
  { key: "size", labelKey: "browser.columns.size", alignRight: true },
];

export function FileList({ controller }: { controller: BrowserController }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "zh-CN";
  const scrollRef = useRef<HTMLDivElement>(null);
  const { state, activeTabId, scrollTop, trackScroll } = controller;
  const previousTabId = useRef(activeTabId);
  const status = resolveStatus(state);
  const targetKey = controller.target
    ? `${controller.target.rootId}\u0000${controller.target.segments.join("\u0000")}`
    : "";

  // TanStack Virtual 返回的函数不满足 React Compiler 的可记忆化前提，编译器会跳过
  // 记忆化本组件；虚拟列表的正确性依赖它自身的订阅机制，这里显式豁免。
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: state.total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 16,
    getItemKey: (index) => entryAt(state.pages, index)?.id ?? `placeholder-${index}`,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const firstVisible = virtualItems.length > 0 ? virtualItems[0].index : 0;
  const lastVisible = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : 0;
  const { ensurePages, retryNonce } = controller;

  useEffect(() => {
    ensurePages(firstVisible, lastVisible);
  }, [ensurePages, firstVisible, lastVisible, retryNonce]);

  // 键盘移动选中行时把它滚进视口，方向键不会把焦点带出屏幕。
  useEffect(() => {
    if (state.cursor !== null) {
      virtualizer.scrollToIndex(state.cursor, { align: "auto" });
    }
  }, [state.cursor, virtualizer]);

  // 目录或排序变化回到顶部；切换标签则还原该标签上次离开时的滚动位置。
  // 列表在加载态会短暂卸载，所以必须等到新的滚动容器就位（status 为 null）。
  useEffect(() => {
    if (status !== null) {
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const switchedTab = previousTabId.current !== activeTabId;
    previousTabId.current = activeTabId;
    const offset = switchedTab ? scrollTop : 0;
    node.scrollTop = offset;
    virtualizer.scrollToOffset(offset);
    trackScroll(offset);
  }, [
    activeTabId,
    scrollTop,
    trackScroll,
    status,
    targetKey,
    state.sort.key,
    state.sort.direction,
    virtualizer,
  ]);

  // 列表首次出现（加载完成）或切目录后把焦点交给它，键盘流不中断。
  useEffect(() => {
    if (status === null) {
      scrollRef.current?.focus();
    }
  }, [status, targetKey]);

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div
        className={`${GRID_COLUMNS} shrink-0 border-b border-border bg-surface-raised px-3 py-1.5 text-xs text-text-muted`}
      >
        {COLUMNS.map((column) => {
          const active = state.sort.key === column.key;
          const indicator = active ? (state.sort.direction === "asc" ? "↑" : "↓") : "";
          return (
            <div key={column.key} className={column.alignRight ? "text-right" : undefined}>
              <button
                type="button"
                onClick={() => controller.sortBy(column.key)}
                className={`inline-flex items-center gap-1 rounded px-1 py-0.5 hover:text-text ${
                  active ? "font-medium text-text" : ""
                }`}
                title={t("browser.sort.by", { column: t(column.labelKey) })}
              >
                {t(column.labelKey)}
                <span aria-hidden="true" className="w-3 text-accent">
                  {indicator}
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {status ? (
        <div className="grid min-h-0 flex-1 place-items-center px-6 text-sm text-text-muted">
          {t(`browser.state.${status}`)}
        </div>
      ) : (
        <div
          ref={scrollRef}
          role="listbox"
          aria-label={t("browser.list.label")}
          aria-multiselectable="true"
          aria-activedescendant={state.cursor !== null ? rowId(state.cursor) : undefined}
          tabIndex={0}
          onScroll={(event) => trackScroll(event.currentTarget.scrollTop)}
          className="min-h-0 flex-1 overflow-auto outline-none"
        >
          <div
            style={{
              height: virtualizer.getTotalSize(),
              position: "relative",
              width: "100%",
            }}
          >
            {virtualItems.map((item) => {
              const entry = entryAt(state.pages, item.index);
              const selected = isIndexSelected(state, item.index);
              return (
                <div
                  key={item.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: item.size,
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  {entry ? (
                    <EntryRow
                      entry={entry}
                      index={item.index}
                      total={state.total}
                      selected={selected}
                      locale={locale}
                      renaming={controller.renaming}
                      onRenameCommit={controller.commitRename}
                      onRenameCancel={controller.cancelRename}
                      onSelect={(extend) => {
                        controller.selectIndex(item.index, extend);
                        scrollRef.current?.focus();
                      }}
                      onOpen={() => controller.openIndex(item.index)}
                    />
                  ) : (
                    <div aria-hidden="true" className={`${GRID_COLUMNS} h-full px-3`}>
                      <div className="skeleton h-3 w-2/5 rounded" />
                      <div className="skeleton h-3 w-20 rounded" />
                      <div className="skeleton h-3 w-14 rounded" />
                      <div className="skeleton ml-auto h-3 w-12 rounded" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function EntryRow({
  entry,
  index,
  total,
  selected,
  locale,
  renaming,
  onRenameCommit,
  onRenameCancel,
  onSelect,
  onOpen,
}: {
  entry: EntrySummary;
  index: number;
  total: number;
  selected: boolean;
  locale: string;
  renaming: RenameTarget | null;
  onRenameCommit: (name: string) => Promise<void>;
  onRenameCancel: () => void;
  onSelect: (extend: boolean) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const extension = entry.kind === "file" ? extensionOf(entry.name) : "";
  const kind =
    entry.kind === "directory"
      ? t("browser.kind.directory")
      : extension
        ? t("browser.kind.file", { ext: extension.toUpperCase() })
        : t("browser.kind.unknownFile");
  const editing = renaming?.id === entry.id;

  return (
    <div
      id={rowId(index)}
      role="option"
      aria-selected={selected}
      aria-posinset={index + 1}
      aria-setsize={total}
      onClick={(event) => {
        // 编辑态里的点击属于输入框：不抢焦点、也不改选区。
        if (editing) {
          return;
        }
        onSelect(event.shiftKey);
      }}
      onDoubleClick={() => {
        if (!editing) {
          onOpen();
        }
      }}
      className={`${GRID_COLUMNS} h-full cursor-default px-3 text-[13px] hover:bg-surface-hover aria-selected:bg-selection aria-selected:text-accent-strong`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <EntryGlyph kind={entry.kind} />
        {editing ? (
          <RenameInput
            initial={entry.name}
            label={t("browser.rename.label")}
            hint={t("browser.rename.hint")}
            onCommit={onRenameCommit}
            onCancel={onRenameCancel}
          />
        ) : (
          <span className="truncate" title={entry.name}>
            {entry.name}
          </span>
        )}
        {entry.isPlaceholder ? (
          <span className="shrink-0 rounded border border-accent/30 bg-accent/10 px-1 text-[10px] leading-4 text-accent">
            {t("browser.placeholderBadge")}
          </span>
        ) : null}
      </div>
      <div className="truncate text-xs tabular-nums text-text-muted">
        {formatModified(entry.modifiedAtMs, locale)}
      </div>
      <div className="truncate text-xs text-text-muted">{kind}</div>
      <div className="truncate text-right text-xs tabular-nums text-text-muted">
        {formatSize(entry.sizeBytes, locale)}
      </div>
    </div>
  );
}

/**
 * 内联重命名输入。
 *
 * Enter 提交、Esc 取消、失焦提交（与 Explorer 一致）。`settled` 防止
 * 「Enter 提交后又触发 blur」把同一次改名提交两遍。
 */
function RenameInput({
  initial,
  label,
  hint,
  onCommit,
  onCancel,
}: {
  initial: string;
  label: string;
  hint: string;
  onCommit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const settled = useRef(false);

  const commit = (name: string) => {
    if (settled.current) {
      return;
    }
    settled.current = true;
    void onCommit(name);
  };

  return (
    <input
      // F2 是键盘命令，焦点必须落到输入框才能继续输入；这是有意的自动聚焦。
      autoFocus
      value={value}
      aria-label={label}
      title={hint}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        // 输入框里的按键不再冒泡给列表的全局快捷键。
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          commit(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          if (!settled.current) {
            settled.current = true;
            onCancel();
          }
        }
      }}
      onBlur={() => commit(value)}
      className="min-w-0 flex-1 rounded border border-accent bg-surface px-1 py-0.5 text-[13px] text-text outline-none"
    />
  );
}

function EntryGlyph({ kind }: { kind: EntryKind }) {
  if (kind === "directory") {
    return (
      <svg aria-hidden="true" viewBox="0 0 20 16" className="h-3.5 w-4 shrink-0 text-accent">
        <path
          fill="currentColor"
          d="M1.5 3A1.5 1.5 0 0 1 3 1.5h4.1l1.6 2H17A1.5 1.5 0 0 1 18.5 5v8A1.5 1.5 0 0 1 17 14.5H3A1.5 1.5 0 0 1 1.5 13z"
        />
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 16 20" className="h-4 w-3.5 shrink-0 text-text-muted">
      <path
        fill="currentColor"
        opacity="0.25"
        d="M2 2a1.5 1.5 0 0 1 1.5-1.5h6L14.5 5v13A1.5 1.5 0 0 1 13 19.5H3.5A1.5 1.5 0 0 1 2 18z"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        d="M3 2a1 1 0 0 1 1-1h5l4.5 4.5V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"
      />
    </svg>
  );
}

function rowId(index: number): string {
  return `entry-row-${index}`;
}

/** 列表区域的状态码；返回 `null` 表示可以渲染行。 */
function resolveStatus(state: BrowserState): string | null {
  if (state.boot === "loading") {
    return "loading";
  }
  if (state.boot === "failed") {
    return "bootFailed";
  }
  if (state.history.length === 0) {
    return "noRoots";
  }
  if (state.phase === "loading" && state.total === 0) {
    return "loading";
  }
  if (state.phase === "error" && state.total === 0) {
    return "loadFailed";
  }
  if (state.total === 0) {
    return "empty";
  }
  return null;
}
