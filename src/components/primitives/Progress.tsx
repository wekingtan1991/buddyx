export interface ProgressProps {
  value: number;
  label: string;
  tone?: "accent" | "success" | "danger";
}

const BAR_CLASSES = {
  accent: "bg-accent",
  success: "bg-success",
  danger: "bg-danger",
};

/** 进度条：前景色走状态令牌，轨道为 surface-3。 */
export function Progress({ value, label, tone = "accent" }: ProgressProps) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={100}
      className="h-1.5 w-full overflow-hidden rounded border border-border bg-surface-3"
    >
      <div className={`h-full ${BAR_CLASSES[tone]}`} style={{ width: `${clamped}%` }} />
    </div>
  );
}
