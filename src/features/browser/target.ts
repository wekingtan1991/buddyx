import type { DirTarget } from "../../ipc/contract";

/**
 * 逻辑目标的稳定键：用于比较事件目标、栏位目标与列快照身份，不还原路径。
 *
 * 单独成模块（票 #126）：列状态与浏览器状态都要用它，放在 browserState
 * 会形成循环依赖；这里只有纯函数，不持有任何状态。
 */
export function targetKey(target: DirTarget): string {
  return [target.rootId, ...target.segments].join("\u0000");
}

export function sameTarget(left: DirTarget | null, right: DirTarget | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.rootId === right.rootId &&
    left.segments.length === right.segments.length &&
    left.segments.every((segment, index) => segment === right.segments[index])
  );
}
