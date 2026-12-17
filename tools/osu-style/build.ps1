$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$outputDir = Join-Path $repoRoot 'rust-app\resources'
$workDir = Join-Path $repoRoot 'work\pyinstaller'
New-Item -ItemType Directory -Force -Path $outputDir, $workDir | Out-Null

Push-Location $PSScriptRoot
try {
    & py -m PyInstaller --noconfirm --clean --onefile `
        --name osu-map-style `
        --distpath $outputDir `
        --workpath $workDir `
        --specpath $workDir `
        (Join-Path $PSScriptRoot 'style_cli.py')
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE." }
}
finally {
    Pop-Location
}
