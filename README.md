# Image I

轻量、高速的 Windows 图片 / 游戏贴图查看器（WebGL2 + WebView2 + Node.js）。

## 下载使用（推荐：免安装便携版）

无需安装 Node.js 或配置环境，直接从右侧 **[Releases 页面](https://github.com/jasonnnlin/Image-I/releases/latest)** 下载最新便携压缩包 `Image-I-v*-win64-portable.zip`：

1. 解压压缩包到任意目录（建议放固定位置）。
2. 双击 **`Image I.exe`** 即可直接打开看图。
3. 如需设为系统默认看图软件，双击 **`设置默认看图关联.bat`** 即可。

---

## 主要特性
- 支持常见图片与专业贴图格式：`PNG / JPG / WebP / GIF / BMP / SVG / ICO / AVIF / TGA / DDS / PSD / TIFF / HDR`
- 通道查看与切换：`RGBA / RGB / R / G / B / A`，支持单通道着色、像素吸管与直方图检查
- 无缝平铺预览（`1×1 / 2×2 / 3×3`）、旋转/翻转、平滑滚轮缩放、切图保持当前缩放
- 窗口模式切换等比缩放（`Space` 循环 窗口 → 最大化 → 全屏）
- 图库网格视图、递归加载文件夹、`Ctrl+C` 复制文件、`Delete` 移入回收站
- 左上角右键菜单支持自定义快捷键、开机自启动与快速启动
- 内置资源管理器缩略图扩展 `ImageIThumbnailer.dll`（支持 `.tga / .dds / .psd / .hdr`）

---

## 从源码编译（开发者）

本仓库主分支仅保留源码与脚本；如需自行编译：
1. 准备 Windows `.NET Framework 4.x`（系统自带）与 `Microsoft.Web.WebView2.Core.dll`、`Microsoft.Web.WebView2.Wpf.dll`、`WebView2Loader.dll` 放到根目录。
2. 运行 [launcher/build.bat](launcher/build.bat) 生成 `ImageIThumbnailer.dll` 和 `Image I.exe`。
3. 确保本机已安装 Node.js，或将便携版 `node.exe` 放至 `runtime\node.exe` 后启动 `Image I.exe`。
