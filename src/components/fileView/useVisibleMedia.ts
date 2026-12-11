import type { EntryIcon, EntryThumbnail } from "../../ipc/contract";
import { useEntryIcons } from "../../features/browser/useEntryIcons";
import { useEntryThumbnails } from "../../features/browser/useEntryThumbnails";

/**
 * 可见窗口的图标与缩略图（票 #14 / #59，#273 抽共享）：只为可见条目取图；
 * 离屏行不请求、不占前端位图展示表。列表与网格共用同一套 LRU/像素预算，
 * 不新增 IPC。
 */
export function useVisibleMedia({
  getEntryIcon,
  getEntryThumbnail,
  visibleIds,
  thumbnailsEnabled,
  thumbnailClearNonce = 0,
  thumbnailReloadNonce = 0,
}: {
  /** 票 #14：按条目 id 取 Shell 图标；不传时保持类型映射字形（测试/无图标环境）。 */
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  /** 票 #59：按条目 id 取 Shell 缩略图；不传时不请求。 */
  getEntryThumbnail?: (entryId: string) => Promise<EntryThumbnail>;
  /** 可见窗口的条目 id：列表按可见行、网格按可见行×列各自算好传入。 */
  visibleIds: string[];
  /** 缩略图列（列表）/大图区（网格）是否启用；关闭时不请求、不占位图展示表。 */
  thumbnailsEnabled: boolean;
  /** 最小化 / 持续失焦后像素清空的自增序号。 */
  thumbnailClearNonce?: number;
  /** 恢复前台后重新取图的自增序号。 */
  thumbnailReloadNonce?: number;
}) {
  const iconUrls = useEntryIcons(getEntryIcon, visibleIds);
  const thumbnailUrls = useEntryThumbnails(
    getEntryThumbnail,
    visibleIds,
    thumbnailsEnabled,
    thumbnailClearNonce,
    thumbnailReloadNonce,
  );
  return { iconUrls, thumbnailUrls };
}
