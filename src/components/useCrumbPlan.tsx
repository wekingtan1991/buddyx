import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { planBreadcrumb, type BreadcrumbPlan } from "../features/browser/breadcrumbPlan";

export interface UseCrumbPlanOptions {
  /** `…` 折叠按钮的文本（参与测宽）。 */
  overflowLabel: string;
  /** 每段 / `…` 按钮的排版类（含 padding 与字号），必须与真实渲染一致。 */
  itemClass: string;
  /** 段间分隔符字符。 */
  separator: string;
  /** 分隔符的排版类。 */
  separatorClass: string;
  /**
   * 每个可见单元（段 / `…` 按钮）之间的额外间隙估算（px）。
   *
   * 故意取偏大值：结算宁紧勿松——量少了会被容器 overflow-hidden 裁到
   * 当前段尾部（正好是本票要消灭的现象）。
   */
  gapPx: number;
}

export interface CrumbPlanHandles {
  /** 挂在真实面包屑容器上；宽度结算以它的 clientWidth 为准。 */
  containerRef: (node: HTMLElement | null) => void;
  /**
   * 同字号隐藏测量行（含按钮 padding 与分隔符）；由钩子渲染，
   * 调用方放进组件树任意一处即可。
   */
  measureRow: ReactNode;
  /** 当前可见段结算；首帧未测量前为 null（渲染全部段）。 */
  plan: BreadcrumbPlan | null;
}

/**
 * 宽度 → 可见段数的唯一结算入口（票 177）。
 *
 * 用与真实渲染同字号的隐藏行量每段宽（含按钮 padding 与分隔符），避免
 * canvas / CSS 字体不一致；只在挂载、内容或容器尺寸变化时结算，
 * 不在滚动或每次渲染时测量。jsdom 没有布局，测试通过注入
 * offsetWidth / clientWidth 触发结算。
 */
export function useCrumbPlan(labels: string[], options: UseCrumbPlanOptions): CrumbPlanHandles {
  const [plan, setPlan] = useState<BreadcrumbPlan | null>(null);
  const containerNodeRef = useRef<HTMLElement | null>(null);
  const measureNodeRef = useRef<HTMLDivElement | null>(null);
  // 标签数组 / 选项每次渲染都是新引用，渲染期不写 ref（React Compiler 口径）：
  // 在结算的布局效果里同步进 ref，读取只发生在 measure 内。
  const labelsRef = useRef(labels);
  const optionsRef = useRef(options);

  const measure = useCallback(() => {
    const row = measureNodeRef.current;
    const container = containerNodeRef.current;
    const currentOptions = optionsRef.current;
    if (!row || !container) {
      return;
    }
    const spans = row.children;
    if (spans.length !== labelsRef.current.length + 2) {
      return;
    }
    const menuWidth = (spans[0] as HTMLElement).offsetWidth + currentOptions.gapPx;
    const separatorWidth = (spans[1] as HTMLElement).offsetWidth + currentOptions.gapPx;
    const crumbWidths = labelsRef.current.map((_, index) => {
      const width = (spans[index + 2] as HTMLElement).offsetWidth;
      return index === 0 ? width : width + separatorWidth;
    });
    setPlan(planBreadcrumb(crumbWidths, container.clientWidth, menuWidth));
  }, []);

  // 带长度前缀编码：join("\n") 会让 ["a\nb"] 与 ["a", "b"] 撞成同一个键，
  // 跳过本该发生的重测（票 #235 第 13 条）。
  const labelsKey = labels.map((label) => `${label.length}:${label}`).join("|");
  useLayoutEffect(() => {
    labelsRef.current = labels;
    optionsRef.current = options;
    measure();
    // 结算只随内容变化触发；语言切换会改变标签，同样落到这里。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- labels 用结构 key 判定，数组引用每帧都在变
  }, [labelsKey, measure]);

  useEffect(() => {
    const container = containerNodeRef.current;
    if (!container || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure]);

  // 本地字体异步加载完成后字宽会变（票 #251）；首帧量到的是回退字体，
  // 必须等 fonts.ready 再结算一次，否则按回退宽度折叠出错误计划。
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) {
      return;
    }
    let active = true;
    void fonts.ready.then(() => {
      if (active) {
        measure();
      }
    });
    return () => {
      active = false;
    };
  }, [measure]);

  // 回调 ref 必须稳定：每次渲染换新函数会让 React 反复 detach/attach，
  // measure 在 attach 里触发就成了每帧渲染循环。
  const containerRef = useCallback((node: HTMLElement | null) => {
    containerNodeRef.current = node;
  }, []);
  const measureRef = useCallback(
    (node: HTMLDivElement | null) => {
      measureNodeRef.current = node;
      if (node) {
        // 隐藏行晚于布局效果挂载时（编辑态切回只读态）补一次结算。
        measure();
      }
    },
    [measure],
  );

  const measureRow = (
    <div
      ref={measureRef}
      aria-hidden="true"
      className="pointer-events-none invisible absolute flex"
    >
      {/* 文本走 data-text + ::before：测量行不产生 DOM 文本节点，避免与真实
          面包屑同名段重复（按文本的查询与无障碍树都会双匹配）。 */}
      <span
        className={`crumb-measure-item ${options.itemClass}`}
        data-text={options.overflowLabel}
      />
      <span
        className={`crumb-measure-item ${options.separatorClass}`}
        data-text={options.separator}
      />
      {labels.map((label, index) => (
        // 同名段（a/b/a）合法，按下标取键；行本身不进无障碍树。
        <span
          key={`${index}-${label}`}
          className={`crumb-measure-item ${options.itemClass}`}
          data-text={label}
        />
      ))}
    </div>
  );

  return { containerRef, measureRow, plan };
}
