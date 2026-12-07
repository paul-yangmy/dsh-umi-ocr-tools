# dsh-umi-ocr-tools

DSH 的 Umi-OCR 工具插件。需要读截图、扫描件、PDF 的时候，直接调用这里的 `ocr_*` 工具，由本地 [Umi-OCR](https://github.com/hiroi-sora/Umi-OCR) 出文字。

**npm 包内自带 Umi-OCR 2.1.5 运行时**（`umi-ocr/`，约 156 MB），装完插件就能 OCR，不需要另外安装 Umi-OCR。

## 致谢与合规

- OCR 能力来自 [hiroi-sora/Umi-OCR](https://github.com/hiroi-sora/Umi-OCR)，以 MIT 许可证发布，版权归 hiroi-sora 与贡献者。本包附带的是官方 2.1.5 RapidOCR 发行版，代码未做改动，只多放了一份默认配置文件（打开 HTTP 服务，监听 `127.0.0.1:1224`）。
- 完整许可全文在 `umi-ocr/License`；随包分发的 Python、PySide2/Qt、PyMuPDF、RapidOCR-json 等组件的许可证与位置见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 其中 **PyMuPDF 是 AGPL-3.0**。再次分发或对外提供服务前，请自己确认 AGPL 义务，或者改用商业授权。
- 本插件自身以 MIT 发布，见 [LICENSE](LICENSE)。

## 和 dsh-umi-ocr-vision 的区别

| 插件 | 做法 | 适合 |
| --- | --- | --- |
| dsh-umi-ocr-vision | 替换 llm-deepseek 适配器，把聊天里的图片 OCR 后塞进请求 | 想让文本模型"看图聊天" |
| dsh-umi-ocr-tools（本插件） | 只注册工具，不碰模型适配器 | 处理过程中需要主动取文字，尤其是 PDF |

本插件不改内置适配器，装完就能用，不会因为模型层改动而失效。

## 工具

| 工具 | 用途 |
| --- | --- |
| `ocr_pdf` | PDF / XPS / EPUB / MOBI / FB2 / CBZ 逐页 OCR，支持页范围、页列表、文档密码、内容提取模式，可导出 txt、jsonl、csv、双层可搜索 PDF |
| `ocr_image` | 单张图片 OCR，返回全文 + 每行坐标与置信度 |
| `ocr_batch` | 批量文件或整个文件夹（递归），图片和文档混在一起也行 |
| `ocr_qrcode` | 识别图片里的二维码/条码，或把文本生成二维码图片 |
| `ocr_options` | 查看可用识别语言/模型和全部参数（排版解析、忽略区域等） |
| `ocr_server` | 查询 / 启动 / 停止本地 Umi-OCR |

## 用哪份 Umi-OCR

插件按下面的顺序找可执行文件，找到第一个能用的：

1. 配置项 `umiOcrPath` 指定的路径；
2. 环境变量 `UMI_OCR_EXE`；
3. 包内自带的 `umi-ocr/Umi-OCR.exe`；
4. 常见安装位置（`E:/Umi-OCR`、`D:/Umi-OCR`、`C:/Program Files/Umi-OCR`）。

本机已有 Umi-OCR 也能用：把 `umiOcrPath` 指过去即可。HTTP 端口默认探测 `1224`（包内配置就是这个）和 `2169`。

## 两种后端

| 模式 | 实际调用 | 覆盖能力 |
| --- | --- | --- |
| HTTP | `/api/ocr`、`/api/doc/upload`、`/api/doc/result`、`/api/doc/download`、`/api/qrcode` | 图片、文档（含 PDF）、导出、二维码 |
| 命令行 | `Umi-OCR.exe --path <图片> --output <txt>` | 仅单图 OCR |

`mode=auto` 时先用 HTTP，HTTP 不可用再退回命令行。PDF 必须走 HTTP，因为命令行模式只接受单张图片。

命令行模式有两个坑，插件里已经处理：

- 不能和 `--hide` / `--show` / `--quit` 一起用。Umi-OCR 的 `execute()` 先判断窗口控制参数，带了 `--hide` 就只隐藏窗口，OCR 完全不执行，返回的还是 "Umi-OCR hide." 这句。插件改成先确保实例在跑，再单独发 `--path`。
- `--output` 要用绝对路径。参数会转发给已经运行的实例执行，相对路径落在实例自己的工作目录（通常是 Umi-OCR 安装目录）。

## 配置

在 `$DSH_HOME/settings.yaml` 或 Harness「设置 → 插件 → 插件配置」里改：

```yaml
dsh-umi-ocr-tools:
  umiOcrPath: ""                        # 留空则用包内自带的运行时，其次环境变量和常见安装路径
  baseURL: ""                           # 留空则自动探测 1224 / 2169
  mode: auto                            # auto | http | cli
  autoStart: true                       # 服务没起时自动拉起
  startTimeoutMs: 40000                 # 等待启动就绪的上限
  timeoutMs: 300000                     # 单次 OCR / 文档识别超时
  language: "简体中文"                    # 识别语言/模型
  maxSideLen: 1024                      # 图像边长限制
  angle: false                          # 自动纠偏
  parser: multi_para                    # 排版解析方案
  artifactDir: .dsh-umi-ocr/artifacts   # 导出文件与二维码输出目录
  maxBatchFiles: 50                     # ocr_batch 单次最多处理文件数
```

## PDF 说明

- PDF 交给 Umi-OCR 的文档识别接口处理，渲染和取字由它内置的 PyMuPDF 完成，插件不引入额外的 PDF 依赖。
- `pageList` 优先于 `pageRangeStart`/`pageRangeEnd`；`pageRangeEnd: -1` 表示最后一页；加密文档填 `password`。
- `extractionMode` 决定页内既有图又有文本时怎么办：`mixed` 混合、`fullPage` 整页强制 OCR、`imageOnly` 只 OCR 图片、`textOnly` 只用原有文本层。
- `exportAs: pdfLayered` 生成带文本层的可搜索 PDF，适合把扫描件转成能全文检索的文件；`txt`/`jsonl`/`csv` 用于后续处理。

## 安装

```sh
# 从 npm 安装（自带 Umi-OCR 运行时，推荐）
dsh plugin --profile web add dsh-umi-ocr-tools

# 从 GitHub 或本地源码安装（需要自己准备 Umi-OCR）
dsh plugin --profile web add github:paul-yangmy/dsh-umi-ocr-tools
dsh plugin --profile web add D:/project/dsh-plugin/dsh-umi-ocr-tools
```

装完重启 `dsh web`，浏览器端硬刷新。

## 开发与测试

```sh
node --check lib/umi-ocr-client.js
node --check lib/tools.js
node --check lib/index.js
node test/smoke.mjs          # 不需要 Umi-OCR 在运行
UMI_LIVE=1 node test/live.mjs # 需要 Umi-OCR 已启动，真机跑一遍
```

`umi-ocr/` 目录是 Umi-OCR 官方发行版的副本，本仓库只为开箱即用而附带，不对其中的文件做修改。

## License

本插件 MIT；随包附带的 Umi-OCR 及其运行组件遵守各自的许可证，见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
