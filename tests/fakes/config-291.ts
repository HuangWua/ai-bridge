// Synthetic V8 input. Keep these paths and fields independent of the evolving example.
export const legacy291Config = {
  schemaVersion: 8, revision: 1, installationId: "fixture", stateDir: "/fixture/state", defaultProject: "SRM",
  wecom: { enabled: false, allowedUserIds: ["legacy-owner"] },
  codex: { binary: "/fixture/codex" },
  projects: { SRM: { displayName: "SRM", root: "/fixture/SRM", allowWrite: true, networkAccess: true } },
  progress: {}, limits: {}, retention: {},
};

export const legacy291Cases = [
  { name: "no members", raw: legacy291Config },
  { name: "implicit", raw: { ...legacy291Config, members: { enabled: true } } },
  { name: "explicit 1", raw: { ...legacy291Config, members: { enabled: true, concurrency: 1 } } },
  { name: "explicit 2", raw: { ...legacy291Config, members: { enabled: true, concurrency: 2 } } },
];
