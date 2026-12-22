# Image I

轻量、高速的 Windows 图片 / 游戏贴图查看器（WebGL2 + WebView2 + Node.js），专为日常看图与 3D/2D 贴图资产检查设计。

## 界面预览

### 看图与 RGBA 详情检查
支持单通道隔离查看（`RGBA / RGB / R / G / B / A`）、像素吸管取色、RGBA 直方图与无缝平铺预览：

![看图主界面与详情面板](docs/preview-viewer.png)

### 图库网格视图
递归扫描文件夹内全部支持格式的图片与贴图，支持按格式筛选、关键词搜索与 `Ctrl + 滚轮` 调整卡片大小：

![图库缩略图网格视图](docs/preview-gallery.png)

---

## 下载使用（推荐：免安装便携版）

无需安装 Node.js 或配置环境，直接从右侧 **[Releases 页面](https://github.com/jasonnnlin/Image-I/releases/latest)** 下载最新便携压缩包 `Image-I-v1.0.0-win64-portable.zip`：

1. 解压压缩包到任意目录（建议放固定位置）。
2. 双击 **`Image I.exe`** 即可直接打开看图。
3. 如需设为系统默认看图软件，双击 **`设置默认看图关联.bat`** 即可。

---

## 主要特性
- **广泛格式支持**：`PNG / JPG / WebP / GIF / BMP / SVG / ICO / AVIF / TGA / DDS / PSD / TIFF / HDR`
- **贴图检查工具**：`RGBA / RGB / R / G / B / A` 通道快速切换（快捷键 `1~6`）、无缝平铺（`1×1 / 2×2 / 3×3`）、旋转/翻转、像素吸管与 RGBA 直方图
- **丝滑浏览体验**：平滑滚轮缩放、左右切图保持当前缩放、窗口模式切换等比缩放（`Space` 循环 窗口 → 最大化 → 全屏）
- **高效文件操作**：图库网格视图、递归加载文件夹、`Ctrl+C` 复制文件、`Delete` 移入回收站
- **快捷菜单与自定义**：左上角右键菜单支持自定义快捷键、开机自启动与快速启动
- **资源管理器缩略图扩展**：内置 `ImageIThumbnailer.dll`，在 Windows 文件夹中直接预览 `.tga / .dds / .psd / .hdr` 缩略图

---

## 从源码编译（开发者）

本仓库主分支仅保留源码与脚本；如需自行编译：
1. 准备 Windows `.NET Framework 4.x`（系统自带）与 `Microsoft.Web.WebView2.Core.dll`、`Microsoft.Web.WebView2.Wpf.dll`、`WebView2Loader.dll` 放到根目录。
2. 运行 [launcher/build.bat](launcher/build.bat) 生成 `ImageIThumbnailer.dll` 和 `Image I.exe`。
3. 确保本机已安装 Node.js，或将便携版 `node.exe` 放至 `runtime\node.exe` 后启动 `Image I.exe`。
