import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ComputeError } from "./result.js";

// Installed local dependencies, independent of the caller's PATH, cwd and Python site.
const local = path.join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies");
export const python = path.join(local, "python/bin/python3");
export const office = path.join(local, "native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice");
const helper = fileURLToPath(new URL("./file-tools.py", import.meta.url));
const MiB = 1024 * 1024;
const diagnostics: Record<number, string> = {
  21: "表头需唯一且各表列名一致，分组和求和须用不同的已存在列",
  22: "求和列存在空值或非十进制数，请先核对数据或改用 compute 清洗",
  23: "文件内容过大或超出表格限制",
  24: "分组或去重列含空值，请先明确处理方式",
  25: "图表文字过长，请缩短标题或标签",
  26: "图片尺寸、裁剪范围或 PDF 页码无效",
  27: "本机缺少相应文件处理库，可改用基础文档或 compute",
};

// Only callers in this module group construct jobs. Never forward the model's JSON
// directly as arguments, environment variables, script source, or path components.
export async function runFileTool(job: { op: "aggregate" | "workbook" | "plot" | "image" | "pdf" | "preview" } & Record<string, unknown>,
  signal: AbortSignal, blobs: Buffer[] = []): Promise<Buffer> {
  signal.throwIfAborted();
  const sizes = blobs.map(blob => blob.length);
  const header = JSON.stringify({ job, sizes }) + "\n";
  if (Buffer.byteLength(header) > 17 * MiB || sizes.reduce((a, b) => a + b, 0) > 50 * MiB) throw new ComputeError("文件工具输入超限");
  return new Promise((resolve, reject) => {
    const child = execFile(python, ["-I", "-B", helper], {
      cwd: "/", encoding: "buffer", maxBuffer: 16 * MiB, signal, timeout: 20_000, killSignal: "SIGKILL",
      env: { HOME: "/var/empty", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", VECLIB_MAXIMUM_THREADS: "1" },
    }, (error, stdout) => {
      if (signal.aborted) return reject(signal.reason);
      if (!error && stdout.length) return resolve(stdout);
      const message = error?.code === "ENOENT" ? diagnostics[27] : diagnostics[Number(error?.code)];
      reject(new ComputeError(message ?? "文件工具未能完成，请核对格式、大小或改用基础文件工具"));
    });
    // The child can exit early on abort or a missing dependency.
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(header);
      for (const blob of blobs) child.stdin.write(blob);
      child.stdin.end();
    }
  });
}

/** Only Bridge-rendered documents ever reach this converter. Never an uploaded
 * Office file. Names and flags are fixed, with a fresh private profile per run. */
export async function officePdf(data: Buffer, kind: "docx" | "pptx", signal: AbortSignal) {
  signal.throwIfAborted();
  const dir = await mkdtemp(path.join(tmpdir(), "ai-bridge-render-"));
  try {
    // The headless renderer's bundled fonts lack Chinese glyphs. Avoid reading
    // personal font folders or changing the Mac's font configuration.
    await mkdir(path.join(dir, "fonts"));
    for (const face of ["STHeiti Light.ttc", "STHeiti Medium.ttc"]) {
      await symlink(path.join("/System/Library/Fonts", face), path.join(dir, "fonts", face));
    }
    const fonts = path.join(dir, "fonts.conf");
    await writeFile(fonts, '<fontconfig><dir prefix="relative">fonts</dir><cachedir prefix="xdg">fontconfig</cachedir>'
      + ["PingFang SC", "Microsoft YaHei"].map(name =>
        '<match target="pattern"><test name="family" compare="eq"><string>' + name + '</string></test>'
        + '<edit name="family" mode="prepend"><string>Heiti SC</string></edit></match>').join("") + '</fontconfig>');
    const file = path.join(dir, kind === "docx" ? "report.docx" : "report.pptx");
    await writeFile(file, data, { mode: 0o600, flag: "wx", signal });
    await promisify(execFile)(office, ["-env:UserInstallation=" + pathToFileURL(path.join(dir, "profile")).href,
      "--headless", "--norestore", "--nodefault", "--nofirststartwizard", "--convert-to", "pdf", "--outdir", dir, file],
    { cwd: dir, env: { HOME: dir, TMPDIR: dir, LANG: "zh_CN.UTF-8", FONTCONFIG_PATH: dir, FONTCONFIG_FILE: fonts,
      XDG_CACHE_HOME: dir }, signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 65_536 });
    const output = path.join(dir, "report.pdf");
    if ((await stat(output)).size > 16 * MiB) throw new ComputeError("文档预览过大");
    return await readFile(output, { signal });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
