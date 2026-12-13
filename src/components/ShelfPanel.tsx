import { Copy, MoveRight, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { SHELF_MAX_ITEMS } from "../features/browser/shelfState";
import type { DirTarget, RootDescriptor } from "../ipc/contract";
import { Button, IconButton } from "./ui/Button";

/**
 * 收集项来源目录的展示名：取片段末段；根级取根 label。前端不拼路径
 * （coding-standards §7），末段只作展示，不参与任何路径操作。
 */
function sourceLabel(source: DirTarget, roots: RootDescriptor[]): string {
  const leaf = source.segments[source.segments.length - 1];
  if (leaf !== undefined) {
    return leaf;
  }
  return roots.find((root) => root.id === source.rootId)?.label ?? source.rootId;
}

/**
 * 暂存架面板（票 #119）：跨目录收集选区、一次性投递。
 *
 * 只展示收集项的名称与来源目录，投递走既有 copy/move 管线；空态不占位
 * （返回 null），加入第一项后才出现在主区左侧。
 */
export function ShelfPanel({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const entries = controller.shelf.entries;
  if (entries.length === 0) {
    return null;
  }
  const busy = controller.busy !== null;
  const canDeliver = controller.target !== null && !busy;

  return (
    <aside
      aria-label={t("browser.shelf.title")}
      className="flex w-60 shrink-0 flex-col border-r border-border bg-surface-raised"
    >
      <header className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
        <span className="text-body font-semibold tracking-tight">{t("browser.shelf.title")}</span>
        <span className="text-meta">
          {entries.length}/{SHELF_MAX_ITEMS}
        </span>
      </header>

      <ul className="min-h-0 flex-1 overflow-y-auto p-1">
        {entries.map((item, index) => {
          const source = sourceLabel(item.source, controller.state.roots);
          return (
            <li
              key={item.entry.id}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-body" title={item.entry.name}>
                  {item.entry.name}
                </div>
                <div className="truncate text-meta" title={source}>
                  {source}
                </div>
              </div>
              <IconButton
                label={t("browser.shelf.remove", { name: item.entry.name })}
                onClick={() => controller.removeFromShelf(index)}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </IconButton>
            </li>
          );
        })}
      </ul>

      <footer className="flex shrink-0 flex-col gap-1 border-t border-border p-2">
        <Button
          variant="secondary"
          onClick={controller.clearShelf}
          className="w-full justify-center"
        >
          <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
          {t("browser.shelf.clear")}
        </Button>
        <Button
          onClick={() => void controller.deliverShelfToCurrent("copy")}
          disabled={!canDeliver}
          className="w-full justify-center"
        >
          <Copy size={14} strokeWidth={2} aria-hidden="true" />
          {t("browser.shelf.deliverCopy")}
        </Button>
        <Button
          onClick={() => void controller.deliverShelfToCurrent("move")}
          disabled={!canDeliver}
          className="w-full justify-center"
        >
          <MoveRight size={14} strokeWidth={2} aria-hidden="true" />
          {t("browser.shelf.deliverMove")}
        </Button>
      </footer>
    </aside>
  );
}
