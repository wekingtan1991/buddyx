import { useCallback, useEffect, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type {
  DirTarget,
  OperationFailure,
  RestoreRename,
  RootDescriptor,
  SortKey,
  SortSpec,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import type { BrowserAction, BrowserState } from "./browserState";
import { currentTarget, entryAt, selectionIntent, singleSelectedIndex } from "./browserState";
import { clipboardReducer } from "./clipboardState";
import type { AddressResolution, ExternalLinkPrompt } from "./controllerTypes";
import type { TabsAction, TabsState } from "./tabState";
import type { ViewMode } from "./viewMode";

/** 导航域的注入依赖：客户点、派发器、根登记与活动栏实时镜像。 */
export interface NavigationDeps {
  client: IpcClient;
  /** 浏览动作派发到活动标签。 */
  dispatch: (action: BrowserAction) => void;
  /** 浏览动作精确派发到指定标签。 */
  dispatchAt: (tabId: string, action: BrowserAction) => void;
  /** 标签级动作（rootsLoaded）。 */
  dispatchTabs: (action: TabsAction) => void;
  /** 会话内登记根描述符（控制器持有 discoveredRoots 状态）。 */
  rememberRoot: (root: RootDescriptor) => void;
  /** 地址描述 effect 按渲染值遍历全部标签。 */
  tabsState: TabsState;
  tabsStateRef: { current: TabsState };
  stateRef: { current: BrowserState };
  targetRef: { current: DirTarget | null };
  /** 启动 nonce：失败后的 reload 递增重拉根清单。 */
  bootNonce: number;
  /** 当前视图形态：列视图里打开文件夹 = 展开下一列，不再替换当前目录。 */
  viewMode: ViewMode;
  /** 打开条目的可见反馈（noAssociation / needsDownload）。 */
  showNotice: (messageKey: string, renames: RestoreRename[], failures: OperationFailure[]) => void;
  /** 解析 / 打开 / 属性失败的统一错误出口。 */
  reportError: (error: unknown) => void;
  /** 剪贴板派发（Ctrl+C / Ctrl+X 写应用内剪贴板）。 */
  dispatchClipboard: (action: Parameters<typeof clipboardReducer>[1]) => void;
}

/** 导航域：地址解析、打开条目、历史、排序、剪贴板与属性（票 188/200）。 */
export function useNavigation({
  client,
  dispatch,
  dispatchAt,
  dispatchTabs,
  rememberRoot,
  tabsState,
  tabsStateRef,
  stateRef,
  targetRef,
  bootNonce,
  viewMode,
  showNotice,
  reportError,
  dispatchClipboard,
}: NavigationDeps) {
  const [externalConfirmPrompt, setExternalConfirmPrompt] = useState<ExternalLinkPrompt | null>(
    null,
  );
  /** 已发起过地址文本解析的 `${tabId}:${generation}`，失败不重试造成风暴。 */
  const describedRef = useRef(new Set<string>());

  // 首屏：拉根清单（标签侧 reducer 自带初始目标导航）。失败落 ErrorBanner，
  // 「重试」走 reload（bootNonce 递增重跑本 effect）。
  useEffect(() => {
    let cancelled = false;

    void client
      .getBrowserHome()
      .then((home) => {
        if (!cancelled) {
          dispatch({ type: "homeLoaded", home });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          dispatch({ type: "homeFailed", error: toIpcError(error) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bootNonce, client, dispatch]);

  // 每个标签的地址显示文本都由后端从逻辑目标格式化（分屏栏头也要用）；
  // 过期目标的结果由 reducer 丢弃。
  useEffect(() => {
    for (const tab of tabsState.tabs) {
      const tabTarget = currentTarget(tab.browser);
      if (!tabTarget || tab.browser.addressText !== "") {
        continue;
      }
      const key = `${tab.id}:${tab.browser.generation}`;
      if (describedRef.current.has(key)) {
        continue;
      }
      describedRef.current.add(key);
      void client
        .describeNavigationTarget(tabTarget)
        .then((view) => {
          rememberRoot(view.root);
          dispatchAt(tab.id, {
            type: "addressTextLoaded",
            target: tabTarget,
            text: view.displayPath,
          });
        })
        .catch(() => {
          dispatchAt(tab.id, { type: "addressTextLoaded", target: tabTarget, text: "" });
        });
    }
  }, [client, dispatchAt, rememberRoot, tabsState]);

  const navigateTo = useCallback(
    (next: DirTarget) => {
      dispatch({ type: "navigate", target: next });
    },
    [dispatch],
  );

  /** 地址栏提交：只把用户输入的文本交给后端解析，成功后再导航。 */
  const navigateFromAddress = useCallback(
    async (input: string): Promise<AddressResolution> => {
      try {
        const view = await client.resolveNavigationTarget(input);
        rememberRoot(view.root);
        dispatch({ type: "navigate", target: view.target });
        dispatch({ type: "addressTextLoaded", target: view.target, text: view.displayPath });
        return { ok: true, view };
      } catch (error: unknown) {
        return { ok: false, error: toIpcError(error) };
      }
    },
    [client, dispatch, rememberRoot],
  );

  const focusAddress = useCallback(() => {
    dispatch({ type: "focusAddress" });
  }, [dispatch]);

  /** Ctrl+F：只请求聚焦，不改过滤词（输入框自己在空态时可直接打字）。 */
  const focusFilter = useCallback(() => {
    dispatch({ type: "filter", action: { type: "focus" } });
  }, [dispatch]);

  // 票 #163：单实例 --open 转发——第二次启动被拦截后，已运行实例收到
  // 解析好的 DirTarget，前端在当前活动标签页导航。无 --open 时不推事件，
  // 只聚焦窗口（Rust 侧已完成）。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void client
      .onSingleInstanceNavigate((target) => {
        if (!active) {
          return;
        }
        navigateTo(target);
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch(() => {
        // 订阅失败不影响主流程；单实例转发是增益机制。
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [client, navigateTo]);

  const setFilterDraft = useCallback(
    (text: string) => {
      dispatch({ type: "filter", action: { type: "draft", text } });
    },
    [dispatch],
  );

  const clearFilter = useCallback(() => {
    dispatch({ type: "filter", action: { type: "clear" } });
  }, [dispatch]);

  const focusList = useCallback(() => {
    dispatch({ type: "filter", action: { type: "listFocus" } });
  }, [dispatch]);

  /**
   * 按显式逻辑目标打开文件（票 #188 / #126）。
   *
   * 列视图的非活动列也能双击文件：目标与条目都由调用方带过来，不依赖
   * 活动栏闭包；过期 id、无关联、占位、.url 确认仍走同一套可见反馈。
   */
  const openEntryAt = useCallback(
    (target: DirTarget, entry: { id: string; name: string }) => {
      const payload = { target, entry };
      void client
        .openEntry(payload)
        .then((outcome) => {
          switch (outcome.result) {
            case "opened":
              break;
            case "noAssociation":
              showNotice("ipc.open.noAssociation", [], []);
              break;
            case "needsDownload":
              showNotice("ipc.open.needsDownload", [], []);
              break;
            case "needsExternalConfirm":
              // `.url` 外链两阶段确认（coding-standards §6）：自绘确认框带
              // 目标预览（票 #234）；拒绝停在原地，确认后带 allowExternal
              // 重发（confirmExternalOpen）。控制器只登记意图，不弹系统框。
              setExternalConfirmPrompt({
                target,
                entry,
                url: outcome.url ?? "",
              });
              break;
          }
        })
        .catch(reportError);
    },
    [client, reportError, showNotice],
  );

  /** 在指定栏里打开条目（票 188：目录进导航，文件交给系统默认动作）。 */
  const openIndexAt = useCallback(
    (tabId: string, index: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const entry = entryAt(tab.browser.pages, index);
      const tabTarget = currentTarget(tab.browser);
      if (!entry || !tabTarget) {
        return;
      }
      // EntrySummary.name 在 M0 就是磁盘上的名称（无 .lnk 显示名分离），
      // 可以直接作为下一级片段；将来做显示名分离时必须改用独立 segment 字段。
      if (entry.kind === "directory") {
        if (viewMode === "columns") {
          // 列视图：Enter / 右键「打开」= 展开下一列；不再替换当前目录。
          dispatchAt(tabId, {
            type: "columnOpenFolder",
            index: tab.browser.columns.before.length,
            row: index,
            entryId: entry.id,
            entryName: entry.name,
          });
          return;
        }
        dispatchAt(tabId, {
          type: "navigate",
          target: { rootId: tabTarget.rootId, segments: [...tabTarget.segments, entry.name] },
        });
        return;
      }
      openEntryAt(tabTarget, { id: entry.id, name: entry.name });
    },
    [dispatchAt, openEntryAt, tabsStateRef, viewMode],
  );

  const openIndex = useCallback(
    (index: number) => openIndexAt(tabsState.activeId, index),
    [openIndexAt, tabsState.activeId],
  );

  const openRoot = useCallback(
    (rootId: string) => {
      navigateTo({ rootId, segments: [] });
    },
    [navigateTo],
  );

  const goBack = useCallback(() => dispatch({ type: "goBack" }), [dispatch]);
  const goForward = useCallback(() => dispatch({ type: "goForward" }), [dispatch]);
  const goUp = useCallback(() => dispatch({ type: "goUp" }), [dispatch]);

  /**
   * 重拉根清单（票 #143）。
   *
   * 只采纳后端下发的根与快速访问，`initialTarget` 一律丢弃——刷新根不是导航，
   * 换掉当前目录与历史就等于把用户踢回启动目录。失败走统一错误出口，侧栏
   * 保留刷新前的清单。
   */
  const refreshRoots = useCallback(() => {
    void client
      .getBrowserHome()
      .then((home) => {
        dispatchTabs({ type: "rootsLoaded", roots: home.roots, quickAccess: home.quickAccess });
      })
      .catch(reportError);
  }, [client, dispatchTabs, reportError]);

  /** 活动栏排序（表头按钮）；分屏下作用于活动栏。 */
  const sortBy = useCallback(
    (key: SortKey) => {
      dispatch({ type: "setSort", key });
    },
    [dispatch],
  );

  /** 设置面板改默认排序时：所有标签立刻重排，之后的新标签也用它起步。 */
  const applyDefaultSort = useCallback(
    (sort: SortSpec) => {
      dispatchTabs({ type: "applyDefaultSort", sort });
    },
    [dispatchTabs],
  );

  const copySelection = useCallback(() => {
    // 从 ref 读最新状态：连续按键（如 Ctrl+X 紧跟 Ctrl+V）时闭包可能还是上一帧。
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "copy", source: currentTarget, selection });
    // 票 205 AC8：应用内复制的同时尽力写 OS 剪贴板（CF_HDROP），无鼠标用户
    // Ctrl+C 后也能在 Explorer / 微信等任意落点粘贴。写失败不致命——应用内
    // 复制已生效，提示「系统剪贴板不可用」即可；选区解析失败走统一错误出口。
    void client
      .copyEntriesToClipboard({
        source: currentTarget,
        entries: selection.entries,
        range: selection.range,
      })
      .then((outcome) => {
        if (!outcome.osClipboard) {
          reportError({
            code: "IO_ERROR",
            messageKey: "ipc.error.clipboardCopyFailed",
            params: {},
          });
        }
      })
      .catch(reportError);
  }, [client, dispatchClipboard, reportError, targetRef, stateRef]);

  const cutSelection = useCallback(() => {
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "cut", source: currentTarget, selection });
    // 票 #336：应用内剪切的同时写 OS 剪贴板并声明 MOVE（Preferred DropEffect），
    // Explorer 粘贴我们的剪切载荷会执行剪切，反之亦然。写失败不致命——应用内
    // 剪切已生效，提示「系统剪贴板不可用」即可；选区解析失败走统一错误出口。
    void client
      .cutEntriesToClipboard({
        source: currentTarget,
        entries: selection.entries,
        range: selection.range,
      })
      .then((outcome) => {
        if (!outcome.osClipboard) {
          reportError({
            code: "IO_ERROR",
            messageKey: "ipc.error.clipboardCutFailed",
            params: {},
          });
        }
      })
      .catch(reportError);
  }, [client, dispatchClipboard, reportError, targetRef, stateRef]);

  /**
   * 复制路径（票 200，Ctrl+Shift+C / 右键「复制路径」）：后端按条目 id 解析
   * 真实路径并直接写 OS 剪贴板文本，多选按行拼接、行序=当前列表排序；回执
   * 只带回条目名（coding-standards §7）。与文件操作剪贴板（Ctrl+C）互不相干，
   * 不写 dispatchClipboard。
   */
  const copySelectionPaths = useCallback(() => {
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    void client
      .copyEntryPaths({
        source: currentTarget,
        entries: selection.entries,
        range: selection.range,
      })
      .then((outcome) => {
        if (!outcome.osClipboard) {
          reportError({
            code: "IO_ERROR",
            messageKey: "ipc.error.clipboardCopyFailed",
            params: {},
          });
        }
      })
      .catch(reportError);
  }, [client, reportError, targetRef, stateRef]);

  /**
   * 属性（票 200，右键菜单）：仅单选；单条目请求交后端，SHObjectProperties
   * 跑在独立 STA 线程、立即回执不冻结 UI。解析/验伪失败回结构化错误
   * （`entryHandleExpired` 会顺带刷新列表）；对话框线程内的失败留在诊断日志。
   */
  const showEntryProperties = useCallback(() => {
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry || !currentTarget) {
      return;
    }
    void client
      .showEntryProperties({
        target: currentTarget,
        entry: { id: entry.id, name: entry.name },
      })
      .catch(reportError);
  }, [client, reportError, targetRef, stateRef]);

  /**
   * 打开文件所在位置（票 200，右键菜单）：纯前端——导航到父目录并定位选中
   * 该条目，不加 IPC 命令。根级条目没有「所在位置」（菜单项禁用之外这里
   * 再守一道）。定位意图经 `beginReveal` 交给 pageLoaded：页里命中即选中
   * 并滚入视口，未命中保留意图等下一页，换代自动作废。
   */
  const revealEntry = useCallback(() => {
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null || !currentTarget) {
      return;
    }
    if (currentTarget.segments.length === 0) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry) {
      return;
    }
    navigateTo({ rootId: currentTarget.rootId, segments: currentTarget.segments.slice(0, -1) });
    dispatch({ type: "beginReveal", name: entry.name });
  }, [dispatch, navigateTo, targetRef, stateRef]);

  /** 外链确认（票 #234）：按登记的请求原样重发，只多带 allowExternal。 */
  const confirmExternalOpen = useCallback(() => {
    const pending = externalConfirmPrompt;
    setExternalConfirmPrompt(null);
    if (!pending) {
      return;
    }
    void client
      .openEntry({ target: pending.target, entry: pending.entry, allowExternal: true })
      .catch(reportError);
  }, [client, externalConfirmPrompt, reportError]);

  const cancelExternalOpen = useCallback(() => {
    // 拒绝外链：停在原地。登记的意图直接作废，同一文件可再次发起。
    setExternalConfirmPrompt(null);
  }, []);

  return {
    externalConfirmPrompt,
    navigateTo,
    navigateFromAddress,
    focusAddress,
    focusFilter,
    setFilterDraft,
    clearFilter,
    focusList,
    openIndexAt,
    openEntryAt,
    openIndex,
    openRoot,
    goBack,
    goForward,
    goUp,
    refreshRoots,
    sortBy,
    applyDefaultSort,
    copySelection,
    cutSelection,
    copySelectionPaths,
    showEntryProperties,
    revealEntry,
    confirmExternalOpen,
    cancelExternalOpen,
  };
}
