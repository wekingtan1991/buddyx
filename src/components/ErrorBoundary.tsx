import React from "react";
import { withTranslation, type WithTranslation } from "react-i18next";

import { Button } from "./primitives";

interface ErrorBoundaryOwnProps {
  children: React.ReactNode;
  /** 测试注入的重载回调；生产默认刷新页面。 */
  onReload?: () => void;
}

type ErrorBoundaryProps = ErrorBoundaryOwnProps & WithTranslation;

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * 根级错误边界：渲染期异常时显示 i18n 兜底页，避免整窗白屏（§4.3）。
 * 错误对象只取构造器名用于本地诊断，消息与堆栈可能含路径，不进 DOM / 日志 / 遥测（§6）。
 */
class ErrorBoundaryView extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    // 只记录不敏感的类型标识；error.message / error.stack 可能泄露路径（§6）。
    const errorType = error instanceof Error ? error.constructor.name : "UnknownError";
    console.error(`[ErrorBoundary] ${errorType}`);
  }

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload();
      return;
    }
    window.location.reload();
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      const { t } = this.props;
      return (
        <div
          role="alert"
          className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center"
        >
          <h1 className="text-lg font-semibold text-text">{t("errorBoundary.title")}</h1>
          <p className="max-w-md text-meta text-text-muted">{t("errorBoundary.description")}</p>
          <Button variant="primary" onClick={this.handleReload}>
            {t("errorBoundary.reload")}
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

export const ErrorBoundary = withTranslation()(ErrorBoundaryView);
