import { useState } from "react";
import { Button, IconButton, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import type { RepoOutput, Task } from "../../../shared/types.ts";
import { NO_REPO, repoChoices } from "../../../shared/workTarget.ts";
import { api } from "../../lib/api.ts";
import type { AppCtx } from "../../lib/appCtx.ts";

/** リポジトリごとの成果物を足す・外す（すぐ保存） */
export function RepoOutputsEditor({ ctx, task, disabled: off, onSaved, onError }: { ctx: AppCtx; task: Task; disabled: boolean; onSaved: () => Promise<void>; onError: (m: string) => void }) {
  const choices = repoChoices(ctx.info.project, null).filter((c) => c.value !== NO_REPO);
  const [repo, setRepo] = useState(task.repo ?? choices[0]?.value ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const disabled = off || busy;
  /** added: 足したときの入力（外したときは、書きかけの入力を消さない） */
  const save = async (next: RepoOutput[], added = false) => {
    setBusy(true);
    try {
      await api.patchTask(`${task.request}/${task.id}`, { repoOutputs: next, rev: task.rev });
      if (added) setValue("");
      await onSaved();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const list = task.repoOutputs ?? [];
  return (
    <div className="mt-2 space-y-2">
      {list.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="リポジトリごとの成果物">
          {list.map((o, i) => (
            <li key={`${i}:${o.repo}:${o.output}`} className="inline-flex max-w-full items-center gap-1 rounded bg-surface-2 py-0.5 pr-0.5 pl-2 text-base">
              <span className="min-w-0 break-all">
                {o.repo}: {o.output}
              </span>
              <IconButton disabled={disabled} aria-label={`${o.repo} の成果物「${o.output}」を外す`} onClick={() => void save(list.filter((_, j) => j !== i))}>
                ×
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <select className={`${inputCls} !w-40`} value={repo} disabled={disabled} aria-label="成果物のリポジトリ" onChange={(e) => setRepo(e.target.value)}>
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        <input
          className={`${inputCls} min-w-0 flex-1`}
          value={value}
          disabled={disabled}
          placeholder="リポジトリごとの成果物（PR の URL など）"
          aria-label="リポジトリごとの成果物"
          onChange={(e) => setValue(e.target.value)}
        />
        <Button disabled={disabled || !repo || !value.trim()} onClick={() => void save([...list, { repo, output: value.trim() }], true)}>
          足す
        </Button>
      </div>
    </div>
  );
}
