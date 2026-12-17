# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
#
# Windows counterpart of start.sh: runs the Deno development server with
# permissions scoped to the app, the repository, and the database folder.
$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$repoDir = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
if (-not (Get-Command deno -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine('Deno is required. Install Deno, then run this helper again.')
    exit 1
}

function Get-CanonicalPath([string]$Path) {
    $dir = Split-Path -Parent $Path
    if (-not $dir) { $dir = '.' }
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        [Console]::Error.WriteLine("Directory not found for $Path")
        exit 2
    }
    Join-Path (Resolve-Path -LiteralPath $dir).ProviderPath (Split-Path -Leaf $Path)
}

$dbPath = Join-Path $repoDir 'tablibrary.db'
$importPath = ''
$seedPath = ''
$serverArgs = @()
for ($i = 0; $i -lt $args.Count; $i++) {
    $arg = [string]$args[$i]
    if ($arg -in @('--db', '--import', '--seed')) {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("$arg requires a file path.")
            exit 2
        }
        $value = [string]$args[++$i]
        switch ($arg) {
            '--db' { $dbPath = $value }
            '--import' { $importPath = Get-CanonicalPath $value }
            '--seed' { $seedPath = Get-CanonicalPath $value }
        }
    } else {
        $serverArgs += $arg
    }
}
$dbPath = Get-CanonicalPath $dbPath
$dbDir = Split-Path -Parent $dbPath
$readPaths = "$scriptDir,$repoDir,$dbDir"
if ($importPath) {
    $readPaths += ",$importPath"
    $serverArgs += @('--import', $importPath)
}
if ($seedPath) {
    $readPaths += ",$seedPath"
    $serverArgs += @('--seed', $seedPath)
}
& deno run "--allow-read=$readPaths" "--allow-write=$dbDir" `
    --allow-net=127.0.0.1 (Join-Path $scriptDir 'server.js') --db $dbPath @serverArgs
exit $LASTEXITCODE
