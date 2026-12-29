import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

// Umi-OCR 文档识别支持的格式（PyMuPDF 负责渲染/取字）
export const DOC_EXTENSIONS = [".pdf", ".xps", ".epub", ".mobi", ".fb2", ".cbz"];
export const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".avif"];
export const EXPORT_FORMATS = ["txt", "txtPlain", "jsonl", "csv", "pdfLayered", "pdfOneLayer"];
export const EXTRACT_MODES = ["mixed", "fullPage", "imageOnly", "textOnly"];
export const PARSER_MODES = [
  "multi_para",
  "multi_line",
  "multi_none",
  "single_para",
  "single_line",
  "single_none",
  "single_code",
  "none",
];

// 随 npm 包附带的 Umi-OCR 运行时：lib/ 的上一级目录
const BUNDLED_EXE = fileURLToPath(new URL("../umi-ocr/Umi-OCR.exe", import.meta.url));
const BUNDLED_DATA = fileURLToPath(new URL("../umi-ocr/UmiOCR-data", import.meta.url));

// 首次启动时写进包内运行时的最小配置：开 HTTP 服务、隐藏窗口。
// 包内不预置 .settings，避免把某台机器的运行状态带进 npm 包。
const MINIMAL_SETTINGS = [
  "[Global]",
  "server.enable=true",
  "server.host=127.0.0.1",
  "server.port=1224",
  "window.startupInvisible=true",
  "window.closeWin2Hide=true",
  "window.hideTrayIcon=false",
  "",
].join("\n");
const DEFAULT_PORTS = [1224];

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortError(signal);
}

// 超时信号与调用方的取消信号任一触发都会中止请求
function requestSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function trimSlash(url) {
  return String(url).replace(/\/+$/u, "");
}

// Umi-OCR 的 box 有 [[x1,y1],...,[x4,y4]] 和 [x1,y1,x2,y2] 两种形态
export function normalizeBox(box) {
  if (!Array.isArray(box) || box.length === 0) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  if (box.length === 4 && box.every((value) => typeof value === "number")) {
    return { x1: box[0], y1: box[1], x2: box[2], y2: box[3] };
  }
  const points = box.filter((point) => Array.isArray(point) && point.length >= 2);
  if (points.length === 0) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  const xs = points.map((point) => Number(point[0]) || 0);
  const ys = points.map((point) => Number(point[1]) || 0);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

// 把 Umi-OCR 的行数组拼成全文 + 行级坐标
export function linesOf(items) {
  const lines = [];
  let text = "";
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const line = String(item.text ?? "");
    const score = Number(item.score ?? 0);
    lines.push({ text: line, score: Number.isFinite(score) ? score : 0, box: normalizeBox(item.box) });
    text += line + String(item.end ?? "");
  }
  return { text, lines };
}

// /api/ocr 的返回：{code, data}
export function parseOcrPayload(payload) {
  if (!payload || typeof payload !== "object") throw new Error("Umi-OCR 返回了无法解析的响应");
  if (payload.code === 101) return { text: "", lines: [] };
  if (payload.code !== 100) throw new Error("Umi-OCR 返回错误 " + payload.code + "：" + (payload.data ?? "未知错误"));
  const data = payload.data;
  if (typeof data === "string") return { text: data, lines: [] };
  if (Array.isArray(data)) return linesOf(data);
  return { text: String(data ?? ""), lines: [] };
}

// /api/doc/result 的 data：逐页 {code, data}
export function parseDocPages(datas) {
  if (!Array.isArray(datas)) return [];
  return datas.map((page, index) => {
    const code = page && typeof page === "object" ? (page.code ?? 100) : 100;
    const raw = page && typeof page === "object" ? page.data : page;
    if (code !== 100) {
      return { page: index + 1, text: "", lines: [], error: String(raw ?? "OCR 失败") };
    }
    if (typeof raw === "string") return { page: index + 1, text: raw, lines: [] };
    return { page: index + 1, ...linesOf(raw) };
  });
}

// 多页文本拼接，单页时不加页标
export function pageTextOf(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return "";
  return pages
    .map((page) => (pages.length > 1 ? "=== 第 " + page.page + " 页 ===\n" + page.text : page.text))
    .join("\n")
    .trim();
}

export class UmiOcrClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.cachedBaseURL = null;
    this.lastMode = "http";
  }

  config() {
    return this.getConfig() ?? {};
  }

  timeoutMs() {
    const value = Number(this.config().timeoutMs);
    return Number.isFinite(value) && value > 0 ? value : 300000;
  }

  exePath() {
    const configured = String(this.config().umiOcrPath ?? "");
    if (configured && existsSync(configured)) return configured;
    const fromEnv = process.env.UMI_OCR_EXE;
    if (fromEnv && existsSync(fromEnv)) return fromEnv;
    return existsSync(BUNDLED_EXE) ? BUNDLED_EXE : "";
  }

  candidates() {
    const configured = String(this.config().baseURL ?? "");
    const list = [];
    if (configured) list.push(trimSlash(configured));
    for (const port of DEFAULT_PORTS) list.push("http://127.0.0.1:" + port);
    return [...new Set(list)];
  }

  async request(url, init, timeoutMs, signal) {
    checkAbort(signal);
    const response = await fetch(url, { ...init, signal: requestSignal(timeoutMs ?? this.timeoutMs(), signal) });
    if (!response.ok) throw new Error("Umi-OCR HTTP " + response.status + "：" + url);
    return response;
  }

  async postJSON(url, body, timeoutMs, signal) {
    const response = await this.request(
      url,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      timeoutMs,
      signal,
    );
    return response.json();
  }

  async probeBase(baseURL, signal) {
    try {
      checkAbort(signal);
      const response = await this.request(trimSlash(baseURL) + "/api/ocr/get_options", { method: "GET" }, 5000, signal);
      await response.json();
      return true;
    } catch {
      if (signal?.aborted) throw abortError(signal);
      return false;
    }
  }

  async resolveBaseURL(signal) {
    checkAbort(signal);
    if (this.cachedBaseURL) return this.cachedBaseURL;
    for (const candidate of this.candidates()) {
      checkAbort(signal);
      if (await this.probeBase(candidate, signal)) {
        this.cachedBaseURL = trimSlash(candidate);
        return this.cachedBaseURL;
      }
    }
    return null;
  }

  // 包内运行时还没有配置时，补一份能开 HTTP 服务的最小配置
  async ensureBundledSettings() {
    if (!existsSync(BUNDLED_DATA)) return;
    const file = join(BUNDLED_DATA, ".settings");
    if (!existsSync(file)) await writeFile(file, MINIMAL_SETTINGS, "utf8").catch(() => {});
    await this.clearStaleLock();
  }

  // 上次异常退出会留下单实例标记，Umi-OCR 看到它会转发参数而不真正启动
  async clearStaleLock() {
    const file = join(BUNDLED_DATA, ".pre_settings");
    if (!existsSync(file)) return;
    try {
      const data = JSON.parse(await readFile(file, "utf8"));
      const pid = Number(data?.last_pid ?? -1);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return;
        } catch {}
      }
    } catch {}
    await rm(file, { force: true }).catch(() => {});
  }

  async startHidden() {
    const exe = this.exePath();
    if (!exe) throw new Error("包内缺少 umi-ocr/Umi-OCR.exe，请重新安装插件，或用 umiOcrPath 指定可执行文件");
    await this.ensureBundledSettings();
    const child = spawn(exe, ["--hide"], { detached: true, stdio: "ignore" });
    child.unref();
  }

  async startAndWait(signal) {
    checkAbort(signal);
    await this.startHidden();
    const deadline = Date.now() + (Number(this.config().startTimeoutMs) || 40000);
    while (Date.now() < deadline) {
      checkAbort(signal);
      await sleep(500, signal);
      const base = await this.resolveBaseURL(signal);
      if (base) return base;
    }
    throw new Error("启动 Umi-OCR 超时，请确认 HTTP 服务已开启（全局设置 → 服务器）");
  }

  async ensureServer(signal) {
    checkAbort(signal);
    const base = await this.resolveBaseURL(signal);
    if (base) return base;
    if (this.config().autoStart === false) {
      throw new Error("Umi-OCR 没有运行，且插件配置 autoStart=false");
    }
    return this.startAndWait(signal);
  }

  imageOptions(overrides) {
    const cfg = this.config();
    const opts = {
      "ocr.language": String(overrides?.language ?? cfg.language ?? "简体中文"),
      "ocr.maxSideLen": Number(overrides?.maxSideLen ?? cfg.maxSideLen ?? 1024),
      "ocr.angle": Boolean(overrides?.angle ?? cfg.angle ?? false),
      "tbpu.parser": String(overrides?.parser ?? cfg.parser ?? "multi_para"),
      "data.format": "dict",
    };
    const area = overrides?.ignoreArea;
    if (Array.isArray(area) && area.length === 2) opts["tbpu.ignoreArea"] = area;
    return opts;
  }

  docOptions(overrides) {
    const cfg = this.config();
    const opts = {
      "ocr.language": String(overrides?.language ?? cfg.language ?? "简体中文"),
      "ocr.maxSideLen": Number(overrides?.maxSideLen ?? cfg.maxSideLen ?? 1024),
      "ocr.angle": Boolean(overrides?.angle ?? cfg.angle ?? false),
      "tbpu.parser": String(overrides?.parser ?? cfg.parser ?? "multi_para"),
      "doc.extractionMode": String(overrides?.extractionMode ?? "mixed"),
      pageRangeStart: Number(overrides?.pageRangeStart ?? 1),
      pageRangeEnd: Number(overrides?.pageRangeEnd ?? -1),
      pageList: Array.isArray(overrides?.pageList) ? overrides.pageList.map(Number) : [],
    };
    if (overrides?.password) opts.password = String(overrides.password);
    return opts;
  }

  async ocrBuffer(buffer, overrides, signal) {
    const base = await this.ensureServer(signal);
    const payload = await this.postJSON(
      base + "/api/ocr",
      { base64: buffer.toString("base64"), options: this.imageOptions(overrides) },
      undefined,
      signal,
    );
    return parseOcrPayload(payload);
  }

  async ocrFile(filePath, overrides, signal) {
    checkAbort(signal);
    return this.ocrBuffer(await readFile(filePath, signal ? { signal } : undefined), overrides, signal);
  }

  // 文档识别：上传 → 轮询 → 拿逐页结果
  async docOcr(filePath, overrides, signal) {
    checkAbort(signal);
    const base = await this.ensureServer(signal);
    const form = new FormData();
    form.set("file", new Blob([await readFile(filePath, signal ? { signal } : undefined)]), basename(filePath));
    form.set("json", JSON.stringify(this.docOptions(overrides)));
    const uploadRes = await this.request(base + "/api/doc/upload", { method: "POST", body: form }, undefined, signal);
    const upload = await uploadRes.json();
    if (upload.code !== 100) throw new Error("上传文档失败：" + (upload.data ?? upload.code));
    const id = String(upload.data);
    const deadline = Date.now() + this.timeoutMs();
    let last = null;
    while (Date.now() < deadline) {
      checkAbort(signal);
      last = await this.postJSON(
        base + "/api/doc/result",
        { id, is_data: true, format: "dict", is_unread: false },
        undefined,
        signal,
      );
      if (!last || last.code !== 100) break;
      if (last.is_done) break;
      await sleep(500, signal);
    }
    if (!last || last.code !== 100) throw new Error("文档任务失败：" + (last?.data ?? "未知错误"));
    if (!last.is_done) throw new Error("文档识别超时（" + this.timeoutMs() + "ms）");
    if (last.state !== "success") throw new Error("文档识别失败：" + (last.message ?? last.state));
    return {
      id,
      baseURL: base,
      pages: parseDocPages(last.data),
      processed: Number(last.processed_count ?? 0),
      total: Number(last.pages_count ?? 0),
    };
  }

  // 让 Umi-OCR 生成导出文件，返回可下载的 URL 列表
  async downloadDoc(id, fileTypes, baseURL, signal) {
    const base = baseURL ?? (await this.ensureServer(signal));
    const payload = await this.postJSON(
      base + "/api/doc/download",
      { id, file_types: fileTypes, ignore_blank: true },
      undefined,
      signal,
    );
    if (payload.code !== 100) throw new Error("导出失败：" + (payload.data ?? payload.code));
    const entries = [];
    const raw = payload.data;
    const push = (url, name) => {
      if (!url) return;
      const absolute = String(url).startsWith("http") ? String(url) : base + String(url);
      entries.push({ url: absolute, name: name ?? basename(new URL(absolute).pathname) });
    };
    if (typeof raw === "string") push(raw, payload.name);
    else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string") push(item);
        else if (item && typeof item === "object") push(item.url ?? item.path ?? item.download, item.name);
      }
    } else if (raw && typeof raw === "object") push(raw.url ?? raw.path, raw.name);
    return entries;
  }

  async qrRead(buffer, signal) {
    const base = await this.ensureServer(signal);
    return this.postJSON(base + "/api/qrcode", { base64: buffer.toString("base64") }, undefined, signal);
  }

  async qrCreate(text, options, signal) {
    const base = await this.ensureServer(signal);
    return this.postJSON(base + "/api/qrcode", { text: String(text), options: options ?? {} }, undefined, signal);
  }

  async options(kind, signal) {
    const base = await this.ensureServer(signal);
    const path = kind === "doc" ? "/api/doc/get_options" : "/api/ocr/get_options";
    const response = await this.request(base + path, { method: "GET" }, undefined, signal);
    return response.json();
  }

  // 命令行模式：Umi-OCR --path <图片> --output <txt>
  async cliOcr(filePath, signal) {
    checkAbort(signal);
    const exe = this.exePath();
    if (!exe) throw new Error("包内缺少 umi-ocr/Umi-OCR.exe，无法使用命令行模式");
    // 必须先有实例在跑：命令行参数会转发给已运行的实例执行，输出文件按绝对路径写回。
    // 这里顺带避免拉起可见主窗口；注意不能同时带 --hide，Umi-OCR 会优先执行窗口控制而跳过 OCR。
    try {
      await this.ensureServer(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    const dir = await mkdtemp(join(tmpdir(), "dsh-umi-ocr-"));
    const out = join(dir, "out.txt");
    try {
      const child = spawn(exe, ["--path", String(filePath), "--output", out], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      const deadline = Date.now() + this.timeoutMs();
      let lastSize = -1;
      while (Date.now() < deadline) {
        await sleep(400, signal);
        if (!existsSync(out)) continue;
        const raw = await readFile(out, "utf8");
        if (raw.length > 0 && raw.length === lastSize) {
          return { text: raw.replace(/\r\n/gu, "\n"), lines: [] };
        }
        lastSize = raw.length;
      }
      throw new Error("命令行 OCR 超时（" + this.timeoutMs() + "ms）");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async runImage(filePath, overrides, signal) {
    checkAbort(signal);
    const mode = String(this.config().mode ?? "auto");
    if (mode === "cli") {
      this.lastMode = "cli";
      return this.cliOcr(filePath, signal);
    }
    try {
      const result = await this.ocrFile(filePath, overrides, signal);
      this.lastMode = "http";
      return result;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (mode === "http") throw error;
      this.lastMode = "cli";
      return this.cliOcr(filePath, signal);
    }
  }

  async quit() {
    const exe = this.exePath();
    if (!exe) return false;
    const child = spawn(exe, ["--quit"], { detached: true, stdio: "ignore" });
    child.unref();
    this.cachedBaseURL = null;
    await sleep(800);
    return true;
  }
}
