import z from "@deepseek-ai/schemastery";

import { UmiOcrClient } from "./umi-ocr-client.js";
import { createTools } from "./tools.js";

export const name = "dsh-umi-ocr-tools";
export const inject = ["tools"];

const DEFAULTS = {
  umiOcrPath: "",
  baseURL: "",
  mode: "auto",
  autoStart: true,
  startTimeoutMs: 40000,
  timeoutMs: 300000,
  language: "简体中文",
  maxSideLen: 1024,
  angle: false,
  parser: "multi_para",
  artifactDir: ".dsh-umi-ocr/artifacts",
  maxBatchFiles: 50,
};

export const Config = z.object({
  umiOcrPath: z.string().default(""),
  baseURL: z.string().default(""),
  mode: z.string().default("auto"),
  autoStart: z.boolean().default(true),
  startTimeoutMs: z.number().step(1).min(1000).default(40000),
  timeoutMs: z.number().step(1).min(1000).default(300000),
  language: z.string().default("简体中文"),
  maxSideLen: z.number().step(1).min(64).default(1024),
  angle: z.boolean().default(false),
  parser: z.string().default("multi_para"),
  artifactDir: z.string().default(".dsh-umi-ocr/artifacts"),
  maxBatchFiles: z.number().step(1).min(1).max(500).default(50),
});

export function apply(ctx, config) {
  const resolved = { ...DEFAULTS, ...(config ?? {}) };
  const client = new UmiOcrClient(() => resolved);
  const tools = createTools({ client, getConfig: () => resolved });
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool));
  }
}

export { createTools } from "./tools.js";
