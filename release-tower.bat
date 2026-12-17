@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0" || exit /b 1

if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"
if exist "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot\bin\java.exe" set "JAVA_HOME=C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot"
if not defined JAVA_HOME if exist "C:\Program Files\Android\Android Studio\jbr\bin\java.exe" set "JAVA_HOME=C:\Program Files\Android\Android Studio\jbr"
if defined JAVA_HOME if exist "%JAVA_HOME%\bin\java.exe" set "PATH=%JAVA_HOME%\bin;%PATH%"
if exist "%LOCALAPPDATA%\Android\Sdk" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
if defined ANDROID_HOME if exist "%ANDROID_HOME%\platform-tools" set "PATH=%ANDROID_HOME%\platform-tools;%PATH%"

where node >nul 2>nul
if errorlevel 1 echo [Error] Node.js not found. Please install Node.js 18+. & pause & exit /b 1

echo.
echo  Starting Release Control Tower (localhost only)...
echo.
node tools\release_dashboard.cjs %*
set "rc=%errorlevel%"
if not "%rc%"=="0" echo [Error] Release Control Tower exited with code %rc%.
if /i not "%~1"=="--no-open" pause
endlocal & exit /b %rc%
