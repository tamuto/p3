import { createFileRoute, Link } from "@tanstack/react-router";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_MILESTONE_BRANCH_PATTERN } from "../../shared/branchRules.ts";
import type { ProjectConfig } from "../../shared/types.ts";
import { ChatGptPanel } from "../components/ChatGptPanel.tsx";
import { ReposPanel } from "../../features/settings/web/ReposPanel.tsx";
import { QualityPanel } from "../../features/quality/web/QualityPanel.tsx";
import { ThemePanel } from "../../features/settings/web/ThemePanel.tsx";
import { Heading, Alert, Button, cx, Field, inputCls, Section, TabPanel, Tabs } from "@infodb/p3-shared/web/ui.tsx";
import { api, saveErrorText } from "../lib/api.ts";
import { useAppCtx } from "../lib/appCtx.ts";
import { useUnsaved } from "../lib/unsaved.ts";

/** 設定画面のタブ（1画面に1つの分類だけを出す）。選んだタブは URL（?tab=）に持つ */
export const SETTINGS_TABS = [
  { id: "personal", label: "個人", hint: "このマシン・この人。全プロジェクト共通" },
  { id: "project", label: "プロジェクトの基本", hint: "project.yaml。チームで共有" },
  { id: "repos", label: "参照先", hint: "リポジトリ・フォルダと、このマシンのパス" },
  { id: "quality", label: "品質基準", hint: "project.yaml の quality。チームで共有" },
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number]["id"];
const isTab = (v: unknown): v is SettingsTab => SETTINGS_TABS.some((t) => t.id === v);

export const Route = createFileRoute("/settings")({
  validateSearch: (s: Record<string, unknown>): { tab?: SettingsTab } => ({ tab: isTab(s.tab) ? s.tab : undefined }),
  component: SettingsPage,
});

/**
 * プロジェクトの基本のタブで編集して保存する項目。保存はこれだけを送る（マイルストーンはリリースノートの画面、参照先は参照先のタブが
 * 別に保存するので、ここから送ると外での変更を巻き戻す）
 */
type BasicConfig = Pick<ProjectConfig, "name" | "description" | "preflight" | "branchPattern" | "baseBranch" | "milestoneBranchPattern">;
const basicOf = (p: ProjectConfig): BasicConfig => ({
  name: p.name,
  description: p.description,
  preflight: p.preflight,
  branchPattern: p.branchPattern,
  baseBranch: p.baseBranch,
  milestoneBranchPattern: p.milestoneBranchPattern,
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 設定画面。タブで「個人」（ChatGPT の接続・テーマ）、「プロジェクトの基本」（project.yaml。CLI の p3 config と同じ内容）、
 * 「参照先」（共有の定義とこのマシンのパス。CLI の p3 repo と同じ）に分ける。
 * 選んでいないタブも消さずに隠すだけにして、書きかけの入力を残す。保存していない変更があるタブには印を付ける。
 * project.yaml のコメントは保存しても残る。
 */
function SettingsPage() {
  const ctx = useAppCtx();
  const { tab = "personal" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [reposDirty, setReposDirty] = useState(false);
  const [qualityDirty, setQualityDirty] = useState(false);
  const [draft, setDraft] = useState<BasicConfig>(() => basicOf(ctx.info.project));
  const [dirty, setDirty] = useState(false);
  /** 編集を始めたときの基本の項目（編集中に外で変わったかを見る。マイルストーン・参照先の変更は見ない） */
  const [base, setBase] = useState<BasicConfig>(() => basicOf(ctx.info.project));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const { project } = ctx.info;
  /** 保存の応答。設定を取り直すまで（before のまま）は、手元の古い設定の代わりに使う */
  const [saved, setSaved] = useState<{ before: ProjectConfig; value: BasicConfig } | null>(null);
  /** 分かっている最新の基本の項目 */
  const current = useMemo(() => (saved?.before === project ? saved.value : basicOf(project)), [saved, project]);
  // 保存の応答が届いたときの値（送ったときの描画の値ではなく）
  const now = useRef({ draft, project });
  now.current = { draft, project };

  // 外部（CLI・エディタ）で変わったら、編集中でなければ取り込む。編集中は入力を残して知らせる。
  // 画面の更新と同時に写す（useEffect だと、更新の後に写すまでの間の入力を上書きする）
  useLayoutEffect(() => {
    if (dirty) return;
    setDraft(current);
    setBase(current);
  }, [current, dirty]);
  // 保存中は、自分の保存が先に届いたのかもしれないので言わない
  const changedElsewhere = dirty && !saving && !same(current, base);

  const set = <K extends keyof BasicConfig>(k: K, v: BasicConfig[K]) => {
    setDraft((d) => ({ ...d, [k]: v }));
    setDirty(true);
    setMsg(null);
  };
  async function save() {
    const sent = draft;
    setSaving(true);
    try {
      const value = basicOf(await api.saveProject(sent));
      // 送っている間に書き足した項目は、未保存のまま残す
      const typed = now.current.draft;
      const pick = <K extends keyof BasicConfig>(k: K): BasicConfig[K] => (same(typed[k], sent[k]) ? value[k] : typed[k]);
      const next: BasicConfig = {
        name: pick("name"),
        description: pick("description"),
        preflight: pick("preflight"),
        branchPattern: pick("branchPattern"),
        baseBranch: pick("baseBranch"),
        milestoneBranchPattern: pick("milestoneBranchPattern"),
      };
      const rest = !same(next, value);
      setSaved({ before: now.current.project, value });
      setBase(value);
      setDraft(next);
      setDirty(rest);
      setMsg({ ok: true, text: rest ? "保存しました（保存中に変えた分は、まだ保存していません）" : "保存しました" });
      ctx.reload();
    } catch (e) {
      setMsg({ ok: false, text: saveErrorText(e) });
    } finally {
      setSaving(false);
    }
  }

  const unsaved: Record<SettingsTab, boolean> = { personal: false, project: dirty, repos: reposDirty, quality: qualityDirty };
  useUnsaved(dirty || reposDirty || qualityDirty);
  return (
    // ブラウザの幅をそのまま使う（ほかの画面と同じ）。狭い画面では左右の余白を縮める
    <div className={cx("w-full space-y-6 px-4 pt-6 sm:px-6 lg:px-8 lg:pt-8", tab === "project" ? "pb-24" : "pb-10")}>
      <header className="space-y-4">
        <Heading level={1}>設定</Heading>
        <Tabs tabs={SETTINGS_TABS} tab={tab} unsaved={unsaved} label="設定の分類" prefix="settings" onSelect={(t) => void navigate({ search: (prev) => ({ ...prev, tab: t }), replace: true })} />
      </header>

      <TabPanel id="personal" tab={tab} prefix="settings" className="space-y-10">
        <ChatGptPanel tick={ctx.tick} />
        <ThemePanel tick={ctx.tick} />
      </TabPanel>

      <TabPanel id="repos" tab={tab} prefix="settings" className="space-y-10">
        <ReposPanel tick={ctx.tick} onChanged={ctx.reload} onDirtyChange={setReposDirty} />
      </TabPanel>

      <TabPanel id="quality" tab={tab} prefix="settings" className="space-y-10">
        <QualityPanel tick={ctx.tick} repoNames={ctx.info.project.repos.map((r) => r.name)} onDirtyChange={setQualityDirty} />
      </TabPanel>

      <TabPanel id="project" tab={tab} prefix="settings" className="space-y-10">
        <p className="min-w-0 truncate font-mono text-sm text-fg-4" title={`${ctx.info.dataDir}/project.yaml`}>
          {ctx.info.dataDir}/project.yaml
        </p>

        <Section title="基本">
          <div className="space-y-3">
            <Field label="プロジェクト名">
              <input className={inputCls} value={draft.name} onChange={(e) => set("name", e.target.value)} />
            </Field>
            <Field label="プロジェクトの説明" hint="何を作っているか。Preflight の前提になる">
              <textarea rows={3} className={inputCls} value={draft.description} onChange={(e) => set("description", e.target.value)} />
            </Field>
          </div>
        </Section>

        <p className="text-fg-4">
          マイルストーン（リリース）は、
          <Link to="/release-notes" search={{ tab: "milestones" }} className="underline">
            リリースノートの「マイルストーン」タブ
          </Link>
          で追加・変更します。
        </p>

        <Section title="Preflight">
          <Field label="評価の観点・制約" hint="Codex への指示に加わる">
            <textarea
              rows={4}
              className={inputCls}
              placeholder="例: 外部 SaaS の追加は要相談。個人情報を扱う変更は必ずリスクに挙げる。"
              value={draft.preflight.instructions}
              onChange={(e) => set("preflight", { ...draft.preflight, instructions: e.target.value })}
            />
          </Field>
        </Section>

        <Section title="ブランチ">
          <div className="space-y-3">
            <Field label="要望ブランチの名前" hint="{id} {slug} を置換する。作業先のリポジトリごとに同じ名前で割り当てる">
              <input className={`${inputCls} font-mono`} value={draft.branchPattern} onChange={(e) => set("branchPattern", e.target.value)} />
            </Field>
            <Field label="基準ブランチ" hint="全部のリポジトリで使う。空欄なら、リポジトリごとのリモートの既定のブランチ">
              <input className={`${inputCls} font-mono`} value={draft.baseBranch ?? ""} onChange={(e) => set("baseBranch", e.target.value || null)} />
            </Field>
            <Field label="マイルストーンブランチの名前" hint="{version}（版。必須）{id}（ID）を置換する。空欄で保存すると stage/{version}">
              <input className={`${inputCls} font-mono`} value={draft.milestoneBranchPattern} placeholder={DEFAULT_MILESTONE_BRANCH_PATTERN} onChange={(e) => set("milestoneBranchPattern", e.target.value)} />
            </Field>
          </div>
        </Section>

      </TabPanel>

      {tab === "project" && (
        <div className="fixed inset-x-0 bottom-0 border-t border-line bg-surface/90 backdrop-blur">
          <div className="flex w-full flex-wrap items-center gap-3 px-4 py-3 sm:px-6 lg:px-8">
            <Button variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? "保存中…" : "保存"}
            </Button>
            <Button variant="cancel" disabled={!dirty || saving} onClick={() => (setDraft(current), setDirty(false), setMsg(null))}>
              元に戻す
            </Button>
            {msg && <Alert tone={msg.ok ? "ok" : "danger"} live="off">{msg.text}</Alert>}
            {dirty && !msg && !changedElsewhere && <span className="text-fg-4">未保存の変更があります</span>}
            {changedElsewhere && !msg && <Alert tone="warn" live="status">編集中に設定が他で変わりました。保存するとこの画面の内容で上書きします（最新を見るには「元に戻す」）</Alert>}
          </div>
        </div>
      )}
    </div>
  );
}
