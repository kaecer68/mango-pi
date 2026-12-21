import {
  useEffect,
  useMemo,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type HTMLAttributes,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import type { StageStatus } from "../../../shared/types";
import { IconAlert, IconCheck, IconLock, IconRefresh, IconX } from "./icons";

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "warn" | "outline";
type ButtonSize = "xs" | "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    "bg-[#45e6b4] text-[#04241b] border-[#45e6b4] hover:bg-[#76f2cd] shadow-[0_8px_24px_rgba(69,230,180,0.16)]",
  secondary:
    "bg-[#151e2a] text-slate-100 border-[#2b394b] hover:bg-[#1c2837] hover:border-[#3b4d63]",
  ghost: "bg-transparent text-slate-300 border-transparent hover:bg-[#151e2a] hover:text-white",
  danger: "bg-[#ff7b72] text-[#2c0806] border-[#ff7b72] hover:bg-[#ff9a93]",
  warn: "bg-[#f5c45e] text-[#2b1d00] border-[#f5c45e] hover:bg-[#ffd77c]",
  outline:
    "bg-transparent text-[#9fe9d8] border-[#2f6d63] hover:bg-[#0f2a27] hover:border-[#45e6b4]",
};

const buttonSizes: Record<ButtonSize, string> = {
  xs: "h-7 px-2.5 text-[11px] gap-1.5 rounded-lg",
  sm: "h-8 px-3 text-xs gap-1.5 rounded-lg",
  md: "h-10 px-4 text-sm gap-2 rounded-xl",
};

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  disabled,
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cn(
        "inline-flex items-center justify-center border font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#45e6b4] disabled:cursor-not-allowed disabled:opacity-45",
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  );
}

export function Card({
  className,
  children,
  ...rest
}: { className?: string; children?: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...rest}
      className={cn(
        "rounded-2xl border border-[#222c3a] bg-[#0d121a]/92 shadow-[0_16px_44px_rgba(0,0,0,0.22)] backdrop-blur-sm",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function CardHeader({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={cn("px-5 pt-5 pb-3", className)}>{children}</div>;
}

export function CardTitle({ className, children }: { className?: string; children?: ReactNode }) {
  return <h3 className={cn("text-[15px] font-bold tracking-tight text-slate-50", className)}>{children}</h3>;
}

export function CardDescription({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  return <p className={cn("mt-1 text-xs leading-relaxed text-[#8d9aad]", className)}>{children}</p>;
}

export function CardContent({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={cn("px-5 pb-5", className)}>{children}</div>;
}

type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "info" | "violet" | "outline";

const badgeTones: Record<BadgeTone, string> = {
  neutral: "border-[#2b394b] bg-[#151e2a] text-slate-300",
  ok: "border-[#1f6f5b] bg-[#0d2c24] text-[#7df0cd]",
  warn: "border-[#71551e] bg-[#2b210d] text-[#f5c45e]",
  danger: "border-[#7c3330] bg-[#321615] text-[#ff9a93]",
  info: "border-[#2a5575] bg-[#102536] text-[#8bc9ff]",
  violet: "border-[#5b478b] bg-[#1e1634] text-[#cbb5ff]",
  outline: "border-[#35465b] bg-transparent text-slate-300",
};

export function Badge({
  tone = "neutral",
  className,
  children,
}: {
  tone?: BadgeTone;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-5 whitespace-nowrap",
        badgeTones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export const stageStatusMeta: Record<
  StageStatus,
  { label: string; tone: BadgeTone; dot: string; text: string; border: string }
> = {
  approved: {
    label: "已核准",
    tone: "ok",
    dot: "bg-[#45e6b4]",
    text: "text-[#7df0cd]",
    border: "border-[#1f6f5b]",
  },
  waiting_gate: {
    label: "待審核",
    tone: "warn",
    dot: "bg-[#f5c45e]",
    text: "text-[#f5c45e]",
    border: "border-[#71551e]",
  },
  running: {
    label: "執行中",
    tone: "info",
    dot: "bg-[#62b6ff] pulse-dot",
    text: "text-[#8bc9ff]",
    border: "border-[#2a5575]",
  },
  stale: {
    label: "Stale",
    tone: "danger",
    dot: "bg-[#ff7b72]",
    text: "text-[#ff9a93]",
    border: "border-[#7c3330]",
  },
  interrupted: {
    label: "已中斷",
    tone: "violet",
    dot: "bg-[#b795ff]",
    text: "text-[#cbb5ff]",
    border: "border-[#5b478b]",
  },
  halted: {
    label: "已停止",
    tone: "danger",
    dot: "bg-[#ff7b72]",
    text: "text-[#ff9a93]",
    border: "border-[#7c3330]",
  },
  revised: {
    label: "待修訂",
    tone: "warn",
    dot: "bg-[#f5c45e]",
    text: "text-[#f5c45e]",
    border: "border-[#71551e]",
  },
  skipped: {
    label: "略過",
    tone: "outline",
    dot: "bg-slate-600",
    text: "text-slate-500",
    border: "border-[#35465b]",
  },
  pending: {
    label: "待執行",
    tone: "neutral",
    dot: "bg-slate-600",
    text: "text-slate-400",
    border: "border-[#2b394b]",
  },
};

export function StatusBadge({
  status,
  className,
  showDot = true,
}: {
  status: StageStatus | string;
  className?: string;
  showDot?: boolean;
}) {
  const meta = stageStatusMeta[status as StageStatus] ?? stageStatusMeta.pending;
  return (
    <Badge tone={meta.tone} className={className}>
      {showDot && <span className={cn("inline-block h-1.5 w-1.5 rounded-full", meta.dot)} />}
      {meta.label}
    </Badge>
  );
}

export function VerdictBadge({ verdict }: { verdict?: string | null }) {
  if (!verdict) return <Badge>尚無裁決</Badge>;
  if (verdict === "PASS" || verdict === "approved") return <Badge tone="ok">PASS</Badge>;
  if (verdict === "WARN") return <Badge tone="warn">WARN</Badge>;
  if (verdict === "BLOCK" || verdict === "FAIL") return <Badge tone="danger">{verdict}</Badge>;
  if (verdict === "REVISE") return <Badge tone="warn">REVISE</Badge>;
  return <Badge>{verdict}</Badge>;
}

const fieldBase =
  "w-full rounded-xl border border-[#2a3647] bg-[#0a0f16] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 transition-colors focus:border-[#45e6b4] focus:outline-none focus:ring-2 focus:ring-[#45e6b4]/20 disabled:cursor-not-allowed disabled:opacity-50";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={cn(fieldBase, "h-10", className)} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...rest} className={cn(fieldBase, "h-10 appearance-none pr-8", className)}>
      {children}
    </select>
  );
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={cn(fieldBase, "min-h-28 leading-relaxed", className)} />;
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("block", className)}>
      <span className="mb-1.5 block text-xs font-semibold text-[#9eacbd]">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] leading-relaxed text-[#718096]">{hint}</span>}
    </label>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-block animate-spin rounded-full border-2 border-current border-t-transparent",
        className ?? "h-4 w-4",
      )}
      aria-hidden="true"
    />
  );
}

export function LoadingState({ label = "載入中…", className }: { label?: string; className?: string }) {
  return (
    <div className={cn("flex items-center justify-center gap-3 rounded-2xl border border-[#222c3a] bg-[#0d121a] px-6 py-12 text-sm text-[#8d9aad]", className)}>
      <Spinner className="h-4 w-4 text-[#45e6b4]" />
      {label}
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div className={cn("rounded-2xl border border-[#7c3330] bg-[#2a1212] px-5 py-4 text-sm text-[#ffb0aa]", className)}>
      <div className="flex items-start gap-3">
        <IconAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold">操作失敗</div>
          <div className="mt-1 break-words leading-relaxed text-[#ffd0cc]">{message}</div>
        </div>
        {onRetry && (
          <Button size="xs" variant="secondary" onClick={onRetry}>
            <IconRefresh className="h-3 w-3" /> 重試
          </Button>
        )}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
  className,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center rounded-2xl border border-dashed border-[#2a3647] bg-[#0b1017] px-6 py-10 text-center", className)}>
      <div className="text-sm font-semibold text-slate-300">{title}</div>
      {description && <div className="mt-1 max-w-md text-xs leading-relaxed text-[#7c8a9c]">{description}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function InfoBanner({
  tone = "info",
  title,
  children,
  icon,
  action,
  className,
}: {
  tone?: "info" | "warn" | "danger" | "ok" | "violet";
  title?: string;
  children?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const tones = {
    info: "border-[#2a5575] bg-[#0d2131] text-[#b7ddff]",
    warn: "border-[#71551e] bg-[#261d0b] text-[#f7d48a]",
    danger: "border-[#7c3330] bg-[#2b1211] text-[#ffc0bb]",
    ok: "border-[#1f6f5b] bg-[#0b261f] text-[#a5f3dd]",
    violet: "border-[#5b478b] bg-[#1a1430] text-[#d7c6ff]",
  } as const;
  return (
    <div className={cn("rounded-xl border px-4 py-3 text-xs leading-relaxed", tones[tone], className)}>
      <div className="flex items-start gap-2.5">
        {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
        <div className="min-w-0 flex-1">
          {title && <div className="font-bold">{title}</div>}
          {children && <div className={title ? "mt-1" : ""}>{children}</div>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    </div>
  );
}

export function Modal({
  open,
  title,
  description,
  children,
  footer,
  onClose,
  size = "md",
}: {
  open: boolean;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  size?: "sm" | "md" | "lg";
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;
  const widths = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-3xl" };
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className={cn(
          "slide-up max-h-[90vh] w-full overflow-hidden rounded-2xl border border-[#2d3b4d] bg-[#0d131c] shadow-[0_28px_90px_rgba(0,0,0,0.6)]",
          widths[size],
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#222c3a] px-5 py-4">
          <div>
            <h2 className="text-base font-bold text-slate-50">{title}</h2>
            {description && <p className="mt-1 text-xs text-[#8d9aad]">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-[#1a2432] hover:text-slate-200"
            aria-label="關閉"
          >
            <IconX className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[64vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#222c3a] bg-[#0a0f16] px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export interface TabItem {
  id: string;
  label: ReactNode;
  count?: number;
}

export function TabsBar({
  items,
  active,
  onChange,
  className,
}: {
  items: TabItem[];
  active: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap gap-1 rounded-xl border border-[#222c3a] bg-[#0a0f16] p-1", className)}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => onChange(item.id)}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
            active === item.id
              ? "bg-[#182433] text-[#8ef0d4] shadow-sm"
              : "text-[#8d9aad] hover:bg-[#121a25] hover:text-slate-200",
          )}
        >
          {item.label}
          {item.count !== undefined && (
            <span className="rounded-full bg-[#0d121a] px-1.5 py-0.5 text-[10px] text-[#9eacbd]">
              {item.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function Tabs({
  tabs,
  initial,
  className,
}: {
  tabs: Array<{ id: string; label: ReactNode; content: ReactNode; count?: number }>;
  initial?: string;
  className?: string;
}) {
  const [active, setActive] = useState(initial ?? tabs[0]?.id ?? "");
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];
  return (
    <div className={className}>
      <TabsBar
        items={tabs.map(({ id, label, count }) => ({ id, label, count }))}
        active={current?.id ?? ""}
        onChange={setActive}
      />
      <div className="mt-4">{current?.content}</div>
    </div>
  );
}

function inlineNodes(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index++}`;
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-slate-100">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (link) {
        nodes.push(
          <a key={key} href={link[2]} target="_blank" rel="noreferrer">
            {link[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export function MarkdownPreview({ content, className }: { content: string; className?: string }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const out: ReactNode[] = [];
    let paragraph: string[] = [];
    let listItems: string[] = [];
    let listType: "ul" | "ol" | null = null;
    let codeLines: string[] = [];
    let inCode = false;
    let blockIndex = 0;

    const flushParagraph = () => {
      if (paragraph.length === 0) return;
      const text = paragraph.join(" ");
      out.push(<p key={`p-${blockIndex++}`}>{inlineNodes(text, `ip-${blockIndex}`)}</p>);
      paragraph = [];
    };
    const flushList = () => {
      if (!listType || listItems.length === 0) return;
      const ListTag = listType;
      out.push(
        <ListTag key={`list-${blockIndex++}`}>
          {listItems.map((item, i) => (
            <li key={i}>{inlineNodes(item, `il-${blockIndex}-${i}`)}</li>
          ))}
        </ListTag>,
      );
      listItems = [];
      listType = null;
    };
    const flushCode = () => {
      if (!inCode && codeLines.length === 0) return;
      out.push(
        <pre key={`code-${blockIndex++}`}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      codeLines = [];
      inCode = false;
    };

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (line.trim().startsWith("```")) {
        flushParagraph();
        flushList();
        if (inCode) flushCode();
        else inCode = true;
        continue;
      }
      if (inCode) {
        codeLines.push(rawLine);
        continue;
      }
      if (!line.trim()) {
        flushParagraph();
        flushList();
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.+)$/);
      if (heading) {
        flushParagraph();
        flushList();
        const level = Math.min(heading[1]!.length, 3);
        const Tag = (`h${level}` as "h1" | "h2" | "h3");
        out.push(<Tag key={`h-${blockIndex++}`}>{inlineNodes(heading[2]!, `ih-${blockIndex}`)}</Tag>);
        continue;
      }
      if (line.startsWith("> ")) {
        flushParagraph();
        flushList();
        out.push(
          <blockquote key={`q-${blockIndex++}`}>
            {inlineNodes(line.slice(2), `iq-${blockIndex}`)}
          </blockquote>,
        );
        continue;
      }
      const ul = line.match(/^\s*[-*]\s+(.+)$/);
      if (ul) {
        flushParagraph();
        if (listType && listType !== "ul") flushList();
        listType = "ul";
        listItems.push(ul[1]!);
        continue;
      }
      const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
      if (ol) {
        flushParagraph();
        if (listType && listType !== "ol") flushList();
        listType = "ol";
        listItems.push(ol[1]!);
        continue;
      }
      flushList();
      paragraph.push(line.trim());
    }
    flushParagraph();
    flushList();
    flushCode();
    return out;
  }, [content]);

  return (
    <div className={cn("markdown-preview text-sm", className)}>
      {content.trim() ? blocks : <p className="text-xs text-[#718096]">（尚無內容）</p>}
    </div>
  );
}

export function LockedRule({ tools, className }: { tools: string[]; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-[#7c3330] bg-[#2a1212] px-4 py-3", className)}>
      <div className="flex items-center gap-2 text-xs font-bold text-[#ff9a93]">
        <IconLock className="h-4 w-4" />
        不可覆寫的 forbidden_tools 紅線
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {tools.length === 0 ? (
          <span className="text-xs text-[#ffc0bb]">（無）</span>
        ) : (
          tools.map((tool) => (
            <code
              key={tool}
              className="rounded-md border border-[#7c3330] bg-[#351513] px-2 py-0.5 text-[11px] text-[#ffd0cc]"
            >
              {tool}
            </code>
          ))
        )}
      </div>
    </div>
  );
}

export function PassIcon() {
  return (
    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#0d2c24] text-[#7df0cd]">
      <IconCheck className="h-3 w-3" />
    </span>
  );
}
