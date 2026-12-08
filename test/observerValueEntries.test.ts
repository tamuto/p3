import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MetricStore } from "../packages/observer/src/core/metricStore.ts";
import { byNewest, type MetricValue } from "../packages/observer/src/shared/metric.ts";
import { DATA_FORMAT, readDataFormat } from "../packages/shared/src/node/dataFormat.ts";
import { git, tempDir } from "./helpers.ts";
import { initialized, p3, snapshot } from "./cliHelpers.ts";

/**
 * 観測の値を1件1ファイルで持つ（データの形 2）: 別々のブランチ・プロセスで足しても git でぶつからず、以前の1ファイルの形は読めて、
 * その項目に書くときに ID と中身をそのままにして移る
 */
const project = (dataFormat: string | null = String(DATA_FORMAT)) => {
  const dir = tempDir("p3-obs-entries-");
  writeFileSync(join(dir, "project.yaml"), `name: t\n${dataFormat === null ? "" : `dataFormat: ${dataFormat}\n`}`);
  return dir;
};
const legacyValue = (n: number, value: unknown, extra: Partial<MetricValue> = {}): MetricValue => ({ id: `V${n}`, at: `2026-11-0${n}T00:00:00.000Z`, value: value as MetricValue["value"], by: "human:a", recordedAt: `2026-11-0${n}T00:00:00.000Z`, ...extra });
function writeLegacy(s: MetricStore, key: string, values: MetricValue[]) {
  mkdirSync(join(s.dir, "values"), { recursive: true });
  const file = join(s.dir, "values", `${key}.json`);
  writeFileSync(file, `${JSON.stringify({ format: 1, key, seq: values.length, values }, null, 2)}\n`);
  return file;
}
const entries = (s: MetricStore, key: string) => (existsSync(join(s.dir, "value-entries", key)) ? readdirSync(join(s.dir, "value-entries", key)).sort() : []);

describe("別々のブランチ・プロセスで足す", () => {
  it("共通の版 2 の状態から分けた二つのブランチで同じシステムの項目に記録しても、マージがぶつからず両方の値が別々のファイルから読める", async () => {
    const dir = project();
    const g = (...a: string[]) => git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a);
    g("init", "-q", "-b", "main");
    await new MetricStore(dir).recordSystem("p3.task.rework", { value: 1, target: "r0/T001" });
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    g("switch", "-q", "-c", "a");
    await new MetricStore(dir).recordSystem("p3.task.rework", { value: 1, target: "ra/T001" });
    g("add", "-A");
    g("commit", "-q", "-m", "a");
    g("switch", "-q", "main");
    g("switch", "-q", "-c", "b");
    await new MetricStore(dir).recordSystem("p3.task.rework", { value: 1, target: "rb/T001" });
    g("add", "-A");
    g("commit", "-q", "-m", "b");
    g("merge", "-q", "--no-edit", "a");
    expect(g("status", "--porcelain")).toBe("");
    const s = new MetricStore(dir);
    expect((await s.get("p3.task.rework")).values.map((v) => v.target ?? "").sort()).toEqual(["r0/T001", "ra/T001", "rb/T001"]);
    expect(entries(s, "p3.task.rework")).toHaveLength(3);
    expect(existsSync(join(s.dir, "values"))).toBe(false);
  });

  it("同じプロセスで同じ項目へ並べて足した値は、どれも違う ID で読め、置いてあった値のファイルは変わらない", async () => {
    const s = new MetricStore(project());
    await s.createKey({ key: "n", name: "n", type: "number" }, "h");
    const first = await s.addValue("n", { value: 0 }, "h");
    const file = join(s.dir, "value-entries", "n", `${first.id}.json`);
    const before = readFileSync(file, "utf8");
    const added = await Promise.all(Array.from({ length: 30 }, (_, i) => s.addValue("n", { value: i + 1 }, "h")));
    expect(new Set(added.map((v) => v.id)).size).toBe(30);
    const values = (await s.get("n")).values;
    expect(values).toHaveLength(31);
    expect(values.map((v) => v.value as number).sort((a, b) => a - b)).toEqual(Array.from({ length: 31 }, (_, i) => i));
    expect(readFileSync(file, "utf8")).toBe(before);
    // 書きかけ（tmp）やロックは残らない
    expect(entries(s, "n").every((f) => /^V\d{17}-[0-9a-z]{8}\.json$/.test(f))).toBe(true);
  });
});

describe("以前の形（values/<キー>.json）", () => {
  it("一覧・詳細は何も書かずに読め、足す・消す・システムの記録のときにその項目だけが元の ID と中身で移る。消すのはその値だけ", async () => {
    const dir = project("1");
    const s = new MetricStore(dir);
    await s.createKey({ key: "n", name: "n", type: "number" }, "h");
    await s.createKey({ key: "m", name: "m", type: "number" }, "h");
    const nOld = [legacyValue(1, 10, { target: "r1", milestone: "v1", note: "メモ" }), legacyValue(2, 20)];
    const mOld = [legacyValue(1, 1), legacyValue(2, 2)];
    writeLegacy(s, "n", nOld);
    const mFile = writeLegacy(s, "m", mOld);
    const mText = readFileSync(mFile, "utf8");
    writeLegacy(s, "p3.task.rework", [legacyValue(1, 1, { target: "r/T1", by: "p3" })]);
    const before = snapshot(dir);
    expect((await s.get("n")).values).toEqual([nOld[1], nOld[0]]);
    expect((await s.list()).keys.find((k) => k.key === "n")).toMatchObject({ count: 2 });
    expect(snapshot(dir)).toEqual(before);

    // 足す: n だけが移る（m とシステムの項目の以前のファイルはそのまま）
    const added = await s.addValue("n", { value: 30, at: "2026-11-09" }, "h");
    expect(existsSync(join(s.dir, "values", "n.json"))).toBe(false);
    expect(entries(s, "n")).toEqual([`${added.id}.json`, "V1.json", "V2.json"].sort());
    expect(JSON.parse(readFileSync(join(s.dir, "value-entries", "n", "V1.json"), "utf8"))).toEqual({ format: 1, key: "n", value: nOld[0] });
    expect((await s.get("n")).values).toEqual([added, nOld[1], nOld[0]]);
    expect(readFileSync(mFile, "utf8")).toBe(mText);

    // 消す: m を移して V1 だけを消す
    await s.deleteValue("m", "V1");
    expect(existsSync(mFile)).toBe(false);
    expect((await s.get("m")).values).toEqual([mOld[1]]);
    expect(entries(s, "m")).toEqual(["V2.json"]);

    // システムの記録でも移る
    const rec = await s.recordSystem("p3.task.rework", { value: 1, target: "r/T2" });
    expect(entries(s, "p3.task.rework")).toEqual([`${rec!.id}.json`, "V1.json"].sort());
    expect(existsSync(join(s.dir, "values"))).toBe(true);
    expect(readdirSync(join(s.dir, "values"))).toEqual([]);
  });

  it("新旧が並んでも、移しが途中で止まった後のやり直しでも、同じ ID は1件にまとまる。キー foo と foo.json の新旧は同時にある", async () => {
    const s = new MetricStore(project());
    await s.createKey({ key: "foo", name: "foo", type: "number" }, "h");
    await s.createKey({ key: "foo.json", name: "foo.json", type: "number" }, "h");
    const old = [legacyValue(1, 1), legacyValue(2, 2), legacyValue(3, 3)];
    writeLegacy(s, "foo", old);
    // 途中で止まった移し: V1 だけ置かれ、以前のファイルは残っている（置かれた V1 は書き直さない）
    mkdirSync(join(s.dir, "value-entries", "foo"), { recursive: true });
    const placed = { ...old[0], note: "移した後に置かれた" };
    const v1 = join(s.dir, "value-entries", "foo", "V1.json");
    writeFileSync(v1, JSON.stringify({ format: 1, key: "foo", value: placed }));
    const v1Text = readFileSync(v1, "utf8");
    // キー foo.json は新しい形（value-entries/foo.json/）で、キー foo の以前のファイル values/foo.json と並ぶ
    const other = await s.addValue("foo.json", { value: 99 }, "h");
    expect((await s.get("foo.json")).values).toEqual([other]);
    expect((await s.get("foo")).values.map((v) => [v.id, v.note])).toEqual([["V3", undefined], ["V2", undefined], ["V1", "移した後に置かれた"]]);

    await s.addValue("foo", { value: 4 }, "h");
    expect(readFileSync(v1, "utf8")).toBe(v1Text);
    expect(existsSync(join(s.dir, "values", "foo.json"))).toBe(false);
    expect((await s.get("foo")).values.map((v) => v.id).filter((id) => /^V\d$/.test(id))).toEqual(["V3", "V2", "V1"]);

    // 移した後に、以前のファイルがまた現れても（版を上げる前のブランチのマージ）重ならない
    writeLegacy(s, "foo", old);
    expect((await s.get("foo")).values).toHaveLength(4);
    await s.addValue("foo", { value: 5 }, "h");
    expect((await s.get("foo")).values).toHaveLength(5);
    expect(existsSync(join(s.dir, "values", "foo.json"))).toBe(false);
    expect((await s.get("foo.json")).values).toEqual([other]);
  });

  it("並べて移す・消すとき、値が欠けず、消した値も戻らない", async () => {
    const dir = project();
    const s = new MetricStore(dir);
    await s.createKey({ key: "n", name: "n", type: "number" }, "h");
    writeLegacy(s, "n", Array.from({ length: 9 }, (_, i) => legacyValue(i + 1, i + 1)));
    const others = Array.from({ length: 4 }, () => new MetricStore(dir));
    await Promise.all([s.deleteValue("n", "V5"), ...others.map((o, i) => o.addValue("n", { value: 100 + i }, "h")), others[0].deleteValue("n", "V7")]);
    const ids = (await s.get("n")).values.map((v) => v.id);
    expect(ids.filter((id) => /^V\d$/.test(id)).sort()).toEqual(["V1", "V2", "V3", "V4", "V6", "V8", "V9"]);
    expect(ids).toHaveLength(11);
    expect(existsSync(join(s.dir, "values", "n.json"))).toBe(false);
    expect(existsSync(join(s.dir, "value-entries", ".locks", "n"))).toBe(false);
  });

  it("読めない以前のファイル（壊れた JSON・中身の違う同じ ID）は unreadable に出て、足す・消すを試しても原本が残る", async () => {
    const s = new MetricStore(project());
    await s.createKey({ key: "n", name: "n", type: "number" }, "h");
    await s.createKey({ key: "d", name: "d", type: "number" }, "h");
    mkdirSync(join(s.dir, "values"), { recursive: true });
    const broken = join(s.dir, "values", "n.json");
    writeFileSync(broken, "{ 壊れた");
    const dup = writeLegacy(s, "d", [legacyValue(1, 1), legacyValue(1, 2)]);
    const dupText = readFileSync(dup, "utf8");
    const l = await s.list();
    expect(l.unreadable).toEqual([
      { file: "values/d.json", reason: expect.stringContaining("中身の違う同じ ID の値があります（V1）") },
      { file: "values/n.json", reason: expect.stringContaining("JSON として読めません") },
    ]);
    await expect(s.addValue("n", { value: 1 }, "h")).rejects.toMatchObject({ code: "unreadable" });
    await expect(s.deleteValue("n", "V1")).rejects.toMatchObject({ code: "unreadable" });
    await expect(s.addValue("d", { value: 1 }, "h")).rejects.toMatchObject({ code: "unreadable" });
    await expect(s.deleteValue("d", "V1")).rejects.toMatchObject({ code: "unreadable" });
    expect(readFileSync(broken, "utf8")).toBe("{ 壊れた");
    expect(readFileSync(dup, "utf8")).toBe(dupText);
    expect(entries(s, "n")).toEqual([]);
    expect(entries(s, "d")).toEqual([]);
  });

  it("読めない値のファイルは、項目ごとの場所（末尾 <キー>.json）と、理由の中の個別のファイルで出る", async () => {
    const s = new MetricStore(project());
    await s.createKey({ key: "n", name: "n", type: "number" }, "h");
    mkdirSync(join(s.dir, "value-entries", "n"), { recursive: true });
    writeFileSync(join(s.dir, "value-entries", "n", "Vx.json"), JSON.stringify({ format: 1, key: "n", value: { ...legacyValue(1, 1), id: "Vy" } }));
    expect((await s.list()).unreadable).toEqual([{ file: "value-entries/n.json", reason: expect.stringContaining("value-entries/n/Vx.json のファイル名と値の ID（Vy）が違います") }]);
  });
});

describe("データの形の版", () => {
  it("版 1・版の記録が無いプロジェクトでは、値のファイルを置く前に版 2 を記録する。版が読めなければ値を置かない", async () => {
    for (const recorded of ["1", null]) {
      const dir = project(recorded);
      const s = new MetricStore(dir);
      expect(readDataFormat(dir).recorded).toBe(recorded === null ? undefined : 1);
      await s.recordSystem("p3.task.rework", { value: 1, target: "r/T1" });
      expect(readDataFormat(dir)).toEqual({ recorded: DATA_FORMAT, effective: DATA_FORMAT, writable: true });
      expect(DATA_FORMAT).toBe(2);
      expect(entries(s, "p3.task.rework")).toHaveLength(1);
    }
    const dir = project('"x"');
    const s = new MetricStore(dir);
    await expect(s.recordSystem("p3.task.rework", { value: 1, target: "r/T1" })).rejects.toMatchObject({ code: "unreadable", message: expect.stringContaining("データの形の版 2 を記録できない") });
    expect(entries(s, "p3.task.rework")).toEqual([]);
  });
});

describe("並べ方・once・結果の形", () => {
  it("同じ時点の値も列挙の順によらず決まった順（今の ID の新しい順 → 以前の番号の大きい順）で、at の降順に並ぶ", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const v = (id: string, when = at): MetricValue => ({ id, at: when, value: 1, by: "p3", recordedAt: at });
    const expected = [v("V1", "2026-12-02T00:00:00.000Z"), v("V20261201000000002-bbbbbbbb"), v("V20261201000000001-zzzzzzzz"), v("V20261201000000001-aaaaaaaa"), v("V10"), v("V9"), v("V2"), v("V3", "2026-11-30T00:00:00.000Z")];
    for (let i = 0; i < 20; i++) {
      const shuffled = [...expected].sort(() => Math.random() - 0.5);
      expect(shuffled.sort(byNewest).map((x) => x.id)).toEqual(expected.map((x) => x.id));
    }
  });

  it("once は直列の操作で、記録済みの対象（以前の形の値を含む）への記録を省く", async () => {
    const s = new MetricStore(project());
    writeLegacy(s, "p3.request.lead_time_done", [legacyValue(1, 3, { target: "r1", by: "p3" })]);
    expect(await s.recordSystem("p3.request.lead_time_done", { value: 5, target: "r1" }, { once: true })).toBeUndefined();
    expect(await s.recordSystem("p3.request.lead_time_done", { value: 5, target: "r2" }, { once: true })).toBeDefined();
    expect(await s.recordSystem("p3.request.lead_time_done", { value: 9, target: "r2" }, { once: true })).toBeUndefined();
    expect((await s.get("p3.request.lead_time_done")).values.map((v) => v.target)).toEqual(["r2", "r1"]);
  });

  it("CLI の value add・show・list は今までの項目を返す", async () => {
    const { root } = await initialized();
    expect(p3(root, ["observer", "key", "add", "n", "--name", "N", "--type", "number", "--json"]).code).toBe(0);
    const added = p3(root, ["observer", "value", "add", "n", "3", "--at", "2026-11-30", "--target", "r1", "--note", "メモ", "--json"]);
    expect(added.code, added.err).toBe(0);
    const v = added.json();
    expect(Object.keys(v).sort()).toEqual(["at", "by", "id", "note", "recordedAt", "target", "value"]);
    expect(p3(root, ["observer", "show", "n", "--json"]).json().values).toEqual([v]);
    const listed = p3(root, ["observer", "list", "--json"]).json();
    expect(Object.keys(listed).sort()).toEqual(["keys", "milestoneChoices", "milestones", "unreadable"]);
    expect(listed.keys.find((k: { key: string }) => k.key === "n")).toMatchObject({ count: 1, latest: v });
    expect(p3(root, ["observer", "value", "rm", "n", v.id as string]).code).toBe(0);
  });
});
