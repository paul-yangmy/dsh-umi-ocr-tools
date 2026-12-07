import assert from "node:assert/strict";

import { createTools } from "../lib/tools.js";
import {
  DOC_EXTENSIONS,
  EXPORT_FORMATS,
  normalizeBox,
  pageTextOf,
  parseDocPages,
  parseOcrPayload,
} from "../lib/umi-ocr-client.js";

// 1. 工具契约
const tools = createTools({ client: {}, getConfig: () => ({}) });
const names = tools.map((tool) => tool.name).sort();
assert.deepEqual(names, ["ocr_batch", "ocr_image", "ocr_options", "ocr_pdf", "ocr_qrcode", "ocr_server"], "工具集合");
for (const tool of tools) {
  assert.equal(typeof tool.name, "string");
  assert.ok(tool.description.length > 10, tool.name + " 缺少描述");
  assert.equal(tool.parameters.type, "object");
  assert.equal(typeof tool.execute, "function");
  assert.equal(typeof tool.output.render, "function");
  assert.equal(tool.output.schema.type, "object");
  assert.deepEqual(tool.output.schema.required, ["ok"]);
}

// 2. box 归一化
assert.deepEqual(normalizeBox([[10, 20], [90, 20], [90, 60], [10, 60]]), { x1: 10, y1: 20, x2: 90, y2: 60 });
assert.deepEqual(normalizeBox([1, 2, 3, 4]), { x1: 1, y1: 2, x2: 3, y2: 4 });
assert.deepEqual(normalizeBox(null), { x1: 0, y1: 0, x2: 0, y2: 0 });

// 3. /api/ocr 返回解析
const parsed = parseOcrPayload({
  code: 100,
  data: [{ text: "你好", score: 0.9, box: [[0, 0], [10, 0], [10, 10], [0, 10]], end: "\n" }],
});
assert.equal(parsed.text, "你好\n");
assert.equal(parsed.lines.length, 1);
assert.equal(parsed.lines[0].box.x2, 10);
assert.deepEqual(parseOcrPayload({ code: 101, data: "" }), { text: "", lines: [] });
assert.throws(() => parseOcrPayload({ code: 200, data: "boom" }), /boom/u);

// 4. 文档逐页解析
const pages = parseDocPages([
  { code: 100, data: [{ text: "第一页" }] },
  { code: 100, data: [{ text: "第二页" }] },
]);
assert.equal(pages.length, 2);
assert.equal(pageTextOf(pages), "=== 第 1 页 ===\n第一页\n=== 第 2 页 ===\n第二页");
assert.equal(pageTextOf([{ page: 1, text: "单页" }]), "单页");

// 5. 常量与格式
assert.ok(DOC_EXTENSIONS.includes(".pdf"));
assert.ok(EXPORT_FORMATS.includes("pdfLayered"));

// 6. 插件入口（需要 @deepseek-ai/schemastery）
try {
  const mod = await import("../lib/index.js");
  assert.equal(mod.name, "dsh-umi-ocr-tools");
  assert.equal(typeof mod.apply, "function");
  assert.ok(mod.Config);
  console.log("OK: 工具契约、解析逻辑、插件入口全部通过");
} catch (error) {
  if (String(error?.code ?? "").includes("ERR_MODULE_NOT_FOUND")) {
    console.log("OK: 工具与解析逻辑通过；入口加载跳过（缺少 @deepseek-ai/schemastery）");
  } else {
    throw error;
  }
}
