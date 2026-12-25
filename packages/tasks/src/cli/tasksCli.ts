import { daysUntil, localToday } from "../shared/dates.ts";
import { openProject, type P3Context } from "../core/context.ts";
import type { EngineStatus } from "../core/preflight/engine.ts";
import { progress, resolveRef, resolveRequestId, titleOf } from "../core/ops.ts";
import { requirementCommand } from "../features/requirements/cli/requirementCommands.ts";
import { qualityCommand } from "../features/quality/cli/qualityCommands.ts";
import { NotFoundError } from "../core/store/collection.ts";
import { VIA_LABEL } from "../core/store/locate.ts";
import { table } from "./format.ts";
import { cliExit } from "../core/errorOutcome.ts";
import { config, currentRequest, locateHere, repoCommand, resolveActor } from "../features/settings/cli/projectSettings.ts";
import { parseRev, UsageError } from "@infodb/p3-shared/node/usage.ts";
import { appVersion } from "@infodb/p3-shared/node/appInfo.ts";
import { DATA_FORMAT, readDataFormat, UPDATE_HINT, type DataFormatState } from "@infodb/p3-shared/node/dataFormat.ts";
import { sortMilestones } from "../shared/milestoneOrder.ts";
import type { CommandEnv } from "./args.ts";
import { Output, bar } from "./output.ts";
import { requestCommand, milestoneCommand } from "./requestCommands.ts";
import { taskCommand } from "./taskCommands.ts";
import { preflightCommand } from "./preflightCommands.ts";
import { releaseNotesCommand } from "../features/releaseNotes/cli/releaseNotesCommands.ts";
import type { ResolvedProject } from "../core/store/locate.ts";
import type { MachineSettings } from "../core/machineSettings.ts";

/**
 * tasks の CLI: プロジェクトを開いた後のコマンドの振り分け（要望・タスク・Preflight・品質・マイルストーン・リリースノート・
 * マイルストーンレビュー・設定・参照先）と、エラーから終了コードへの対応。引数の解釈・プロジェクトの決定・登録が1つだけのときの抑止・serve・
 * help・guide・init・join・agents は入口（main.ts）が受け持ち、ここを呼ぶ
 */

/** 入口から渡すもの（tasks からは入口を読み込まない） */
export interface TasksRun {
  cmd: string;
  args: string[];
  o: CommandEnv["o"];
  cwd: string;
  out: Output;
  target: ResolvedProject;
  settings: MachineSettings;
  /** 置いた AI 向けの入口の状態（whoami。入口が診断する） */
  agents: () => { status: unknown; lines: string[] };
}

/** 決まったプロジェクトで tasks のコマンドを動かす（知らないコマンドは使い方の誤り） */
export async function runTasksCommand(r: TasksRun): Promise<number> {
  const { cmd, args, o, cwd, out, target, settings } = r;
  const ctx = await openProject(target.dataDir, { repos: target.repos, settings, projectName: target.name });
  const actor = resolveActor(o.actor ?? process.env.P3_ACTOR, cwd);
  const current = currentRequest(ctx, o.req ?? o.request ?? process.env.P3_REQUEST, cwd);
  const expectedRev = o.rev !== undefined ? parseRev(o.rev) : undefined;

  /** 要望の引数（省略時は今の要望） */
  const requestArg = (raw: string | undefined): string => {
    if (raw) {
      const id = resolveRequestId(ctx, raw);
      if (!id) throw new NotFoundError(raw);
      return id;
    }
    if (!current) throw new UsageError("要望を指定してください（引数か --req。要望の作業ツリーの中なら省略可）");
    return current;
  };
  /** タスクの引数（T003 は今の要望の中） */
  const taskArg = (raw: string | undefined): string => {
    if (!raw) throw new UsageError("タスクを指定してください（T003 / <要望>/T003）");
    const ref = resolveRef(ctx, raw, current);
    if (ref?.includes("/")) return ref;
    if (!ref && !raw.includes("/") && !current) throw new UsageError(`${raw}: 要望を --req で指定してください`);
    throw new NotFoundError(raw);
  };
  const split = (ref: string) => {
    const [rid, tid] = ref.split("/");
    return { col: ctx.ws.tasksOf(rid), rid, tid };
  };

  const env: CommandEnv = { ctx, out, args, o, actor, current, expectedRev, requestArg, taskArg, split, cwd, target };
  const handled = (await taskCommand(cmd, env)) ?? (await preflightCommand(cmd, env)) ?? (await requirementCommand(cmd, env));
  if (handled !== undefined) return handled;

  switch (cmd) {
    case "config": {
      const r = await config(ctx.ws, args);
      return out.result(r.data, () => r.text);
    }

    case "repo": {
      const r = await repoCommand(ctx.ws, target.name, cwd, args, { local: o.local });
      return out.result(r.data, () => r.text);
    }

    case "whoami": {
      const here = locateHere(ctx, cwd);
      // このマシンで Codex の Preflight を使えるか（既定のエンジンが mock でも、Codex そのものの診断を出す）
      const preflight = await codexAvailability(ctx);
      // 置いた AI 向けの入口の状態（読むだけ。古くても操作は断らない）
      const { status: agents, lines: agentLines } = r.agents();
      // 実行中の p3 の版と、データの形の版（読むだけ。記録や回復はしない）
      const version = appVersion();
      const format = readDataFormat(target.dataDir);
      const dataFormat = { recorded: format.recorded ?? null, effective: format.effective, supported: DATA_FORMAT, writable: format.writable, ...(format.unreadable ? { unreadable: true } : {}) };
      // プロジェクトの説明と方針（作業の前に読む前提。未設定は空文字で持つので null にする）
      const description = ctx.ws.project.description || null;
      const instructions = ctx.ws.project.preflight.instructions || null;
      return out.result({ project: target.name ?? null, dataDir: target.dataDir, via: target.via, here: here.repos, branch: here.branch ?? null, actor, request: current ?? null, version, dataFormat, preflight, agents, description, instructions }, () =>
        [
          `p3 の版       ${version}`,
          `プロジェクト  ${target.name ?? "（未登録）"}  ${target.dataDir}`,
          ...(description ? [labeled("説明          ", description)] : []),
          ...(instructions ? [labeled("方針          ", instructions)] : []),
          ...formatLines(format),
          `決まり方      ${target.via}（${VIA_LABEL[target.via]}）`,
          `今いる参照先  ${here.repos.length ? here.repos.join(", ") : "（どの参照先の中でもない。p3 repo ls）"}${here.branch ? `  ブランチ ${here.branch}` : ""}`,
          `変更者        ${actor}`,
          `要望          ${current ? `${current}  ${titleOf(ctx, current)}` : "（なし）"}`,
          `Preflight     ${preflight.text}`,
          ...agentLines.map((l, i) => (i ? `              ${l}` : `AI の入口     ${l}`)),
        ].join("\n"),
      );
    }

    case "progress": {
      const ps = progress(ctx).filter((p) => o.all || !["done", "rejected"].includes(p.request.status));
      const today = localToday();
      return out.result(ps, () => {
        const groups = [
          ...sortMilestones(ctx.ws.project.milestones).map((m) => ({ m, ps: ps.filter((p) => p.request.milestone === m.id) })),
          { m: undefined, ps: ps.filter((p) => !p.request.milestone) },
        ];
        return (
          groups
            .filter((g) => g.ps.length)
            .map((g) => {
              const done = g.ps.reduce((n, p) => n + p.done, 0);
              const total = g.ps.reduce((n, p) => n + p.total, 0);
              const head = g.m
                ? `■ ${g.m.title}（${g.m.version}${g.m.due ? ` · ${g.m.due}` : ""}${g.m.done ? " · リリース済み" : ""}）  タスク ${done}/${total}`
                : "■ マイルストーンなし";
              const rows = g.ps.map((p) => [
                `  ${p.request.id}`,
                p.request.status,
                `${bar(p.total ? p.done / p.total : 0)} ${p.done}/${p.total}`,
                p.request.due
                  ? `${p.request.due}${daysUntil(p.request.due, today) < 0 && !["done", "rejected"].includes(p.request.status) ? " 超過" : ""}`
                  : "",
                p.request.tags.map((t) => `#${t}`).join(" "),
                // 子のある要望は配下の集計（自分の値とは別）、子は親を添える
                `${p.request.title}${p.blocked ? `  ⏸停止 ${p.blocked}` : ""}${p.children.length ? `  [配下 ${p.subtree.done}/${p.subtree.total}・子 ${p.children.length}${p.subtree.blocked > p.blocked ? `・配下の停止 ${p.subtree.blocked - p.blocked}` : ""}]` : ""}${p.request.parent ? `  ↑${p.request.parent}` : ""}${p.hierarchyIssues.length ? "  ※親子の問題" : ""}`,
              ]);
              return `${head}\n${table(rows)}`;
            })
            .join("\n\n") || "要望はありません"
        );
      });
    }

    case "quality":
      return qualityCommand(env);

    case "milestone":
    case "milestones":
      return milestoneCommand(ctx, out, args, o, actor);

    case "release-notes":
    case "release-note":
      return releaseNotesCommand(env);

    // --- 要望 ---------------------------------------------------------------
    case "request":
    case "req":
      return requestCommand(ctx, out, args, o, actor, requestArg, expectedRev);

    default:
      throw new UsageError(`不明なコマンド: ${cmd}（p3 help）`);
  }
}

/** エラーを標準エラーに出し、終了コードを返す（競合 3・見つからない 2・ほか 1。対応の表は core/errorOutcome.ts） */
export const reportError = (e: unknown): number => cliExit(e, (t) => process.stderr.write(t));

/** 見出しを付けた値（複数行の値は、2行目からも値の位置にそろえる） */
const labeled = (label: string, value: string) => label + value.trim().split("\n").join("\n              ");

/** whoami のデータの形の行（書けなければ更新の案内を続ける） */
function formatLines(f: DataFormatState): string[] {
  if (!f.writable) return [`データの形    ${f.effective}（この p3 が扱えるのは ${DATA_FORMAT} まで。読むだけで、書き込みは断ります）`, `              ${UPDATE_HINT}`];
  const note = f.unreadable ? "読めない値。1 と扱い、書き換えません" : f.recorded === undefined ? "記録なし。最初の書き込みで記録します" : "この p3 で書けます";
  return [`データの形    ${f.effective}（${note}）`];
}

/**
 * whoami の Preflight の行: このマシンで Codex の Preflight を使えるか（Codex の診断をそのまま使う）。
 * 使えなくても、人が手元の AI エージェントに頼めば評価できる（--prepare / --complete）
 */
export async function codexAvailability(ctx: Pick<P3Context, "assistant">): Promise<{ codex: boolean; detail: string; auth: EngineStatus["auth"] | null; text: string }> {
  const s = ctx.assistant ? await ctx.assistant.codex.status() : { ok: false, detail: "Codex の接続がありません", auth: undefined };
  const local = "手元の AI エージェントに「要望 <要望ID> の Preflight をして」と頼めます";
  return {
    codex: s.ok,
    detail: s.detail,
    auth: s.auth ?? null,
    text: s.ok ? `Codex で実行できます（p3 preflight <要望ID> か画面）。${s.detail}` : `Codex は使えません: ${s.detail.replace(/^Codex を使えません: /, "")}。${local}`,
  };
}
