// 検証スクリプト（scripts/verify-docker.mjs）に --import で足し、段の外の失敗を起こす（VERIFY_FAIL = network | port | rm）
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const mode = process.env.VERIFY_FAIL;
if (mode === "network") {
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => (path === "/proc/self/mountinfo" ? "" : read(path, ...rest));
}
if (mode === "port") {
  net.Server.prototype.listen = function () {
    process.nextTick(() => this.emit("error", new Error("listen EMFILE（模擬）")));
    return this;
  };
}
if (mode === "rm") {
  fs.rmSync = () => {
    throw new Error("EACCES（模擬）");
  };
}
syncBuiltinESMExports();
