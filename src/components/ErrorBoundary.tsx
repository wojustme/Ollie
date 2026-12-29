import React from "react";

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  scope?: string;
  resetKey?: string | number | null;
  compact?: boolean;
  allowReload?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

function isZhLocale(): boolean {
  if (typeof document !== "undefined") {
    const lang = document.documentElement.lang;
    if (lang) return lang.toLowerCase().startsWith("zh");
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language.toLowerCase().startsWith("zh");
  }
  return false;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error ?? "Unknown error")),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(
      `[Ollie ErrorBoundary${this.props.scope ? `:${this.props.scope}` : ""}]`,
      error,
      info.componentStack
    );
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const zh = isZhLocale();
    const { compact, allowReload, scope } = this.props;
    const title = compact
      ? zh
        ? "该内容渲染异常"
        : "Failed to render item"
      : zh
        ? "界面发生意外错误"
        : "Something went wrong";
    const subtitle = scope ? `${title} (${scope})` : title;
    const message = error.message || (zh ? "未知渲染错误" : "Unexpected rendering error");

    return (
      <div
        role="alert"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: compact ? 6 : 10,
          padding: compact ? "10px 12px" : "20px 24px",
          margin: compact ? "4px 0" : "16px",
          borderRadius: 10,
          border: "1px solid var(--border-subtle, rgba(128,128,128,0.25))",
          background: "var(--bg-elevated, var(--bg-panel, #1e1e22))",
          color: "var(--ink-primary, inherit)",
          maxWidth: compact ? "100%" : 560,
        }}
      >
        <div style={{ fontWeight: 600, fontSize: compact ? 13 : 15 }}>{subtitle}</div>
        <div
          className="mono"
          style={{
            fontSize: 12,
            color: "var(--ink-muted, #888)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: compact ? 80 : 160,
            overflow: "auto",
          }}
        >
          {message}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm" onClick={this.handleReset}>
            {zh ? "重试渲染" : "Try again"}
          </button>
          {allowReload && (
            <button type="button" className="btn btn-sm" onClick={this.handleReload}>
              {zh ? "重新加载窗口" : "Reload window"}
            </button>
          )}
        </div>
      </div>
    );
  }
}
