$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$sourcePath = Join-Path $PSScriptRoot 'job-monitor-launcher.cs'
$outputPath = Join-Path $projectRoot 'OpenShelf Studio.exe'
$compilerPaths = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$compilerPath = $compilerPaths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $compilerPath) {
    throw 'The Windows .NET Framework C# compiler is missing. Enable .NET Framework before building Studio.'
}

& $compilerPath /nologo /target:winexe /platform:anycpu /optimize+ /reference:System.Windows.Forms.dll "/out:$outputPath" $sourcePath
if ($LASTEXITCODE -ne 0) {
    throw "Studio launcher compilation failed (exit code $LASTEXITCODE)."
}

Write-Output "Built $outputPath"
Write-Output 'Double-click OpenShelf Studio.exe to open the workflow monitor.'
