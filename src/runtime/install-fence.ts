import path from "node:path";
import { z } from "zod";
import type { BridgeConfig } from "../config/schema.js";
import { canonicalDigest } from "../config/canonical.js";
import { runtimeIdSchema, runtimeDigestSchema } from "../codex-runtime/types.js";
import { readPrivateJson, writePrivateJson } from "../codex-runtime/files.js";
import { processIdentity } from "./admin-operation.js";

// A single atomic installer state protects the database during a deployment.
// A later boot never depends on the history of CLI or installation receipts.
export const installFenceSchema = z.looseObject({ schemaVersion:z.literal(1),operationId:runtimeIdSchema,
  phase:z.enum(["PREPARED","ACTIVATING","COMMITTED","ABORTED","RECOVERY_REQUIRED"]),
  configDigest:runtimeDigestSchema,bridgeDigest:runtimeDigestSchema,workerPid:z.number().int().positive(),workerIdentity:z.string().min(1).max(128),
  newBootId:z.string().max(128).nullable(),candidateStartAttempted:z.boolean(),businessDbMayHaveChanged:z.boolean(),nativeHomeMayHaveChanged:z.boolean(),
  updatedAt:z.iso.datetime(),reason:z.string().max(100).nullable(),
});
export type InstallFence = z.infer<typeof installFenceSchema>;
export async function readInstallFence(stateDir:string):Promise<InstallFence|null> {
  return readPrivateJson(path.join(stateDir,".runtime/install.json"),installFenceSchema).catch((e:NodeJS.ErrnoException)=>{
    if(e.code==="ENOENT") return null; throw new Error("RECOVERY_REQUIRED：安装记录未知，未打开业务资料");
  });
}
export async function writeInstallFence(stateDir:string,fence:InstallFence):Promise<void> {
  await writePrivateJson(path.join(stateDir,".runtime/install.json"),installFenceSchema.parse(fence));
}
export async function assertInstallSettled(stateDir: string) {
  const fence = await readInstallFence(stateDir);
  if (fence && !["ABORTED", "COMMITTED"].includes(fence.phase))
    throw new Error("RECOVERY_REQUIRED：上次安装未完成，请核对安装记录。");
  return fence;
}
export async function checkInstallBootstrap(config: BridgeConfig, bridgeDigest: string): Promise<InstallFence | null> {
  const fence = await readInstallFence(config.stateDir);
  if (!fence || fence.phase === "ABORTED" || fence.phase === "COMMITTED") return null;
  if(fence.phase!=="ACTIVATING"||!fence.candidateStartAttempted||!fence.businessDbMayHaveChanged||!fence.nativeHomeMayHaveChanged
    ||fence.configDigest!==canonicalDigest(config)||fence.bridgeDigest!==bridgeDigest
    ||await processIdentity(fence.workerPid)!==fence.workerIdentity) throw new Error("RECOVERY_REQUIRED：安装围栏或实际运行组合不匹配");
  return fence;
}
export async function waitForInstallCommit(stateDir:string,operationId:string,bootId:string,timeoutMs=30_000):Promise<void> {
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline) {
    const fence=await readInstallFence(stateDir);
    if(!fence||fence.operationId!==operationId||(fence.newBootId!==null&&fence.newBootId!==bootId)) throw new Error("安装提交 boot 关联失效，业务入口保持关闭");
    if(fence.phase==="COMMITTED"&&fence.newBootId===bootId) {
      return;
    }
    if(!["ACTIVATING","COMMITTED"].includes(fence.phase)) throw new Error("安装未提交，业务入口保持关闭");
    await new Promise((resolve)=>setTimeout(resolve,100));
  }
  throw new Error("安装围栏提交超时，业务入口没有开放");
}
