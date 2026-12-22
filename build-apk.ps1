#Requires -Version 7
param(
    [switch]$Install
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

# --- JDK: honor an existing JAVA_HOME first, then auto-discover ---
if ($env:JAVA_HOME -and (Test-Path (Join-Path $env:JAVA_HOME "bin\java.exe"))) {
    Write-Host "JAVA_HOME (existing): $env:JAVA_HOME"
} else {
    # A JDK unpacked under %USERPROFILE%\tools, else the one Android Studio ships.
    $jdk = @(
        Get-ChildItem (Join-Path $env:USERPROFILE "tools\jdk-*") -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
        Join-Path $env:ProgramFiles "Android\Android Studio\jbr"
    ) | Where-Object { $_ -and (Test-Path (Join-Path $_ "bin\java.exe")) } | Select-Object -First 1
    if ($jdk) {
        $env:JAVA_HOME = $jdk
        Write-Host "JAVA_HOME (auto): $env:JAVA_HOME"
    }
}

# --- Android SDK: honor an existing ANDROID_HOME / ANDROID_SDK_ROOT first, then auto-discover ---
if ($env:ANDROID_HOME -and (Test-Path $env:ANDROID_HOME)) {
    if (-not $env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME }
    Write-Host "ANDROID_HOME (existing): $env:ANDROID_HOME"
} elseif ($env:ANDROID_SDK_ROOT -and (Test-Path $env:ANDROID_SDK_ROOT)) {
    $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT
    Write-Host "ANDROID_HOME (existing ANDROID_SDK_ROOT): $env:ANDROID_HOME"
} else {
    # Android Studio's default place, then a hand-installed SDK in C:\dev.
    $sdk = @((Join-Path $env:LOCALAPPDATA "Android\Sdk"), "C:\dev\android-sdk") |
        Where-Object { Test-Path (Join-Path $_ "platforms") } | Select-Object -First 1
    if ($sdk) {
        $env:ANDROID_HOME = $sdk
        $env:ANDROID_SDK_ROOT = $sdk
        Write-Host "ANDROID_HOME (auto): $env:ANDROID_HOME"
    }
}

# --- adb must exist before we promise an install ---
$adb = $null
if ($Install) {
    $adbCmd = Get-Command adb -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($adbCmd) {
        $adb = $adbCmd.Source
    } elseif ($env:ANDROID_HOME -and (Test-Path (Join-Path $env:ANDROID_HOME "platform-tools\adb.exe"))) {
        $adb = Join-Path $env:ANDROID_HOME "platform-tools\adb.exe"
    } elseif ($env:ANDROID_SDK_ROOT -and (Test-Path (Join-Path $env:ANDROID_SDK_ROOT "platform-tools\adb.exe"))) {
        $adb = Join-Path $env:ANDROID_SDK_ROOT "platform-tools\adb.exe"
    }
    if (-not $adb) {
        throw "-Install was requested but adb was not found on PATH or in `$ANDROID_HOME\platform-tools. Install Android platform-tools or drop -Install."
    }
    Write-Host "adb: $adb"
}

# Android Gradle plugin 8.11 needs Gradle 8.13 to 9.3; Gradle 9.6 breaks it.
$gradle = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists" -Recurse -Filter gradle.bat -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'gradle-(8\.1[3-9]|9\.[0-3])[.-]' } |
    Sort-Object FullName -Descending | Select-Object -First 1
if (-not $gradle) {
    $gradle = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists" -Recurse -Filter gradle.bat -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
}
if (-not $gradle) {
    throw "Gradle not found. Install Gradle or Android Studio, then rerun."
}

& $gradle.FullName -p (Join-Path $root "android") assembleDebug
if ($LASTEXITCODE -ne 0) { throw "Gradle assembleDebug failed with exit code $LASTEXITCODE" }

$apk = Join-Path $root 'android\app\build\outputs\apk\debug\app-debug.apk'
if (-not (Test-Path $apk)) { throw "Build reported success but APK is missing: $apk" }

if ($Install) {
    Write-Host "Installing $apk ..."
    & $adb install -r $apk
    if ($LASTEXITCODE -ne 0) { throw "adb install -r failed with exit code $LASTEXITCODE" }
    Write-Host "Installed."
}

Write-Host ""
Write-Host "APK: $apk"
