import type { ReactNode } from "react";
import { BlockedMark, DoingMark, DoneMark, Flag, TodoMark } from "../Marks.tsx";

/** 凡例（記号だけ） */
export function Legend() {
  const item = (icon: ReactNode, label: string) => (
    <span className="flex items-center gap-1">
      {icon}
      {label}
    </span>
  );
  return (
    <div className="ml-auto flex flex-wrap items-center gap-3 text-base text-fg-4">
      {item(<DoneMark />, "完了")}
      {item(<DoingMark />, "作業中")}
      {item(<BlockedMark />, "停止中")}
      {item(<TodoMark />, "未着手")}
      {item(<span className="text-special">◆</span>, "マイルストーン")}
      {item(<Flag overdue={false} />, "期限")}
      {item(<span className="inline-block h-3.5 w-0.5 bg-accent-solid" />, "今日")}
    </div>
  );
}
