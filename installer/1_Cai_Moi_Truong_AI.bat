@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

echo ====================================================================
echo   AI DUBBING STUDIO - CAI DAT MOI TRUONG AI TU DONG (THONG MINH)
echo   (Tu dong nhan dien FFmpeg, Python, Whisper, OmniVoice neu da co)
echo ====================================================================
echo.

:: 1. Kiem tra FFmpeg
set "HAS_FFMPEG=0"
where ffmpeg >nul 2>nul && set "HAS_FFMPEG=1"
if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" set "HAS_FFMPEG=1"
if exist "C:\ffmpeg\bin\ffmpeg.exe" set "HAS_FFMPEG=1"
if exist "D:\ffmpeg\bin\ffmpeg.exe" set "HAS_FFMPEG=1"

if "%HAS_FFMPEG%"=="1" (
    echo [DA CO SAN] FFmpeg - Bo qua khong cai lai!
) else (
    echo [CHUA THAY] FFmpeg - Dang cai dat bang WinGet...
    winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
)

:: 2. Tim Python 3.10 - 3.13 (bo qua Windows Store stub)
set "FOUND_PY="
for %%P in (
    "python"
    "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
    "%USERPROFILE%\miniconda3\python.exe"
    "%USERPROFILE%\anaconda3\python.exe"
) do (
    if not defined FOUND_PY (
        "%%~P" -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,13) else 1)" >nul 2>nul
        if not errorlevel 1 (
            for /f "delims=" %%F in ('"%%~P" -c "import sys; print(sys.executable)"') do set "FOUND_PY=%%F"
        )
    )
)

if not defined FOUND_PY (
    py -3 -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,13) else 1)" >nul 2>nul
    if not errorlevel 1 (
        for /f "delims=" %%F in ('py -3 -c "import sys; print(sys.executable)"') do set "FOUND_PY=%%F"
    )
)

if not defined FOUND_PY (
    echo [CHUA THAY] Python 3.11 - Dang cai dat bang WinGet...
    winget install --id Python.Python.3.11 -e --accept-source-agreements --accept-package-agreements
    for %%P in (
        "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
        "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
        "python"
    ) do (
        if not defined FOUND_PY (
            if exist "%%~P" set "FOUND_PY=%%~P"
        )
    )
)

if not defined FOUND_PY (
    echo.
    echo [LOI] Khong tim thay Python 3.10-3.12 sau khi cai. Hay mo lai file nay hoac cai Python 3.11 thu cong.
    pause
    exit /b 1
)

echo [PYTHON] Su dung: "%FOUND_PY%"
echo.
"%FOUND_PY%" "%~dp0scripts\setup_env.py"

echo.
pause
