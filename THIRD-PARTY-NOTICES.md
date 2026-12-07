# 第三方组件声明

本仓库的 npm 包（`dsh-umi-ocr-tools`）**附带 Umi-OCR 官方发行版 2.1.5 的 Windows 运行时**，位于 `umi-ocr/` 目录，让插件装完即可用，不需要另外安装 Umi-OCR。

我们对 Umi-OCR 的代码不做任何修改。首次启动时插件会在 `umi-ocr/UmiOCR-data/.settings` 写一份最小配置（打开本机 HTTP 服务，监听 `127.0.0.1:1224`）；包内不预置这个文件。

## Umi-OCR

| 项目 | 内容 |
| --- | --- |
| 项目主页 | https://github.com/hiroi-sora/Umi-OCR |
| 版本 | 2.1.5（RapidOCR 版） |
| 许可证 | MIT，全文见 `umi-ocr/License` |
| 版权 | hiroi-sora 与 Umi-OCR 贡献者 |

感谢 Umi-OCR 提供了一个完全离线、可以脚本调用的中文 OCR 工具，没有它这个插件没有意义。

## 随包分发的其他组件

下面这些组件由 Umi-OCR 官方发行版原样带来，我们同样没有改动：

| 组件 | 位置 | 许可证 | 许可全文 / 上游 |
| --- | --- | --- | --- |
| Python 运行时 | `umi-ocr/UmiOCR-data/runtime/` | PSF License | 随包附带的 Python 目录 |
| PySide2 / Qt 5 | `umi-ocr/UmiOCR-data/site-packages/PySide2/` | LGPL-3.0 | 随包附带的 Qt 许可文件 |
| PyMuPDF 1.24.11 | `umi-ocr/UmiOCR-data/site-packages/` | **AGPL-3.0** | `site-packages/PyMuPDF-1.24.11.dist-info/COPYING` |
| RapidOCR-json | `umi-ocr/UmiOCR-data/plugins/win7_x64_RapidOCR-json/` | MIT | https://github.com/hiroi-sora/RapidOCR-json |
| pynput 1.8.0 | `site-packages/` | LGPL-3.0 | `pynput-1.8.0.dist-info/COPYING.LGPL` |
| zxing_cpp 2.2.0 | `site-packages/` | 见 dist-info | `zxing_cpp-2.2.0.dist-info/` |
| Pillow 10.4.0、fonttools 4.56.0、six 1.17.0、psutil 7.0.0 | `site-packages/` | 见各自 dist-info | 各 `.dist-info` 目录内 |

### 关于 PyMuPDF（AGPL-3.0）

Umi-OCR 用 PyMuPDF 读取和渲染 PDF，PyMuPDF 的许可证是 GNU AGPL-3.0。本包原样分发 Umi-OCR，因此这部分代码仍然受 AGPL 约束：再次分发、修改，或者把服务对外提供时，需要自行履行 AGPL 义务（包括提供对应源码）。想避开 AGPL 可以购买 PyMuPDF 商业授权（https://pymupdf.readthedocs.io/ ），或者不使用包内的 PDF 相关能力。

以上是随包事实的说明，不构成法律意见。
