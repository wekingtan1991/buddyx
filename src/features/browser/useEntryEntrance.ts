import { useEffect, useState } from "react";

/**
 * 票 #243：条目行 / 卡片的「首次挂载才播进场动画」判定。
 *
 * 虚拟列表滚出视口会卸载行、滚回来再挂载。按「挂载就播」写，滚动就是不停重播；
 * 所以用一个 pane 级的已见集合：
 *
 * 1. 首次渲染用 `useState` 惰性初值**只读不写**——StrictMode 的双渲染两次都得到
 *    true，动画不会被吃掉；
 * 2. `useEffect` 提交后才把 id 记进去；
 * 3. 滚回来重新挂载时 id 已在集合里 → false，静默渲染。
 *
 * 新增条目（建文件夹 / 粘贴）的 id 不在集合里，进场动画照播；换目录同样是新 id。
 * 集合只增不减：条目 id 全局唯一，量级等于「本次会话滚过的行数」，不做 LRU 是因为
 * 清空集合会让当前可见行集体重播——比内存更难看。
 */
export function useEntryEntrance(entryId: string, seen: Set<string>): boolean {
  const [entering] = useState(() => !seen.has(entryId));

  useEffect(() => {
    seen.add(entryId);
  }, [seen, entryId]);

  return entering;
}
