import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve as resolveNative } from "node:path";

import {
  DOC_EXTENSIONS,
  EXPORT_FORMATS,
  EXTRACT_MODES,
  IMAGE_EXTENSIONS,
  PARSER_MODES,
  normalizeBox,
  pageTextOf,
} from "./umi-ocr-client.js";

// DSH 0.4 用 workingDirectory 服务返回会话当前生效的目录；没有服务时退回会话头或进程目录，方便单测。
async function cwdOf(exec, workingDirectory) {
  const agent = exec?.agent;
  if (workingDirectory && agent) {
    if (typeof workingDirectory.ensure === "function") return await workingDirectory.ensure(agent, exec?.signal);
    if (typeof workingDirectory.get === "function") return workingDirectory.get(agent.session);
  }
  return agent?.session?.header?.cwd ?? process.cwd();
}

function resolveFile(cwd, value) {
  return resolveNative(cwd, String(value ?? ""));
}

function textOutput(text) {
  return [{ type: "text", text: String(text ?? "") }];
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function fail(message) {
  return { ok: false, error: message };
}

function failFor(error, exec) {
  if (exec?.signal?.aborted) return fail("OCR 已取消");
  return fail(errorText(error));
}

function outputSchema(properties) {
  return {
    type: "object",
    additionalProperties: false,
    properties: { ok: { type: "boolean" }, ...properties },
    required: ["ok"],
  };
}

function exportAsSchema(description) {
  return {
    description,
    oneOf: [
      { type: "string", enum: EXPORT_FORMATS },
      { type: "array", items: { type: "string", enum: EXPORT_FORMATS } },
    ],
  };
}

async function artifactDir(cwd, config) {
  const dir = resolveNative(cwd, String(config.artifactDir ?? ".dsh-umi-ocr/artifacts"));
  await mkdir(dir, { recursive: true });
  return dir;
}

function kindOf(file) {
  const ext = extname(file).toLowerCase();
  if (DOC_EXTENSIONS.includes(ext)) return "doc";
  if (IMAGE_EXTENSIONS.includes(ext)) return "image";
  return "";
}

function normalizeFormats(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  const formats = list.map((item) => String(item)).filter((item) => EXPORT_FORMATS.includes(item));
  return [...new Set(formats)];
}

async function expandPaths(cwd, inputs, options) {
  const limit = Number(options?.limit) || 50;
  const recursive = options?.recursive !== false;
  const files = [];
  const accept = (file) => {
    if (kindOf(file)) files.push(file);
  };
  const walk = async (target) => {
    if (files.length >= limit) return;
    let info = null;
    try {
      info = await stat(target);
    } catch {
      return;
    }
    if (info.isFile()) {
      accept(target);
      return;
    }
    if (!info.isDirectory() || !recursive) return;
    const entries = await readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= limit) break;
      if (entry.isDirectory()) await walk(join(target, entry.name));
      else accept(join(target, entry.name));
    }
  };
  for (const raw of Array.isArray(inputs) ? inputs : [inputs]) {
    await walk(resolveFile(cwd, raw));
    if (files.length >= limit) break;
  }
  return files;
}

async function saveExports(client, outputDir, doc, formats, signal) {
  if (formats.length === 0) return [];
  const entries = await client.downloadDoc(doc.id, formats, doc.baseURL, signal);
  const saved = [];
  for (const entry of entries) {
    const timeout = AbortSignal.timeout(client.timeoutMs());
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const response = await fetch(entry.url, { signal: requestSignal });
    if (!response.ok) throw new Error("下载导出文件失败：" + response.status);
    const buffer = Buffer.from(await response.arrayBuffer());
    const name = String(entry.name ?? "export").replace(/[\\/:*?"<>|]/gu, "_");
    const target = join(outputDir, name);
    await writeFile(target, buffer);
    saved.push({ name, path: target, bytes: buffer.length });
  }
  return saved;
}

function simplifyOptions(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!value || typeof value !== "object") {
      if (value !== undefined) out[key] = value;
      continue;
    }
    const entry = { title: typeof value.title === "string" ? value.title : key };
    if (Object.hasOwn(value, "default") && value.default !== undefined) entry.default = value.default;
    if (Array.isArray(value.optionsList)) entry.options = value.optionsList.map((item) => String(item[0]));
    out[key] = entry;
  }
  return out;
}

function normalizeCodes(data) {
  const codes = [];
  const push = (value) => {
    if (typeof value === "string") {
      if (value) codes.push({ text: value, type: "" });
      return;
    }
    if (!value || typeof value !== "object") return;
    const text = value.text ?? value.data ?? value.content ?? "";
    if (text) codes.push({ text: String(text), type: String(value.type ?? "") });
  };
  if (Array.isArray(data)) data.forEach(push);
  else push(data);
  return codes;
}

export function createTools({ client, getConfig, workingDirectory }) {
  const tools = [];

  tools.push({
    name: "ocr_server",
    description:
      "查看本地 Umi-OCR 是否在运行，或启动/停止它。其他 ocr_* 工具会自动拉起 Umi-OCR，一般不需要手动调用这个工具。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["status", "start", "stop", "restart"],
          description: "status 只查询；start 启动服务并等待就绪；stop 退出 Umi-OCR；restart 先退出再启动。",
        },
      },
    },
    output: {
      schema: outputSchema({
        running: { type: "boolean" },
        baseURL: { type: "string" },
        exePath: { type: "string" },
        mode: { type: "string" },
        error: { type: "string" },
      }),
      render: (_args, value) =>
        textOutput(value.ok ? "Umi-OCR 服务正常：" + (value.baseURL ?? "") : String(value.error ?? "Umi-OCR 不可用")),
    },
    async execute(args, exec) {
      try {
        const action = String(args?.action ?? "status");
        if (action === "stop") {
          const ok = await client.quit();
          if (!ok) return { ok: false, running: false, error: "包内缺少 umi-ocr/Umi-OCR.exe，无法停止" };
          return { ok: true, running: false };
        }
        if (action === "restart") await client.quit();
        if (action === "restart" || action === "start") await client.startAndWait(exec?.signal);
        const baseURL = await client.resolveBaseURL(exec?.signal);
        const value = {
          ok: Boolean(baseURL),
          running: Boolean(baseURL),
          baseURL: baseURL ?? "",
          exePath: client.exePath(),
          mode: String(getConfig().mode ?? "auto"),
        };
        if (!baseURL) value.error = "Umi-OCR HTTP 服务不可用，请确认已开启服务器功能";
        return value;
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  tools.push({
    name: "ocr_image",
    description:
      "用本地 Umi-OCR 识别一张图片里的文字，返回全文以及每一行的坐标和置信度。截图、扫描页、表格图片、验证码都适用。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "图片路径，相对于当前工作区" },
        language: { type: "string", description: "识别语言/模型，例如 简体中文、English" },
        maxSideLen: { type: "number", description: "图像边长限制，默认 1024，越大越准也越慢" },
        angle: { type: "boolean", description: "是否自动纠正倾斜" },
        parser: { type: "string", enum: PARSER_MODES, description: "排版解析方案，默认 multi_para" },
        ignoreArea: {
          type: "array",
          description: "忽略区域，[[左上x,左上y],[右下x,右下y]]",
          items: { type: "array", items: { type: "number" } },
        },
      },
      required: ["path"],
    },
    output: {
      schema: outputSchema({
        text: { type: "string" },
        lineCount: { type: "number" },
        lines: { type: "array", items: { type: "object" } },
        mode: { type: "string" },
        error: { type: "string" },
      }),
      render: (_args, value) => textOutput(value.ok ? value.text || "(未识别到文字)" : String(value.error)),
    },
    async execute(args, exec) {
      try {
        const cwd = await cwdOf(exec, workingDirectory);
        const file = resolveFile(cwd, args?.path);
        if (!existsSync(file)) return fail("文件不存在：" + String(args?.path));
        if (kindOf(file) !== "image") return fail("不是 Umi-OCR 支持的图片格式：" + file);
        const result = await client.runImage(file, args, exec?.signal);
        return {
          ok: true,
          text: result.text,
          lineCount: result.lines.length,
          lines: result.lines,
          mode: client.lastMode,
        };
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  tools.push({
    name: "ocr_pdf",
    description:
      "识别 PDF 里的文字并逐页返回，也支持 xps/epub/mobi/fb2/cbz。扫描件、图片型 PDF 必须用它取文本，不要凭印象猜内容。可以指定页范围、文档密码、内容提取模式，并可导出 txt/jsonl/csv 或双层可搜索 PDF。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "文档路径，相对于当前工作区" },
        pageRangeStart: { type: "number", description: "起始页，从 1 开始，默认 1" },
        pageRangeEnd: { type: "number", description: "结束页，-1 表示最后一页，默认 -1" },
        pageList: { type: "array", items: { type: "number" }, description: "只识别这些页，例如 [1,2,5]，优先于页范围" },
        password: { type: "string", description: "加密文档的密码" },
        language: { type: "string", description: "识别语言/模型" },
        extractionMode: {
          type: "string",
          enum: EXTRACT_MODES,
          description: "页内既有图又有文本时怎么处理：mixed 混合、fullPage 整页强 OCR、imageOnly 只 OCR 图片、textOnly 只取原有文本",
        },
        exportAs: exportAsSchema("导出格式：txt、txtPlain、jsonl、csv、pdfLayered（双层可搜索 PDF）、pdfOneLayer"),
        outputDir: { type: "string", description: "导出目录，默认 .dsh-umi-ocr/artifacts" },
      },
      required: ["path"],
    },
    output: {
      schema: outputSchema({
        pageCount: { type: "number" },
        pages: { type: "array", items: { type: "object" } },
        text: { type: "string" },
        exports: { type: "array", items: { type: "object" } },
        error: { type: "string" },
      }),
      render: (_args, value) =>
        textOutput(value.ok ? (value.text || "(未识别到文字)") + exportNote(value.exports) : String(value.error)),
    },
    async execute(args, exec) {
      try {
        const cwd = await cwdOf(exec, workingDirectory);
        const file = resolveFile(cwd, args?.path);
        if (!existsSync(file)) return fail("文件不存在：" + String(args?.path));
        if (kindOf(file) !== "doc") return fail("不是 Umi-OCR 文档识别支持的格式：" + file);
        const doc = await client.docOcr(file, args, exec?.signal);
        const formats = normalizeFormats(args?.exportAs);
        const outDir = args?.outputDir ? resolveFile(cwd, args.outputDir) : await artifactDir(cwd, getConfig());
        const exports = await saveExports(client, outDir, doc, formats, exec?.signal);
        return { ok: true, pageCount: doc.pages.length, pages: doc.pages, text: pageTextOf(doc.pages), exports };
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  tools.push({
    name: "ocr_batch",
    description:
      "批量识别图片和文档：可以传多个文件，也可以直接传文件夹（自动收集 png/jpg/pdf/epub 等）。返回每个文件的文字和合并后的全文，适合整理扫描资料、批量转写。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "文件或文件夹路径列表，相对于当前工作区",
        },
        recursive: { type: "boolean", description: "文件夹是否递归，默认 true" },
        language: { type: "string", description: "识别语言/模型" },
        extractionMode: { type: "string", enum: EXTRACT_MODES, description: "文档的内容提取模式" },
        exportAs: exportAsSchema("对文档导出：txt、txtPlain、jsonl、csv、pdfLayered、pdfOneLayer"),
        outputDir: { type: "string", description: "导出目录，默认 .dsh-umi-ocr/artifacts" },
      },
      required: ["paths"],
    },
    output: {
      schema: outputSchema({
        fileCount: { type: "number" },
        results: { type: "array", items: { type: "object" } },
        text: { type: "string" },
        exports: { type: "array", items: { type: "object" } },
        error: { type: "string" },
      }),
      render: (_args, value) => textOutput(value.ok ? value.text : String(value.error)),
    },
    async execute(args, exec) {
      try {
        const config = getConfig();
        const cwd = await cwdOf(exec, workingDirectory);
        const files = await expandPaths(cwd, args?.paths ?? [], {
          recursive: args?.recursive !== false,
          limit: Math.max(1, Number(config.maxBatchFiles) || 50),
        });
        if (files.length === 0) return fail("没有找到可识别的图片或文档");
        const formats = normalizeFormats(args?.exportAs);
        const outDir = args?.outputDir ? resolveFile(cwd, args.outputDir) : await artifactDir(cwd, config);
        const results = [];
        const exports = [];
        for (const file of files) {
          if (exec?.signal?.aborted) return fail("OCR 已取消");
          const kind = kindOf(file);
          try {
            if (kind === "doc") {
              const doc = await client.docOcr(file, args, exec?.signal);
              results.push({ file, kind, ok: true, pageCount: doc.pages.length, text: pageTextOf(doc.pages) });
              exports.push(...(await saveExports(client, outDir, doc, formats, exec?.signal)));
            } else {
              const ocr = await client.runImage(file, args, exec?.signal);
              results.push({ file, kind, ok: true, pageCount: 1, text: ocr.text });
            }
          } catch (error) {
            if (exec?.signal?.aborted) return fail("OCR 已取消");
            results.push({ file, kind, ok: false, pageCount: 0, text: "", error: errorText(error) });
          }
        }
        const text = results
          .map((item) => "## " + item.file + "\n" + (item.ok ? item.text : "[失败] " + item.error))
          .join("\n\n");
        return { ok: true, fileCount: results.length, results, text, exports };
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  tools.push({
    name: "ocr_qrcode",
    description: "识别图片里的二维码/条码，或者把一段文本生成二维码图片。走 Umi-OCR 自带的二维码能力。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["read", "create"], description: "read 识别图片里的码；create 把文本生成二维码" },
        path: { type: "string", description: "action=read 时的图片路径" },
        text: { type: "string", description: "action=create 时的文本内容" },
        format: { type: "string", description: "码类型，默认 QRCode，也支持 BarCode 等" },
        width: { type: "number", description: "生成图片宽度，0 为自动" },
        height: { type: "number", description: "生成图片高度，0 为自动" },
      },
    },
    output: {
      schema: outputSchema({
        path: { type: "string" },
        codes: { type: "array", items: { type: "object" } },
        message: { type: "string" },
        error: { type: "string" },
      }),
      render: (_args, value) =>
        textOutput(
          value.ok
            ? value.codes && value.codes.length > 0
              ? value.codes.map((item) => item.text).join("\n")
              : value.message ?? ""
            : String(value.error),
        ),
    },
    async execute(args, exec) {
      try {
        const cwd = await cwdOf(exec, workingDirectory);
        const action = String(args?.action ?? "read");
        if (action === "create") {
          if (!args?.text) return fail("action=create 需要提供 text");
          const payload = await client.qrCreate(
            args.text,
            { format: args.format ?? "QRCode", w: Number(args.width ?? 0), h: Number(args.height ?? 0) },
            exec?.signal,
          );
          if (!payload || payload.code !== 100) return fail("生成二维码失败：" + (payload?.data ?? "未知错误"));
          const dir = await artifactDir(cwd, getConfig());
          const file = join(dir, "qrcode-" + Date.now().toString(36) + ".jpg");
          await writeFile(file, Buffer.from(String(payload.data), "base64"), exec?.signal ? { signal: exec.signal } : undefined);
          return { ok: true, path: file, codes: [], message: "二维码已生成：" + file };
        }
        const file = resolveFile(cwd, args?.path);
        if (!existsSync(file)) return fail("文件不存在：" + String(args?.path));
        const payload = await client.qrRead(await readFile(file, exec?.signal ? { signal: exec.signal } : undefined), exec?.signal);
        if (!payload || payload.code !== 100) return fail("识别二维码失败：" + (payload?.data ?? "未知错误"));
        const codes = normalizeCodes(payload.data);
        return { ok: true, path: file, codes, message: codes.length > 0 ? "识别到 " + codes.length + " 个码" : "没有识别到二维码" };
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  tools.push({
    name: "ocr_options",
    description:
      "查看 Umi-OCR 当前可用的识别语言/模型，以及全部 OCR 与文档识别参数（页范围、内容提取模式、排版解析、忽略区域）。需要挑参数或换语言时先看它。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["ocr", "doc", "all"], description: "ocr 图片参数、doc 文档参数、all 全部，默认 all" },
      },
    },
    output: {
      schema: outputSchema({
        ocr: { type: "object" },
        doc: { type: "object" },
        error: { type: "string" },
      }),
      render: (_args, value) =>
        textOutput(value.ok ? JSON.stringify({ ocr: value.ocr, doc: value.doc }, null, 2) : String(value.error)),
    },
    async execute(args, exec) {
      try {
        const kind = String(args?.kind ?? "all");
        const result = { ok: true };
        if (kind !== "doc") result.ocr = simplifyOptions(await client.options("ocr", exec?.signal));
        if (kind !== "ocr") result.doc = simplifyOptions(await client.options("doc", exec?.signal));
        return result;
      } catch (error) {
        return failFor(error, exec);
      }
    },
  });

  return tools;
}

function exportNote(exports) {
  if (!Array.isArray(exports) || exports.length === 0) return "";
  return "\n\n导出文件：\n" + exports.map((item) => item.path).join("\n");
}

export { normalizeBox };
