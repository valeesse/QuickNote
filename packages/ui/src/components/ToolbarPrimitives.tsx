import type { ReactNode } from "react";

export function ToolbarDivider() {
  return <div className="mx-1 h-5 w-px bg-gray-200" />;
}

export function ToolbarButton({
  children,
  onClick,
  active,
  title,
}: {
  children: ReactNode;
  onClick: () => void;
  active?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={active ?? undefined}
      className={`flex h-7 w-7 items-center justify-center rounded text-xs font-medium transition-colors ${
        active
          ? "bg-blue-100 text-blue-700"
          : "text-gray-600 hover:bg-gray-100 hover:text-gray-800"
      } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-1`}
    >
      {children}
    </button>
  );
}
