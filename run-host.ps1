$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Write-Host "The .NET 10 SDK was not found on PATH." -ForegroundColor Yellow
    Write-Host "Install it from https://dotnet.microsoft.com/download/dotnet/10.0 and try again."
    exit 1
}

dotnet run --project (Join-Path $root "host\AppleMusicRemote") -- $args
