/**
 * 面包屑溢出结算：宽度 → 可见段数（票 177）。
 *
 * 纯函数、无框架依赖，便于对 UNC / 中文 / 20 层深 / 超长单段做穷举单测。
 * 口径对齐资源管理器：当前目录永远优先，先折叠祖先（含根），祖先全部
 * 折叠后仍放不下才允许截断当前段自身；被折叠的层级收进 `…` 菜单。
 */

export interface BreadcrumbPlan {
  /**
   * 第一个可见的祖先下标（0 = 根）。`visibleFrom === n-1` 表示祖先全部
   * 折叠，只剩当前段（配合 `showMenu` 判断是否有折叠入口）。
   */
  visibleFrom: number;
  /** 是否显示 `…` 折叠菜单按钮（有被折叠的层级时才出现）。 */
  showMenu: boolean;
  /** 祖先全部折叠后仍放不下 → 当前段自身截断（省略号 + 完整路径 tooltip）。 */
  currentTruncated: boolean;
}

/** 抗测量亚像素误差的保留量：宁可少显示一段，也不让当前段被裁半个字符。 */
const SAFETY_PX = 2;

/**
 * 结算可见段。
 *
 * @param crumbWidths 每段总宽（含自身 padding、前置分隔符与间隙），
 *   下标 0 = 根、n-1 = 当前段；调用方用同字号隐藏行量得。
 * @param containerWidth 可用容器宽。
 * @param menuWidth `…` 按钮及其前置间隙的总宽。
 */
export function planBreadcrumb(
  crumbWidths: number[],
  containerWidth: number,
  menuWidth: number,
): BreadcrumbPlan {
  const n = crumbWidths.length;
  if (n === 0) {
    return { visibleFrom: 0, showMenu: false, currentTruncated: false };
  }
  if (containerWidth <= 0) {
    // 0 宽按「未测量」处理，全显。jsdom 没有布局时量得 0；真实渲染里
    // 已渲染的地址栏不会有 0 宽，宁可全显也不凭空折叠。
    return { visibleFrom: 0, showMenu: false, currentTruncated: false };
  }

  const currentWidth = crumbWidths[n - 1];
  let showMenu = false;
  let visibleFrom = n - 1;

  // 菜单按钮只有在「确有折叠」后才占用宽度，占用后要重算一次（至多两轮收敛：
  // 预留菜单只会让可用预算变小，折叠数单调不减）。
  for (let pass = 0; pass < 2; pass += 1) {
    let budget = containerWidth - SAFETY_PX - (showMenu ? menuWidth : 0);
    if (budget < currentWidth) {
      // 当前段独占容器并自身截断；仍有祖先时它们全部进菜单。
      return { visibleFrom: n - 1, showMenu: n > 1, currentTruncated: true };
    }
    budget -= currentWidth;
    visibleFrom = n - 1;
    for (let i = n - 2; i >= 0; i -= 1) {
      // 从最近祖先向根方向填充；放不下的那一段连同更早的祖先一起折叠，
      // 不做半段截断（资源管理器口径）。
      if (budget < crumbWidths[i]) {
        break;
      }
      budget -= crumbWidths[i];
      visibleFrom = i;
    }
    if (visibleFrom === 0 || showMenu) {
      break;
    }
    showMenu = true;
  }
  return { visibleFrom, showMenu, currentTruncated: false };
}
