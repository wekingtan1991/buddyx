import type { EntryIcon } from "../../ipc/contract";
import { useEntryIcons } from "../../features/browser/useEntryIcons";

/**
 * 可见窗口的图标（票 #14，#273 抽共享）：只为可见条目取图；离屏行不请求、
 * 不占前端位图展示表。（缩略图管线已随票 #362 移除；本钩子保留「可见媒体」
 * 的语义边界，二期回归时在此扩展。）
 */
export function useVisibleMedia({
  getEntryIcon,
  visibleIds,
}: {
  /** 票 #14：按条目 id 取 Shell 图标；不传时保持类型映射字形（测试/无图标环境）。 */
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  /** 可见窗口的条目 id：列表按可见行、网格按可见行×列各自算好传入。 */
  visibleIds: string[];
}) {
  const iconUrls = useEntryIcons(getEntryIcon, visibleIds);
  return { iconUrls };
}
