import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UmiOcrClient } from "../lib/umi-ocr-client.js";
import { createTools } from "../lib/tools.js";

const enabled = process.env.UMI_LIVE === "1";
const config = {
  baseURL: process.env.UMI_BASE_URL ?? "",
  umiOcrPath: process.env.UMI_OCR_EXE ?? "",
  mode: "http",
  autoStart: true,
  timeoutMs: 120000,
  language: "简体中文",
  maxSideLen: 1024,
  angle: false,
  parser: "multi_para",
  artifactDir: ".dsh-umi-ocr/artifacts",
  maxBatchFiles: 20,
};

const client = new UmiOcrClient(() => config);
const tools = Object.fromEntries(createTools({ client, getConfig: () => config }).map((t) => [t.name, t]));
const exec = { agent: { session: { header: { cwd: process.cwd() } } } };

if (!enabled) {
  console.log("SKIP: 设置 UMI_LIVE=1 才跑真机测试（需要 Umi-OCR 已启动）");
  process.exit(0);
}

const base = (await client.resolveBaseURL()) ?? (await client.ensureServer().catch(() => ""));
if (!base) {
  console.log("SKIP: Umi-OCR HTTP 服务不可用");
  process.exit(0);
}
console.log("Umi-OCR:", base);
assert.ok(client.exePath().includes("umi-ocr"), "应解析到包内自带的运行时");

const image = "D:/project/dsh-plugin/dsh-umi-ocr-vision/test/ocr-test.png";
assert.ok(existsSync(image), "缺少测试图片");

// 1. 图片 OCR
const imageResult = await tools.ocr_image.execute({ path: image }, exec);
assert.equal(imageResult.ok, true, imageResult.error);
assert.ok(imageResult.text.length > 0, "图片 OCR 无文本");
console.log("image ok:", imageResult.lineCount, "行 |", imageResult.text.replace(/\s+/gu, " ").slice(0, 60));

// 2. 命令行模式
const configCli = { ...config, mode: "cli" };
const cliClient = new UmiOcrClient(() => configCli);
const cliResult = await cliClient.runImage(image, {});
assert.equal(cliClient.lastMode, "cli");
assert.ok(cliResult.text.length > 0, "命令行 OCR 无文本");
console.log("cli ok:", cliResult.text.replace(/\s+/gu, " ").slice(0, 60));

// 3. 二维码 生成 → 识别
const dir = await mkdtemp(join(tmpdir(), "umi-live-"));
try {
  const created = await tools.ocr_qrcode.execute({ action: "create", text: "dsh-umi-ocr-tools" }, exec);
  assert.equal(created.ok, true, created.error);
  const read = await tools.ocr_qrcode.execute({ action: "read", path: created.path }, exec);
  assert.equal(read.ok, true, read.error);
  assert.equal(read.codes[0]?.text, "dsh-umi-ocr-tools");
  console.log("qrcode ok:", read.codes[0].text);
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

// 4. 参数查询
const options = await tools.ocr_options.execute({ kind: "all" }, exec);
assert.equal(options.ok, true, options.error);
assert.ok(options.ocr["ocr.language"].options.includes("简体中文"));
assert.ok(options.doc["doc.extractionMode"].options.includes("mixed"));
console.log("options ok:", options.ocr["ocr.language"].options.join(","));

// 5. PDF（生成临时 PDF 再识别）
const pdfPath = process.env.UMI_TEST_PDF;
if (pdfPath && existsSync(pdfPath)) {
  const pdfResult = await tools.ocr_pdf.execute({ path: pdfPath, exportAs: ["txt"] }, exec);
  assert.equal(pdfResult.ok, true, pdfResult.error);
  assert.ok(pdfResult.pageCount > 0, "PDF 无页");
  assert.ok(pdfResult.text.length > 0, "PDF 无文本");
  assert.ok(pdfResult.exports.length === 1, "PDF 未导出");
  console.log("pdf ok:", pdfResult.pageCount, "页 |", pdfResult.exports[0].path);
} else {
  console.log("SKIP pdf: 未提供 UMI_TEST_PDF");
}

console.log("OK: 真机集成测试通过");
