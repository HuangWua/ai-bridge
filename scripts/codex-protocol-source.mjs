// This pin is only used to reproduce the adapter's generated files.
import { fileURLToPath } from "node:url";
import { fileDigest, treeIdentity } from "../dist/codex-runtime/files.js";
import { inspectCli } from "../dist/codex-runtime/cli-release.js";
import { createUpdateRunner } from "../dist/codex-runtime/isolation.js";

export const PROTOCOL_RELEASE = {
  version: "0.177.4", size: 170807262,
  archiveDigest: "3bde8796924a26ba7a424aca76c739634bad495517d605b712dbf0a1c565c32c",
};
export const releaseSourceRoot = () => fileURLToPath(new URL(`../.build/codex-release/${PROTOCOL_RELEASE.version}`, import.meta.url));
export async function inspectProtocolRelease(root) {
  const build = await inspectCli(root, PROTOCOL_RELEASE);
  const { digest } = await treeIdentity(root, { packageRoot: true });
  if (digest !== "e1ac28b179b7b5142a28263e17ed028b1acc395974b8ee29da433321abd031f0")
    throw new Error("Protocol source differs from the recorded development package");
  return { build, digest };
}
export async function openProtocolSource() {
  const root = releaseSourceRoot();
  const { build, digest } = await inspectProtocolRelease(root);
  const runner = await createUpdateRunner(root, build);
  try {
    const cliVersion = (await runner.run(["--version"])).stdout.trim();
    if (cliVersion !== `codex-cli ${build.version}`) throw new Error("Unexpected generator version");
    return {
      runner, cliVersion, executableDigest: await fileDigest(root + "/bin/codex"), packageDigest: digest,
      async verifySource() { await inspectCli(root, PROTOCOL_RELEASE, build); },
    };
  } catch (error) {
    await runner.close();
    throw error;
  }
}
