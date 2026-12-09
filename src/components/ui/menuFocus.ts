/**
 * 菜单打开时把焦点放到首个可用项。
 *
 * Radix 的公开类型没暴露 `onOpenAutoFocus`（Content 内部会把它转给 FocusScope），
 * 因此用对象展开注入。菜单项是 `tabIndex=-1`，FocusScope 找不到可聚焦控件会把
 * 焦点放在面板本体；这里按 Radix 的一贯口径改成落在首个未禁用的 menuitem。
 */
export function focusFirstItemOnOpen() {
  return {
    onOpenAutoFocus: (event: Event) => {
      event.preventDefault();
      const content = event.target;
      if (content instanceof HTMLElement) {
        content.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')?.focus();
      }
    },
  };
}
