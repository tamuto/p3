// テストが起こす p3 の CLI・サーバの入口。テストの時計（steadyClock.mjs）を読んでから、本物の起動口を動かす。
// 時計は環境変数（NODE_OPTIONS）で渡さないので、この CLI が起こす子や、テストが起こすほかの道具（npm・tsc・oxlint など）には効かない
import "./steadyClock.mjs";

await import("../packages/p3/bin/p3.mjs");
