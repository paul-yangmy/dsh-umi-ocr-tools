import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createTools } from "../lib/tools.js";

// 找一个已安装的 DSH 包来跑真实工具管线；也可用 DSH_PACKAGE_DIR 指定。
function findDshDir() {
  if (process.env.DSH_PACKAGE_DIR) return process.env.DSH_PACKAGE_DIR;
  try {
    const root = execSync("npm root -g", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return join(root, "@deepseek-ai", "dsh");
  } catch {
    return "";
  }
}

const dshDir = findDshDir();
const mods = dshDir ? join(dshDir, "node_modules", "@deepseek-ai") : "";
if (!dshDir || !existsSync(join(mods, "dsh-tools", "lib", "index.js"))) {
  console.log("SKIP: 找不到 DSH 安装，设置 DSH_PACKAGE_DIR 指向 @deepseek-ai/dsh 后再跑");
  process.exit(0);
}

const fileUrl = (rel) => pathToFileURL(join(mods, rel)).href;
const { Context } = await import(fileUrl("cordis/lib/index.js"));
const { default: SystemPrompt } = await import(fileUrl("dsh-system-prompt/lib/index.js"));
const { default: ToolsService, assertSupportedJsonSchema } = await import(fileUrl("dsh-tools/lib/index.js"));
const Native = await import(fileUrl("dsh-tool-registry-native/lib/index.js"));
const { version: dshVersion } = JSON.parse(await readFile(join(dshDir, "package.json"), "utf8"));

const workDir = await mkdtemp(join(tmpdir(), "dsh-umi-ocr-dsh04-"));
await writeFile(join(workDir, "sample.png"), "fake image");
await writeFile(join(workDir, "broken.png"), "fake image");
await writeFile(join(workDir, "scan.pdf"), "fake pdf");
await mkdir(join(workDir, "sub"), { recursive: true });
await writeFile(join(workDir, "sub", "nested.png"), "fake image");

// 本地导出下载服务：ocr_pdf 的导出会真正走 fetch 下载
let exportRequests = 0;
const exportServer = createServer((req, res) => {
  exportRequests += 1;
  if (req.url === "/export/result.txt") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("导出的文本");
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => exportServer.listen(0, "127.0.0.1", resolve));
const exportPort = exportServer.address().port;
const exportUrl = "http://127.0.0.1:" + exportPort + "/export/result.txt";

let serverRunning = true;
let quitOk = true;
let lastRunSignal = null;
let lastDocSignal = null;
const baseURL = "http://127.0.0.1:1224";
const imageResult = {
  text: "识别结果\n第二行",
  lines: [{ text: "识别结果", score: 0.98, box: { x1: 0, y1: 0, x2: 10, y2: 10 } }],
};
const docResult = {
  id: "doc-1",
  baseURL,
  processed: 2,
  total: 2,
  pages: [
    { page: 1, text: "第一页", lines: [{ text: "第一页", score: 0.95, box: { x1: 1, y1: 2, x2: 3, y2: 4 } }] },
    { page: 2, text: "第二页", lines: [] },
  ],
};
const fakeClient = {
  lastMode: "http",
  exePath: () => "C:/fake/umi-ocr/Umi-OCR.exe",
  timeoutMs: () => 5000,
  async quit() {
    serverRunning = false;
    return quitOk;
  },
  async startAndWait() {
    serverRunning = true;
    return baseURL;
  },
  async resolveBaseURL() {
    return serverRunning ? baseURL : null;
  },
  async runImage(filePath, overrides, signal) {
    lastRunSignal = signal;
    if (filePath.includes("broken")) throw new Error("模拟识别失败");
    return imageResult;
  },
  async docOcr(filePath, overrides, signal) {
    lastDocSignal = signal;
    return docResult;
  },
  async downloadDoc(id, formats, docBase, signal) {
    assert.equal(id, "doc-1");
    assert.equal(docBase, baseURL);
    assert.deepEqual(formats, ["txt"]);
    assert.equal(signal, lastDocSignal);
    return [{ url: exportUrl, name: "result.txt" }];
  },
  async qrCreate(text, options) {
    assert.equal(text, "dsh-umi-ocr-tools");
    assert.equal(options.format, "QRCode");
    return { code: 100, data: Buffer.from("fake-jpeg-bytes").toString("base64") };
  },
  async qrRead(buffer) {
    assert.equal(buffer.toString("utf8"), "fake-jpeg-bytes");
    return { code: 100, data: [{ text: "dsh-umi-ocr-tools", type: "QRCode" }] };
  },
  async options(kind) {
    if (kind === "doc") {
      return { "doc.extractionMode": { title: "内容提取模式", default: "mixed", optionsList: [["mixed", "混合"], ["fullPage", "整页"]] } };
    }
    return {
      "ocr.language": { title: "语言/模型库", default: "简体中文", optionsList: [["简体中文", "简体中文"], ["English", "English"]] },
      "ocr.noDefault": { title: "没有默认值", optionsList: [] },
    };
  },
};

const config = {
  mode: "http",
  autoStart: false,
  timeoutMs: 5000,
  language: "简体中文",
  maxSideLen: 1024,
  angle: false,
  parser: "multi_para",
  artifactDir: ".dsh-umi-ocr/artifacts",
  maxBatchFiles: 20,
};

let ensureCalls = 0;
let ensureSignal = null;
const fakeAgent = { id: "fake-agent" };
const ctx = new Context();
ctx.provide("sessionProjections", { register: async () => () => {} });
ctx.provide("workingDirectory", {
  async ensure(agent, signal) {
    assert.equal(agent, fakeAgent);
    ensureCalls += 1;
    ensureSignal = signal;
    return workDir;
  },
});
await ctx.plugin(SystemPrompt, {});
await ctx.plugin(ToolsService);
await ctx.plugin(Native);
assert.equal(ctx.get("tools").getAll().length, 0, "测试开始时不应已有工具");

const tools = createTools({ client: fakeClient, getConfig: () => config, workingDirectory: ctx.get("workingDirectory") });
for (const tool of tools) {
  assertSupportedJsonSchema(tool.parameters);
  assertSupportedJsonSchema(tool.output.schema);
  ctx.get("tools").register(tool);
}
assert.deepEqual(
  ctx.get("tools").getAll().map((tool) => tool.name).sort(),
  ["ocr_batch", "ocr_image", "ocr_options", "ocr_pdf", "ocr_qrcode", "ocr_server"],
);

let callSeq = 0;
async function call(name, args = {}, signal = new AbortController().signal) {
  const batch = await ctx.get("tools").execute({
    calls: [{ type: "tool-call", id: "call-" + ++callSeq, name, arguments: JSON.stringify(args) }],
    signal,
    agent: fakeAgent,
  });
  return batch.results[0].result;
}

function expectPipelineError(result, name) {
  assert.equal(result.isError, true, name + " 应该通过 DSH 0.4 的输出校验");
  const message = result.error?.message ?? JSON.stringify(result.content);
  assert.fail(name + " 被 DSH 管线拒绝：" + message);
}

function expectOk(result, name) {
  if (result.isError) expectPipelineError(result, name);
  assert.equal(result.value.ok, true, name + ": " + JSON.stringify(result.value));
  assert.ok(Array.isArray(result.content) && result.content.length > 0 && result.content[0].type === "text", name + " 缺少渲染文本");
  return result.value;
}

function expectToolFailure(result, name) {
  if (result.isError) expectPipelineError(result, name);
  assert.equal(result.value.ok, false, name + " 应该是工具级失败");
  assert.equal(typeof result.value.error, "string");
  assert.ok(result.value.error.length > 0);
  assert.ok(result.content[0].text.includes(result.value.error));
}

// 1. 服务状态、停止、启动
let value = expectOk(await call("ocr_server", { action: "status" }), "ocr_server status");
assert.equal(value.running, true);
assert.equal(value.baseURL, baseURL);
assert.equal(value.mode, "http");
assert.equal(Object.hasOwn(value, "error"), false, "成功结果不能带 error: undefined");
value = expectOk(await call("ocr_server", { action: "stop" }), "ocr_server stop");
assert.equal(value.running, false);
value = await call("ocr_server", { action: "status" });
expectToolFailure(value, "ocr_server stopped status");
assert.equal(value.value.running, false);
value = expectOk(await call("ocr_server", { action: "start" }), "ocr_server start");
assert.equal(value.running, true);
quitOk = false;
expectToolFailure(await call("ocr_server", { action: "stop" }), "ocr_server stop missing exe");
quitOk = true;
expectOk(await call("ocr_server", { action: "start" }), "ocr_server start again");

// 2. 图片 OCR：相对路径经 workingDirectory，取消信号透传到客户端
const controller = new AbortController();
value = expectOk(await call("ocr_image", { path: "sample.png" }, controller.signal), "ocr_image");
assert.equal(value.text, imageResult.text);
assert.equal(value.lineCount, 1);
assert.equal(value.mode, "http");
assert.equal(value.lines.length, 1);
assert.ok(ensureCalls >= 1, "应调用 workingDirectory.ensure");
assert.ok(ensureSignal, "应把 exec.signal 传给 workingDirectory.ensure");
assert.ok(lastRunSignal instanceof AbortSignal, "应把取消信号传给客户端");
assert.equal(lastRunSignal.aborted, false);
expectToolFailure(await call("ocr_image", { path: "missing.png" }), "ocr_image missing file");
await writeFile(join(workDir, "not-image.txt"), "x");
expectToolFailure(await call("ocr_image", { path: "not-image.txt" }), "ocr_image wrong extension");

// 3. PDF OCR 与导出下载
value = expectOk(await call("ocr_pdf", { path: "scan.pdf", exportAs: ["txt"] }), "ocr_pdf");
assert.equal(value.pageCount, 2);
assert.equal(value.pages.length, 2);
assert.equal(value.pages[0].page, 1);
assert.ok(value.text.includes("第一页") && value.text.includes("第二页"));
assert.equal(value.exports.length, 1);
assert.equal(value.exports[0].name, "result.txt");
assert.equal(await readFile(value.exports[0].path, "utf8"), "导出的文本");
assert.equal(exportRequests, 1);
assert.ok(lastDocSignal instanceof AbortSignal);
expectToolFailure(await call("ocr_pdf", { path: "missing.pdf" }), "ocr_pdf missing file");

// 4. 批量递归收集，单项失败不拖垮整批
value = expectOk(await call("ocr_batch", { paths: ["."], exportAs: ["txt"] }), "ocr_batch");
assert.equal(value.fileCount, 4);
assert.equal(value.results.length, 4);
assert.equal(value.results.filter((item) => item.ok).length, 3);
assert.equal(value.results.filter((item) => item.ok === false && item.error === "模拟识别失败").length, 1);
assert.ok(value.results.some((item) => item.file.endsWith("nested.png")), "应递归子目录");
assert.ok(value.text.includes("[失败] 模拟识别失败"));
assert.equal(value.exports.length, 1, "批量里的文档也应导出");
assert.equal(value.exports[0].name, "result.txt");
assert.equal(exportRequests, 2);
expectToolFailure(await call("ocr_batch", { paths: ["no-such-dir"] }), "ocr_batch empty");

// 5. 二维码生成与识别
value = expectOk(await call("ocr_qrcode", { action: "create", text: "dsh-umi-ocr-tools" }), "ocr_qrcode create");
assert.equal(value.codes.length, 0);
assert.equal(value.message.startsWith("二维码已生成："), true);
assert.equal(await readFile(value.path, "utf8"), "fake-jpeg-bytes");
value = expectOk(await call("ocr_qrcode", { action: "read", path: value.path }), "ocr_qrcode read");
assert.equal(value.codes.length, 1);
assert.equal(value.codes[0].text, "dsh-umi-ocr-tools");
expectToolFailure(await call("ocr_qrcode", { action: "read", path: "missing.png" }), "ocr_qrcode missing");
expectToolFailure(await call("ocr_qrcode", { action: "create" }), "ocr_qrcode create without text");

// 6. 参数查询：简化后的默认值里不能混入 undefined
value = expectOk(await call("ocr_options", { kind: "all" }), "ocr_options all");
assert.deepEqual(value.ocr["ocr.language"].options, ["简体中文", "English"]);
assert.deepEqual(value.ocr["ocr.noDefault"], { title: "没有默认值", options: [] });
assert.equal(value.doc["doc.extractionMode"].default, "mixed");
value = expectOk(await call("ocr_options", { kind: "ocr" }), "ocr_options ocr");
assert.equal(Object.hasOwn(value, "doc"), false);
value = expectOk(await call("ocr_options", { kind: "doc" }), "ocr_options doc");
assert.equal(Object.hasOwn(value, "ocr"), false);

await new Promise((resolve) => exportServer.close(resolve));
await rm(workDir, { recursive: true, force: true });
console.log("OK: DSH " + dshVersion + " 工具注册、输出校验、工作目录、取消信号透传与全部工具分支通过");
process.exit(0);
