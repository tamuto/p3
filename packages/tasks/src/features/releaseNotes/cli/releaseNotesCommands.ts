import { readFile } from "node:fs/promises";
import { milestoneName, milestoneRecordId } from "../../../core/milestones.ts";
import { resolve as resolvePath } from "node:path";
import type { ReleaseGeneration, ReleaseMaterial, ReleaseSummaryItem, ReleaseWarning, RequestCompletionPlan } from "../../../shared/types.ts";
import { exportReleaseNote, prepareGeneration, releaseNoteDetail, releaseOverview, saveReleaseNote, startGeneration } from "../core/service.ts";
import { completeOrProblems, localMode, printPrepared, type LocalMode } from "../../../cli/localCommands.ts";
import { readBody, type CommandEnv } from "../../../cli/args.ts";
import { table } from "../../../cli/format.ts";
import { UsageError } from "@infodb/p3-shared/node/usage.ts";
import { shellArg } from "../../../cli/output.ts";
import { GenerationRejected } from "../core/generate.ts";
import { completeMilestoneRequests, CompletionRejected } from "../core/completeRequests.ts";

/**
 * p3 release-notes ...   マイルストーンごとのリリースノート（規則と保存は core/releaseNotes）
 *
 *   ls                 マイルストーンごとのノートの有無と要望の数
 *   show <id>          保存したノート（本文・版）と、対象の要望・警告
 *   generate <id>      機能の要約を生成して案を出す（保存しない。進み具合は stderr）。--prepare / --complete / --cancel は手元のエージェント
 *   save <id>          本文を保存する（--body 本文|- か --file。更新は --version 必須）
 *   export <id>        保存した本文だけを stdout に出す
 *   complete-requests <id> --based-on <hash>   対応済の要望を一括で完了済にする（判定と hash は show。頼めない・途中で止まったら非ゼロ）
 */
export async function releaseNotesCommand(env: CommandEnv): Promise<number> {
  const { ctx, out, args, o, actor } = env;
  const [sub = "ls", mid] = args;
  /** 指した版のマイルストーンの ID（人向けの文には指した版 mid を出す） */
  const need = () => {
    if (!mid) throw new UsageError(`p3 release-notes ${sub} <版>`);
    return milestoneRecordId(ctx.ws, mid);
  };
  switch (sub) {
    case "ls":
    case "list": {
      const r = await releaseOverview(ctx);
      return out.result(r, () => {
        const rows = r.milestones.map((m) => [
          m.version,
          m.title,
          `要望 ${m.requests}`,
          m.note.state === "ok" ? `ノートあり（${m.note.updatedAt.slice(0, 10)}）` : m.note.state === "invalid" ? "ノートを読めません" : "ノートなし",
          m.known ? "" : "マイルストーンが project.yaml にありません",
        ]);
        return [table(rows) || "マイルストーンはありません（p3 milestone add 0.1.0 --title 最初のリリース）", ...warnLines(r.warnings)].join("\n");
      });
    }

    case "show": {
      const id = need();
      const d = await releaseNoteDetail(ctx, id);
      return out.result(d, () => {
        const lines = [`${mid}  ${d.material.milestone.title}${d.material.milestone.done ? "（リリース済み）" : ""}`, ""];
        lines.push(...materialLines(d.material), "", ...completionLines(d.completion, milestoneName(ctx.ws, id)), "");
        if (d.noteError) lines.push(`ノート: 読めません（${d.noteError}）`, "  直すまで新しく保存できません。frontmatter を直すか、本文を退避してファイルを消してください");
        else if (!d.note) lines.push("ノート: まだありません（p3 release-notes generate → save）");
        else {
          lines.push(`ノート: 更新 ${d.note.updatedAt}${d.note.updatedBy ? `（${d.note.updatedBy}）` : ""}`, `  照合の値 ${d.note.version}（更新は --version にこの値）`);
          if (d.materialChanged) lines.push("  ※ 保存のあとで要望・タスクが変わっています（本文は変えていません。必要なら生成し直して保存してください）");
          lines.push("", d.note.body || "（本文なし）");
        }
        return lines.join("\n");
      });
    }

    case "generate": {
      const id = need();
      const local = localMode(o, `p3 release-notes generate ${shellArg(mid)}`, "RG-...");
      if (local) return localGenerate(env, id, mid, local);
      if (o.engine !== undefined && o.engine !== "codex" && o.engine !== "mock") throw new UsageError("--engine は codex か mock");
      const g = await startGeneration(ctx, id, actor, o.engine).catch((e: Error) => {
        // 始められなければ手で書く道を添える（実行中は別の理由なので添えない。終了コードは変えない）
        if (e instanceof GenerationRejected && e.code !== "running") e.message += `\n${manualSaveHint(mid)}`;
        throw e;
      });
      const gen = ctx.releaseGenerator;
      // 進み具合は stderr（stdout は本文の案か JSON だけにする）
      let shown = 0;
      const tick = setInterval(() => (shown = flushLog(gen.get(g.id)!, shown)), 300);
      // Ctrl-C で取り消す（保存したノートは変えない）。終わるまでは何度押しても取り消すだけ
      const onInt = () => gen.cancel(g.id);
      process.on("SIGINT", onInt);
      const done = (await gen.wait(g.id))!;
      clearInterval(tick);
      process.removeListener("SIGINT", onInt);
      flushLog(done, shown);
      if (done.status !== "completed") {
        if (out.json) out.result(done, () => "");
        else process.stderr.write(`${failureLine(done)}\n`);
        // 失敗したら手で書く道を stderr に出す（--json の stdout は変えない。取消は失敗と扱わない）
        if (done.status === "failed") process.stderr.write(`${manualSaveHint(mid)}\n`);
        return 1;
      }
      if (!out.json) {
        process.stderr.write(`${summaryLines(done, mid).join("\n")}\n`);
      }
      return out.result(done, () => done.markdown!);
    }

    case "save": {
      const body = o.file !== undefined ? await readFile(resolvePath(process.cwd(), o.file), "utf8") : o.body !== undefined ? readBody(o.body) : undefined;
      if (body === undefined) throw new UsageError("本文を --body 本文|- か --file ファイルで指定してください");
      const r = await saveReleaseNote(ctx, need(), { body, title: o.title, basedOn: o["based-on"], version: o.version }, actor);
      return out.result(r, () =>
        [`保存しました: ${mid}  照合の値 ${r.note.version}`, `  ${ctx.ws.releaseNotes.path(r.note.milestone)}`, ...warnLines(r.warnings)].join("\n"),
      );
    }

    case "export": {
      const body = await exportReleaseNote(ctx, need());
      if (out.json) return out.result({ milestone: mid, body }, () => "");
      process.stdout.write(body);
      return 0;
    }

    case "complete-requests": {
      const id = need();
      const basedOn = o["based-on"];
      if (!basedOn) throw new UsageError(`判定を確かめた材料の hash を --based-on で指定してください（p3 release-notes show ${shellArg(mid)} --json の completion.basedOn）`);
      try {
        const r = await completeMilestoneRequests(ctx, id, basedOn, actor);
        for (const m of r.observationSkipped ?? []) process.stderr.write(`${m}\n`);
        out.result(r, () =>
          [
            r.completed.length ? `完了済にしました（${r.completed.length} 件）:` : r.failed ? "完了済にした要望はありません" : "完了済にする要望はありません（変えていません）",
            ...r.completed.map((t) => `  ${t.id}  ${t.title}`),
            ...(r.failed ? [`止まりました: ${r.failed.id}（${r.failed.reason}）`, ...(r.notRun.length ? [`まだ変えていません: ${r.notRun.join(", ")}`] : []), `やり直すには show で読み直してから、表示された --based-on で実行してください`] : []),
          ].join("\n"),
        );
        return r.failed ? (r.failed.code === "error" ? 1 : 3) : 0;
      } catch (e) {
        if (!(e instanceof CompletionRejected)) throw e;
        if (out.json) out.result({ error: e.message, code: e.code, plan: e.plan }, () => "");
        else process.stderr.write(`${[e.message, ...completionLines(e.plan, milestoneName(ctx.ws, id))].join("\n")}\n`);
        return e.code === "material_changed" ? 3 : 1;
      }
    }

    default:
      throw new UsageError("p3 release-notes [ls | show <id> | generate <id> | save <id> | export <id> | complete-requests <id> --based-on <hash>]");
  }
}

const warnLines = (ws: ReleaseWarning[]) => ws.map((w) => `  ⚠ ${w.code}: ${w.message}`);

function materialLines(m: ReleaseMaterial): string[] {
  const rows = m.requests.map((r) => [
    `  ${r.included ? "収録" : "対象外"}`,
    r.id,
    r.status,
    `${r.tasks.filter((t) => t.hasRecord).length}/${r.tasks.length} 記録`,
    r.title,
    r.reason ? `（${r.reason}）` : "",
  ]);
  return [
    `対象の要望 ${m.requests.length} 件（収録 ${m.requests.filter((r) => r.included).length}）  材料 ${m.hash.slice(0, 12)}`,
    ...(rows.length ? [table(rows)] : ["  （このマイルストーンの要望はありません）"]),
    ...warnLines([...m.warnings, ...m.requests.flatMap((r) => r.warnings)]),
  ];
}

/** 要望を一括で完了済にできるか（show と、頼めなかったとき） */
/** version: 案内のコマンドに出す版（計画の milestone は内部の ID で、コマンドは受け付けない） */
function completionLines(p: RequestCompletionPlan, version: string): string[] {
  const head = !p.ready
    ? "要望の一括完了: できません（見送り以外の全要望が、全タスク完了の対応済か完了済になってから）"
    : p.targets.length
      ? `要望の一括完了: 対応済 ${p.targets.length} 件を完了済にできます（タスクは変えません）`
      : "要望の一括完了: 完了済にする要望はありません";
  return [
    head,
    ...p.blockers.map((b) => `  ✕ ${b.target}: ${b.reason}`),
    ...p.targets.map((t) => `  → ${t.id}  ${t.title}`),
    ...(p.ready && p.targets.length ? [`  実行: p3 release-notes complete-requests ${shellArg(version)} --based-on ${p.basedOn}`] : []),
  ];
}

function flushLog(g: ReleaseGeneration, from: number): number {
  for (const e of g.log.slice(from)) process.stderr.write(`[${e.kind}] ${e.text}\n`);
  return g.log.length;
}

/** 要約を生成できないときの、本文を手で書いて保存する道（Codex・Docker・ChatGPT は要らない） */
function manualSaveHint(mid: string): string {
  const m = shellArg(mid);
  return [
    "生成せずに、本文を手で書いて保存できます（Docker や ChatGPT の接続は要りません）:",
    `  p3 release-notes show ${m}                       # 材料（収録する要望と変更の記録）を確かめる`,
    `  p3 release-notes save ${m} --file <本文.md>       # 新しく保存する`,
    `  既にノートがあるときは、show で読んだ版を付けて更新します: p3 release-notes save ${m} --file <本文.md> --version <版>`,
  ].join("\n");
}

function failureLine(g: ReleaseGeneration): string {
  if (g.status === "cancelled") return "取り消しました（保存したノートは変えていません）";
  return `生成できませんでした（${g.failure}）: ${g.error}（保存したノートは変えていません）`;
}

function summaryLines(g: Pick<ReleaseGeneration, "id" | "materialHash" | "warnings"> & { items?: ReleaseSummaryItem[] }, version: string): string[] {
  return [
    `生成しました: ${g.id}（保存はしていません）  材料 ${g.materialHash.slice(0, 12)}`,
    "出典:",
    ...g.items!.map((x, i) => `  ${i + 1}. ${x.sources.join(", ")}`),
    ...warnLines(g.warnings),
    `保存するときは本文を確かめてから: ${saveCommand(version, g.materialHash)}`,
  ];
}

const saveCommand = (mid: string, hash: string) => `p3 release-notes save ${shellArg(mid)} --file <本文.md> --based-on ${hash}`;

/**
 * 手元のエージェントの要約（core/localRun.ts の契約。保存はしない）。--complete は通常の生成と同じく、本文の案を stdout に、出典・警告・
 * 保存のコマンドを stderr に出す。--json は run・本文・項目・警告・準備したときの材料の hash（--based-on に使う）
 */
async function localGenerate(env: CommandEnv, mid: string, version: string, mode: LocalMode): Promise<number> {
  const { ctx, out, o, actor } = env;
  if (mode === "prepare") return printPrepared(out, "要約", await prepareGeneration(ctx, mid, actor), { milestone: mid, version });
  if (mode === "cancel") {
    const r = await ctx.releaseGenerator.cancelLocal(mid, o.run!, actor);
    return out.result(r, () => `${o.run} を取り消しました（成果物のファイルは残します。保存したノートは変えていません）`);
  }
  return completeOrProblems(out, o.json, { milestone: mid, version, run: o.run! }, async () => {
    const { run, result, already } = await ctx.releaseGenerator.complete(mid, o.run!);
    if (!out.json) process.stderr.write(`${summaryLines({ ...run, ...result }, version).join("\n")}\n`);
    return out.result({ run, ...result, materialHash: run.materialHash, already, save: saveCommand(version, run.materialHash) }, () => result.markdown);
  });
}
