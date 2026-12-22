param(
  [ValidateSet('menu', 'openwith', 'default', 'uninstall')]
  [string]$Mode = 'menu',
  [switch]$NoPrompt
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExePath = Join-Path $AppDir 'Image I.exe'
$ProgId = 'ImageViewer.AssocFile'

$AllExts = @(
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg', '.avif',
  '.tga', '.dds', '.tif', '.tiff', '.hdr', '.psd'
)
$Art3DExts = @('.tga', '.dds', '.hdr', '.psd')

if (-not (Test-Path $ExePath)) {
  Write-Host "错误：找不到 $ExePath" -ForegroundColor Red
  exit 1
}

function Refresh-ExplorerIcons {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ShellRefresh {
  [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
"@ -ErrorAction SilentlyContinue
  [ShellRefresh]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
}

function Set-RegValue($Path, $Name, $Value) {
  if (-not (Test-Path $Path)) {
    New-Item -Path $Path -Force | Out-Null
  }
  Set-ItemProperty -Path $Path -Name $Name -Value $Value
}

function Register-BaseApp {
  $appKey = 'HKCU:\Software\Classes\Applications\Image I.exe'
  Set-RegValue $appKey 'FriendlyAppName' 'Image I'
  Set-RegValue "$appKey\DefaultIcon" '(default)' "`"$ExePath`",0"
  Set-RegValue "$appKey\shell\open\command" '(default)' "`"$ExePath`" `"%1`""

  $supKey = "$appKey\SupportedTypes"
  foreach ($ext in $AllExts) {
    Set-RegValue $supKey $ext ''
  }

  $progKey = "HKCU:\Software\Classes\$ProgId"
  Set-RegValue $progKey '(default)' 'Image I 图像文件'
  Set-RegValue "$progKey\DefaultIcon" '(default)' "`"$ExePath`",0"
  Set-RegValue "$progKey\shell\open\command" '(default)' "`"$ExePath`" `"%1`""

  $capKey = 'HKCU:\Software\ImageViewer\Capabilities'
  Set-RegValue $capKey 'ApplicationName' 'Image I'
  Set-RegValue $capKey 'ApplicationDescription' '支持常见图片格式与 3D 贴图 RGBA 通道检查的看图软件'
  $assocKey = "$capKey\FileAssociations"
  foreach ($ext in $AllExts) {
    Set-RegValue $assocKey $ext $ProgId
  }

  Set-RegValue 'HKCU:\Software\RegisteredApplications' 'ImageViewer' 'Software\ImageViewer\Capabilities'
}

function Bind-Extensions([string[]]$Exts) {
  foreach ($ext in $Exts) {
    $extKey = "HKCU:\Software\Classes\$ext"
    Set-RegValue $extKey '(default)' $ProgId
    Set-RegValue "$extKey\OpenWithProgids" $ProgId ''
  }
}

function Unregister-All {
  $paths = @(
    'HKCU:\Software\Classes\Applications\Image I.exe',
    'HKCU:\Software\Classes\Applications\Image One.exe',
    'HKCU:\Software\Classes\Applications\Image.exe',
    'HKCU:\Software\Classes\Applications\RGBA看图器.exe',
    "HKCU:\Software\Classes\$ProgId",
    'HKCU:\Software\Classes\RGBAImageViewer.AssocFile',
    'HKCU:\Software\Classes\CLSID\{6C9D8B4E-42A1-4F7E-9B2E-1A0C7E934101}',
    'HKCU:\Software\ImageViewer',
    'HKCU:\Software\RGBAImageViewer'
  )
  foreach ($ext in $Art3DExts) {
    $thumbKey = "HKCU:\Software\Classes\$ext\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}"
    if (Test-Path $thumbKey) {
      Remove-Item -Path $thumbKey -Recurse -Force
    }
  }
  foreach ($p in $paths) {
    if (Test-Path $p) {
      Remove-Item -Path $p -Recurse -Force
    }
  }
  if (Test-Path 'HKCU:\Software\RegisteredApplications') {
    Remove-ItemProperty -Path 'HKCU:\Software\RegisteredApplications' -Name 'ImageViewer' -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path 'HKCU:\Software\RegisteredApplications' -Name 'RGBAImageViewer' -ErrorAction SilentlyContinue
  }
  foreach ($ext in $AllExts) {
    $sub = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\Classes\$ext", $true)
    if ($sub) {
      $cur = $sub.GetValue('')
      if ($cur -eq $ProgId -or $cur -eq 'RGBAImageViewer.AssocFile') {
        $sub.DeleteValue('', $false)
      }
      $sub.Close()
    }
    $extKey = "HKCU:\Software\Classes\$ext"
    if (Test-Path "$extKey\OpenWithProgids") {
      Remove-ItemProperty -Path "$extKey\OpenWithProgids" -Name $ProgId -ErrorAction SilentlyContinue
      Remove-ItemProperty -Path "$extKey\OpenWithProgids" -Name 'RGBAImageViewer.AssocFile' -ErrorAction SilentlyContinue
    }
  }
  Refresh-ExplorerIcons
  Write-Host "已清理 Image I 的所有文件关联。" -ForegroundColor Green
}

if ($Mode -eq 'menu') {
  Write-Host "==========================================" -ForegroundColor Cyan
  Write-Host "  Image I - Windows 文件关联工具" -ForegroundColor Cyan
  Write-Host "==========================================" -ForegroundColor Cyan
  Write-Host "程序路径: $ExePath"
  Write-Host ""
  Write-Host "  [1] 注册到右键【打开方式】+ 默认接管 3D 贴图 (.tga/.dds/.hdr/.psd)（推荐）"
  Write-Host "  [2] 注册并尝试设为所有支持格式的默认看图软件"
  Write-Host "  [3] 卸载/清除所有文件关联"
  Write-Host "  [0] 退出"
  Write-Host ""
  $choice = Read-Host "请选择操作 (0-3)"
  switch ($choice) {
    '1' { $Mode = 'openwith' }
    '2' { $Mode = 'default' }
    '3' { $Mode = 'uninstall' }
    default { exit 0 }
  }
}

switch ($Mode) {
  'openwith' {
    Register-BaseApp
    Bind-Extensions $Art3DExts
    foreach ($ext in $AllExts) {
      Set-RegValue "HKCU:\Software\Classes\$ext\OpenWithProgids" $ProgId ''
    }
    Refresh-ExplorerIcons
    Write-Host "完成！已注册到【打开方式】，并将 .tga / .dds / .hdr / .psd 关联到 Image I。" -ForegroundColor Green
  }
  'default' {
    Register-BaseApp
    Bind-Extensions $AllExts
    Refresh-ExplorerIcons
    Write-Host "已完成用户级默认关联注册。" -ForegroundColor Green
    Write-Host "提示：Windows 10/11 对 .png/.jpg 等已有默认应用的格式受系统保护，" -ForegroundColor Yellow
    Write-Host "若双击仍打开旧看图软件，请在右键【打开方式 -> 选择其他应用 -> 始终使用】或系统默认应用中勾选【Image】。" -ForegroundColor Yellow
    if (-not $NoPrompt) {
      $openSettings = Read-Host "是否现在打开 Windows【默认应用】设置页面？(y/N)"
      if ($openSettings -match '^[yY]') {
        Start-Process 'ms-settings:defaultapps'
      }
    }
  }
  'uninstall' {
    Unregister-All
  }
}
