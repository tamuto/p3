import { useState } from "react";
import { Field, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import type { Task } from "../../../shared/types.ts";
import { NO_REPO, repoChoices, requestWorkstreams } from "../../../shared/workTarget.ts";
import { api } from "../../lib/api.ts";
import type { AppCtx } from "../../lib/appCtx.ts";
import type { RequestData } from "../../lib/requestData.tsx";

/** 作業先（選ぶとすぐ保存。足りないブランチはサーバが割り当てる）とそのブランチ */
export function WorkTarget({
  ctx,
  data,
  task,
  disabled,
  onSaved,
  onError,
}: {
  ctx: AppCtx;
  data: RequestData;
  task: Task;
  disabled: boolean;
  onSaved: () => Promise<void>;
  onError: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const current = task.repo;
  const branch = current ? requestWorkstreams(data.request)[current] : undefined;
  const change = async (value: string) => {
    setBusy(true);
    try {
      await api.patchTask(`${task.request}/${task.id}`, { repo: value === NO_REPO ? null : value, rev: task.rev });
      await onSaved();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label="作業先（すぐ保存）">
        <select className={`${inputCls} !w-56`} value={current ?? NO_REPO} disabled={disabled || busy} onChange={(e) => void change(e.target.value)}>
          {repoChoices(ctx.info.project, current).map((c) => (
            <option key={c.value} value={c.value} disabled={c.invalid}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      <p className="pb-2 text-base text-fg-4">
        {current ? (branch ? <>ブランチ <code className="font-mono break-all">{branch.branch}</code></> : "ブランチなし（git でないフォルダ・まだ割り当てていない）") : "作業先なし（調査・人の判断など）"}
      </p>
    </div>
  );
}
