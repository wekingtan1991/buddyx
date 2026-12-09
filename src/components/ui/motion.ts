import {
  motionTokens,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";

/**
 * 票 #243：手写 Motion 组件的共享动效参数。
 *
 * 库版 Button 只吃 `hoverScale/tapScale` 两个数，其余组件没有等价物，所以
 * Input / Badge / Toolbar / 浮层与列表行自己写 `motion.*`。参数**直接取库的
 * motionTokens**（而不是抄一份数字）：spring 曲线与 `AnimateUIProvider tempo`
 * 的缩放跟库版同源，改一处全端一致。
 */

/** hover 放大一档：规格 0003 §4 L1 定的 1.01–1.02，取上限。 */
export const HOVER_SCALE = 1.02;

/** 按下缩小一档：与库版 Button 的默认 `tapScale` 同值（motionTokens.scale.press）。 */
export const TAP_SCALE = motionTokens.scale.press;

/** 库版按钮的 press spring（stiffness 550 / damping 30）。 */
export function usePressTransition() {
  return useTempoTransition(motionTokens.spring.press);
}

/** 挂载 / 新增条目的进场 spring（stiffness 200 / damping 20）。 */
export function useEntranceTransition() {
  return useTempoTransition(motionTokens.spring.entrance);
}

/** 对话框面板的进出场 spring（stiffness 150 / damping 25）。 */
export function useDialogTransition() {
  return useTempoTransition(motionTokens.spring.dialog);
}

/** 遮罩淡入的时长曲线（0.4s soft）。 */
export function useOverlayTransition() {
  return useTempoTransition(motionTokens.transition.overlay);
}

/** 系统要求减少动效时返回 true；手写 Motion 用它把 whileHover/whileTap 置空。 */
export { useShouldReduceMotion };
