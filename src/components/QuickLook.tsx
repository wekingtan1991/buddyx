import { AnimatePresence, motion } from "motion/react";
import ReactMarkdown from "react-markdown";
import { useTranslation } from "react-i18next";

import type { EntryPreview } from "../ipc/contract";
import { useDialogTransition, useOverlayTransition, useShouldReduceMotion } from "./ui/motion";

export interface QuickLookProps {
  open: boolean;
  name: string;
  position: number;
  total: number;
  preview: EntryPreview | null;
  loading: boolean;
  errorKey: string | null;
  onClose: () => void;
  onStep: (delta: number) => void;
}

/** 把 base64 载荷解成文本（Markdown 走这里）；无效字节用替换字符兜底。 */
function decodeText(payloadBase64: string): string {
  try {
    const binary = atob(payloadBase64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

function dataUrl(preview: EntryPreview): string {
  return `data:${preview.mime};base64,${preview.payloadBase64}`;
}

/**
 * Space 预览浮层（票 #338）。
 *
 * 纯展示层：选区序列与载荷由 `useQuickLook` 提供，本组件只按 `kind` 选渲染
 * 分支。图片 / 音视频走浏览器原生的 `<img>/<video>/<audio>`（CSP 已放行
 * `data:`），文本走 `react-markdown`——它默认不渲染原始 HTML（不挂
 * rehype-raw），XSS 缺省满足。`tooLarge` / `unsupported` 是结构化状态，只
 * 显示文案，不当错误弹 toast。
 *
 * 进出动效走 motion（缩放 + 淡入淡出），减少动效偏好下关闭动画。焦点与
 * Esc/←→ 的键盘处理在 App 的窗口级 handler，不在这里重复挂监听。
 */
export function QuickLook({
  open,
  name,
  position,
  total,
  preview,
  loading,
  errorKey,
  onClose,
  onStep,
}: QuickLookProps) {
  const { t } = useTranslation();
  const reduce = useShouldReduceMotion();
  const panelSpring = useDialogTransition();
  const overlayFade = useOverlayTransition();

  const counter = total > 0 ? `${position + 1} / ${total}` : "";
  const title = `${t("quickLook.title")} · ${name}`;

  let body: React.ReactNode;
  if (loading) {
    body = <p className="text-meta text-text-muted">{t("quickLook.loading")}</p>;
  } else if (errorKey !== null) {
    body = (
      <p className="text-body text-danger" role="status">
        {t(errorKey, { defaultValue: t("quickLook.unavailable") })}
      </p>
    );
  } else if (preview === null) {
    body = null;
  } else {
    switch (preview.kind) {
      case "image":
        body = (
          <img
            src={dataUrl(preview)}
            alt={name}
            className="max-h-[60vh] max-w-full object-contain"
          />
        );
        break;
      case "video":
        body = <video src={dataUrl(preview)} controls className="max-h-[60vh] max-w-full" />;
        break;
      case "audio":
        body = <audio src={dataUrl(preview)} controls className="w-full" />;
        break;
      case "text":
        body = (
          <div className="prose max-h-[60vh] max-w-full overflow-auto text-body">
            <ReactMarkdown>{decodeText(preview.payloadBase64)}</ReactMarkdown>
            {preview.truncated ? (
              <p className="mt-2 text-meta text-text-muted">{t("quickLook.truncated")}</p>
            ) : null}
          </div>
        );
        break;
      case "tooLarge":
        body = (
          <p className="text-body text-text-muted" role="status">
            {t("quickLook.tooLarge")}
          </p>
        );
        break;
      case "unsupported":
      default:
        body = (
          <p className="text-body text-text-muted" role="status">
            {t("quickLook.unsupported")}
          </p>
        );
        break;
    }
  }

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="quick-look"
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 p-6"
          role="dialog"
          aria-modal="true"
          aria-label={title}
          data-testid="quick-look"
          initial={reduce ? false : { opacity: 0 }}
          animate={reduce ? undefined : { opacity: 1 }}
          exit={reduce ? undefined : { opacity: 0 }}
          transition={overlayFade}
        >
          <motion.div
            className="pointer-events-auto flex max-h-[85vh] w-[min(56rem,100%)] flex-col overflow-hidden rounded-lg border border-border bg-surface-2 text-text shadow-xl"
            initial={reduce ? false : { opacity: 0, scale: 0.98 }}
            animate={reduce ? undefined : { opacity: 1, scale: 1 }}
            exit={reduce ? undefined : { opacity: 0, scale: 0.98 }}
            transition={panelSpring}
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
              <span className="truncate text-body font-semibold" title={name}>
                {name}
              </span>
              <span className="shrink-0 text-meta text-text-muted">{counter}</span>
            </div>
            <div className="flex min-h-24 flex-1 items-center justify-center overflow-auto p-4">
              {body}
            </div>
            <div className="flex items-center justify-between border-t border-border px-4 py-2 text-meta text-text-muted">
              <span>{t("quickLook.hint")}</span>
              <span className="flex gap-2">
                <button type="button" onClick={() => onStep(-1)} aria-label={t("quickLook.prev")}>
                  ‹
                </button>
                <button type="button" onClick={() => onStep(1)} aria-label={t("quickLook.next")}>
                  ›
                </button>
                <button type="button" onClick={onClose} aria-label={t("quickLook.close")}>
                  ✕
                </button>
              </span>
            </div>
          </motion.div>
          <div
            className="absolute inset-0 -z-10 bg-overlay/70"
            onClick={onClose}
            aria-hidden="true"
          />
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
