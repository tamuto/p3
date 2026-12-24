import type { HostPathProbe, InspectedContainer } from "../packages/tasks/src/core/preflight/hostPaths.ts";

/** このコンテナの ID */
export const ID = "c".repeat(64);
const line = (n: number, root: string, at: string, type = "ext4") => `${n} 1 8:48 ${root} ${at} rw - ${type} /dev/sdd rw`;

/**
 * DevContainer の中（ホスト名 dev。コンテナの名前とは別）として振る舞う probe。binds はこのマシンのパス → ホストのパス、
 * volumes はこのマシンのパス（volume）
 */
export function devcontainer(binds: Record<string, string>, volumes: string[] = []): HostPathProbe {
  const entries = [...Object.entries(binds).map(([d, s]) => ({ Type: "bind", Source: s, Destination: d })), ...volumes.map((d) => ({ Type: "volume", Source: `/var/lib/docker/volumes/x/_data`, Destination: d }))];
  const mountinfo = [
    line(1, "/", "/", "overlay"),
    ...entries.map((m, i) => line(i + 2, m.Source, m.Destination)),
    line(90, `/var/lib/docker/containers/${ID}/hostname`, "/etc/hostname"),
  ].join("\n");
  const inspected: InspectedContainer = { Id: ID, Config: { Hostname: "dev" }, Mounts: entries };
  return {
    mountinfo: () => mountinfo,
    cgroup: () => null,
    dockerenv: () => true,
    hostname: () => "dev",
    realpath: (p) => p,
    inspect: async (id) => (id === ID ? inspected : null),
  };
}
