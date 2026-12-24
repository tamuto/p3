import { createElement, StrictMode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { useLatestLoad, useLatestLoads } from "../../../packages/tasks/src/web/lib/useLatestLoad.ts";

// useLatestLoad を StrictMode の中で動かす部品（test/ui/latestLoad.ui.test.ts が開発版の画面で読む）。応答はテストが手で返す

interface Props {
  target: string | null;
  tick: number;
  other?: number;
}
interface Pending {
  name: string;
  ok: (v: string) => void;
  ng: (m: string) => void;
}

export function mount(first: Props) {
  const pending: Pending[] = [];
  const log: string[] = [];
  const view = { text: "", many: "" };
  const fetch = (name: string) => () => new Promise<string>((res, rej) => void pending.push({ name, ok: res, ng: (m) => rej(new Error(m)) }));
  let hook: ReturnType<typeof useLatestLoad<string>>;
  let many: ReturnType<typeof useLatestLoads<string>>;
  function Probe({ target, tick }: Props) {
    const one = useLatestLoad(target, tick, fetch(target ?? ""), (v) => log.push(v));
    const each = useLatestLoads<string>();
    useLayoutEffect(() => {
      hook = one;
      many = each;
      view.text = `${one.value ?? "-"}/${one.error?.message ?? "-"}/${one.loading ? "loading" : "idle"}`;
      view.many = Object.entries(each.entries).map(([k, e]) => `${k}=${e.value ?? "-"}/${e.error?.message ?? "-"}`).sort().join(" ");
    });
    return null;
  }
  let root = createRoot(document.createElement("div"));
  let props = first;
  const settle = () => new Promise<void>((r) => setTimeout(r, 30));
  const draw = async (next: Partial<Props> = {}) => {
    props = { ...props, ...next };
    root.render(createElement(StrictMode, null, createElement(Probe, props)));
    await settle();
  };
  return {
    draw,
    settle,
    pending,
    log,
    view,
    remount: async () => {
      root.unmount();
      root = createRoot(document.createElement("div"));
      await draw();
    },
    reload: () => hook.reload(),
    put: (v: string) => hook.put(v),
    load: (key: string, keep = false) => many.load(key, fetch(key), { keep }),
    stop: (key: string) => many.stop(key),
  };
}
