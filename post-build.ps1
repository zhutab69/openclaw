# Post-build script for Next.js standalone mode
# Copies static and public assets to standalone directory

Write-Host "Copying static assets to standalone build..." -ForegroundColor Yellow

$staticSrc = ".next\static"
$staticDest = ".next\standalone\.next\static"
$publicSrc = "public"
$publicDest = ".next\standalone\public"

if (Test-Path $staticSrc) {
    Copy-Item -Path $staticSrc -Destination $staticDest -Recurse -Force
    Write-Host "✓ Copied static assets" -ForegroundColor Green
} else {
    Write-Host "✗ Static directory not found" -ForegroundColor Red
}

if (Test-Path $publicSrc) {
    Copy-Item -Path $publicSrc -Destination $publicDest -Recurse -Force
    Write-Host "✓ Copied public assets" -ForegroundColor Green
} else {
    Write-Host "✗ Public directory not found" -ForegroundColor Red
}

Write-Host "Post-build complete!" -ForegroundColor Green
