@echo off
setlocal
set "ROOT=%~dp0.."
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "WPF=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\WPF"

if not exist "%CSC%" (
  echo [Error] .NET Framework 4.x csc.exe not found: %CSC%
  exit /b 1
)

echo Compiling ImageIThumbnailer.dll...
"%CSC%" /nologo /target:library /platform:x64 /optimize+ ^
  "/out:%ROOT%\ImageIThumbnailer.dll" ^
  "/r:System.dll" "/r:System.Drawing.dll" ^
  "%~dp0ThumbnailProvider.cs"
if errorlevel 1 (
  if exist "%ROOT%\ImageIThumbnailer.dll" (
    echo [Warn] ImageIThumbnailer.dll is locked by Explorer; keeping existing DLL.
  ) else (
    exit /b 1
  )
)

echo Compiling Image I.exe...
"%CSC%" /nologo /target:winexe /platform:x64 /optimize+ ^
  "/win32icon:%~dp0app.ico" ^
  "/out:%ROOT%\Image I.exe" ^
  "/r:System.dll" "/r:System.Core.dll" "/r:System.Drawing.dll" "/r:System.Windows.Forms.dll" "/r:System.Xaml.dll" ^
  "/r:%WPF%\WindowsBase.dll" "/r:%WPF%\PresentationCore.dll" "/r:%WPF%\PresentationFramework.dll" ^
  "/r:%ROOT%\Microsoft.Web.WebView2.Core.dll" "/r:%ROOT%\Microsoft.Web.WebView2.Wpf.dll" ^
  "%~dp0Program.cs"
if errorlevel 1 exit /b %errorlevel%

echo Build complete!
