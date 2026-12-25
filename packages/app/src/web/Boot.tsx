import { useEffect, useState } from "react";
import { p3Fetch } from "@infodb/p3-shared/web/version.ts";
import { App } from "./App.tsx";
import { shareUntilFailure } from "./lib/shareUntilFailure.ts";
import { ProjectChooser, type ProjectListing } from "./components/ProjectChooser.tsx";
import { fixScope, listRequested, projectFromPath, projectPath } from "@infodb/p3-tasks/web/lib/scope.ts";
import { fixObserverScope } from "@infodb/p3-observer/web/lib/scope.ts";
import { Button, Alert } from "@infodb/p3-shared/web/ui.tsx";

type BootState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "app" }
  /** プロジェクトを跨ぐ serve で、まだ選んでいない・開けない（problem に理由） */
  | { kind: "chooser"; listing: ProjectListing; requested?: string; problem?: string };

async function getJson<T>(url: string): Promise<T> {
  const res = await p3Fetch(url, { cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

/**
 * ページを開いたときに、この画面の対象を決める（lib/scope.ts。観測の画面の対象も同じプロジェクト）。
 *   通常の serve: そのまま画面を出す
 *   プロジェクトを跨ぐ serve: URL の /projects/<名前> を一覧で確かめ、開けたら画面を出す。入口（/）で登録が1つだけなら
 *   そのプロジェクトへ移る。ほかは一覧（選ぶだけ）。登録に無い・開けないときは一覧に理由を出す
 */
async function boot(): Promise<BootState> {
  const info = await getJson<{ mode: string }>("/api/mode");
  if (info.mode !== "all-projects") {
    fixScope({ mode: "single" });
    fixObserverScope({ apiBase: "/api/observer", headers: {}, allProjects: false });
    return { kind: "app" };
  }
  const listing = await getJson<ProjectListing>("/api/projects");
  const requested = projectFromPath(location.pathname);
  if (!requested) {
    // 登録が1つで開けるなら一覧を飛ばす（知らせることがあるとき・一覧を求められたときは出す）。履歴に一覧を残さない
    const only = listing.projects.length === 1 ? listing.projects[0] : undefined;
    if (only?.state === "ok" && !listing.invalid.length && !listing.configError && !listRequested(location.search)) {
      location.replace(`${projectPath(only.name)}/`);
      return { kind: "loading" };
    }
    return { kind: "chooser", listing };
  }
  const p = listing.projects.find((x) => x.name === requested);
  if (!p) return { kind: "chooser", listing, requested, problem: `プロジェクト「${requested}」は個人設定に登録されていません。` };
  if (p.state === "error") return { kind: "chooser", listing, requested, problem: p.error };
  // 開けるかを先に確かめる（開けなければ理由を出して一覧に戻す。読み込み中のままにしない）
  try {
    await getJson(`/api${projectPath(requested)}/project`);
  } catch (e) {
    return { kind: "chooser", listing, requested, problem: (e as Error).message };
  }
  fixScope({ mode: "all-projects", project: requested, generation: p.generation });
  fixObserverScope({ apiBase: `/api${projectPath(requested)}/observer`, headers: { "x-p3-project-generation": p.generation }, allProjects: true });
  return { kind: "app" };
}

/** 対象はページで一度だけ決める。取得に失敗したときだけ、やり直せる */
const bootOnce = shareUntilFailure(boot);

export function Boot() {
  const [state, setState] = useState<BootState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    bootOnce().then(
      (s) => live && setState(s),
      (e: Error) => live && setState({ kind: "error", message: e.message }),
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  const retry = () => {
    setState({ kind: "loading" });
    setAttempt((n) => n + 1);
  };

  if (state.kind === "app") return <App />;
  if (state.kind === "chooser") return <ProjectChooser initial={state.listing} requested={state.requested} problem={state.problem} />;
  if (state.kind === "error")
    return (
      <div className="space-y-2 p-8">
        <Alert>画面を開けませんでした: {state.message}</Alert>
        <Button variant="link" onClick={retry}>
          もう一度読み込む
        </Button>
      </div>
    );
  return <div className="p-8 text-fg-4">Loading…</div>;
}
