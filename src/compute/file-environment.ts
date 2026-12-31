import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { office, python } from "./native.js";

const run = promisify(execFile);
// Fixed probes only. Never accept a path, module, command or document from the UI.
const imports = `
checks = []
try:
    import pandas
    checks.append("pandas")
except Exception:
    pass
try:
    import xlsxwriter
    checks.append("xlsxwriter")
except Exception:
    pass
try:
    from PIL import Image, ImageDraw, ImageFont, ImageOps
    checks.append("pillow")
except Exception:
    pass
try:
    from pypdfium2 import PdfDocument
    checks.append("pypdfium2")
except Exception:
    pass
print("BRIDGE_LIBS", *checks)
`;

export interface FileEnvironment {
  available: string[];
  limited: string[];
  missing: string[];
  advice: string;
}

async function pythonModules(): Promise<Set<string> | null> {
  try {
    const { stdout } = await run(python, ["-I", "-B", "-c", imports], {
      cwd: "/", env: { HOME: "/var/empty", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", VECLIB_MAXIMUM_THREADS: "1" },
      timeout: 7_000, killSignal: "SIGKILL", maxBuffer: 4096,
    });
    const tokens = stdout.trim().split(" ");
    if (tokens.shift() !== "BRIDGE_LIBS" || tokens.some(t => !["pandas", "xlsxwriter", "pillow", "pypdfium2"].includes(t))) return null;
    return new Set(tokens);
  } catch { return null; }
}

async function hasOffice() {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "bridge-office-check-"));
    const { stdout } = await run(office, ["-env:UserInstallation=" + pathToFileURL(path.join(dir, "profile")).href,
      "--headless", "--norestore", "--nofirststartwizard", "--version"], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, LANG: "en_US.UTF-8", XDG_CACHE_HOME: dir },
      timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4096,
    });
    return /^LibreOffice(?:Dev)?\s+\d+/mu.test(stdout);
  } catch { return false; }
  finally { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export async function inspectFileEnvironment(): Promise<FileEnvironment> {
  const [modules, hasPreview] = await Promise.all([pythonModules(), hasOffice()]);
  const available = ["基础问答", "基础 Excel 和文档生成"], limited: string[] = [], missing: string[] = [];
  if (!modules) missing.push("Codex Python");
  else {
    for (const name of ["Pandas", "XlsxWriter", "Pillow", "pypdfium2"])
      if (!modules.has(name.toLowerCase())) missing.push(name);
  }
  if (!hasPreview) missing.push("LibreOffice");
  const media = modules?.has("pillow") && modules.has("pypdfium2");
  for (const [name, supported] of [
    ["表格汇总", modules?.has("pandas")], ["高级工作簿", modules?.has("xlsxwriter")],
    ["图表绘制", modules?.has("pillow")], ["图片和 PDF 处理", media], ["Office 文档预览", media && hasPreview],
  ] as const) (supported ? available : limited).push(name);
  const advice = limited.length
    ? "可先使用基础功能。请用同一 Mac 账号打开 Codex，确认能处理表格和文档并完成所需组件下载，再到「系统设置 → 上线检查」重新检查文件环境。"
    : "组件检查通过。实际文件仍需在生成后核对。";
  return { available, limited, missing, advice };
}
