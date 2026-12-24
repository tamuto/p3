import { useEffect, type ReactNode } from "react";
import { Button } from "@infodb/p3-shared/web/ui.tsx";

/**
 * タスク詳細の枠（要望の画面・進捗に重ねる引き出し）。中身を読み込んでいる間も、読めなかったときも同じ枠を出し、
 * 外側・✕・Escape のどれでも閉じられるようにする
 */
export function DrawerFrame({ title, actions, onClose, children }: { title: ReactNode; actions?: ReactNode; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-inverse/20" onClick={onClose}>
      <aside
        onClick={(e) => e.stopPropagation()}
        aria-labelledby="task-drawer-title"
        className="flex h-full w-full max-w-2xl flex-col bg-surface shadow-xl"
      >
        <div className="flex items-center gap-3 border-b border-line px-5 py-3">
          {title}
          <div className="ml-auto flex gap-2">
            {actions}
            <Button variant="cancel" onClick={onClose}>
              ✕
            </Button>
          </div>
        </div>
        {children}
      </aside>
    </div>
  );
}
