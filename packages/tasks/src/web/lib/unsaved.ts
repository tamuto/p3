/** 保存していない入力と、送っている保存。状態は shared の1つを、observer の画面・プロジェクトの切り替えと共有する */
export { hasUnsaved, savesInFlight, savesSettled, trackSave, useUnsaved } from "@infodb/p3-shared/web/unsaved.ts";
