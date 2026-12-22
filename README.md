# Image I

轻量、高速的 Windows 图片 / 游戏贴图查看器（WebGL2 + WebView2 + Node.js）。

## 主要特性
- 支持常见图片与专业贴图格式：`PNG / JPG / WebP / GIF / BMP / SVG / ICO / AVIF / TGA / DDS / PSD / TIFF / HDR`
- 通道查看与切换：`RGBA / RGB / R / G / B / A`，支持单通道着色与直方图/像素吸管检查
- 无缝平铺预览（`1×1 / 2×2 / 3×3`）、旋转/翻转、平滑滚轮缩放、切图保持当前缩放
- 图库网格视图、递归加载文件夹、`Ctrl+C` 复制文件、`Delete` 移入回收站
- 右上角窗口模式 / 空格三段循环（窗口 → 最大化 → 全屏）
- 左上角右键菜单支持自定义快捷键、开机自启动与快速启动
- 内置 Explorer 缩略图扩展 `ImageIThumbnailer.dll`（支持 `.tga / .dds / .psd / .hdr`）

## 运行方式
- 直接运行根目录的 `Image I.exe`（需本机已安装 Node.js 与 WebView2 Runtime）
- 或双击 `设置默认看图关联.bat` 将常见图片格式默认打开方式设为 `Image I`
- 如果需要打包免 Node.js 的独立便携版，可通过 **GitHub Releases** 分发包含 `runtime/node.exe` 的完整压缩包
