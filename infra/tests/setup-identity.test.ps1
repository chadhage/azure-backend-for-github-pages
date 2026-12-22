#Requires -Version 7.2
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptPath = Join-Path $PSScriptRoot '..\scripts\setup-identity.ps1'
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Identity script failed to parse.' }
$definition = $ast.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-AzJson'
}, $true)
if (-not $definition) { throw 'Identity script has no Azure CLI invocation helper.' }
. ([scriptblock]::Create($definition.Extent.Text))

# Extract only the helper: the provisioning script itself must never run in this test.
$SubscriptionId = [guid]::Empty
$query = '{version:"azure-cli", separator:contains(''left&right'', ''&'')}'
$result = Invoke-AzJson -Arguments @('version', '--query', $query)
if (-not $result['version'] -or $result['separator'] -ne $true) {
    throw 'Azure CLI arguments containing quotes and ampersands were not preserved.'
}

$failed = $false
try {
    $null = Invoke-AzJson -Arguments @('version', '--query', '(')
}
catch {
    if ($_.Exception.Message -notmatch '^Azure CLI operation failed with exit code [1-9]') { throw }
    $failed = $true
}
if (-not $failed) { throw 'An Azure CLI error was reported as success.' }
Write-Output '2 identity invocation checks passed; no Azure or Graph requests were made.'
