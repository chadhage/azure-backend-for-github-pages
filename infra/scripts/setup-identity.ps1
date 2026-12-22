#Requires -Version 7.2
<#
.SYNOPSIS
Creates or reuses the dedicated API and SPA registrations, only when explicitly applied.
.DESCRIPTION
Run after separate identity-setup approval and BEFORE billable provisioning. No Azure
resource deployment, client secret, implicit grant, Graph API permission, or consent
grant is created. All state/request files stay in an existing ignored session directory.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][guid]$SubscriptionId,
    [Parameter(Mandatory)][guid]$TenantId,
    [Parameter(Mandatory)][string]$PrivateSessionDirectory,
    [string]$ApiDisplayName = 'ghworksp-dev-0e45-api',
    [string]$SpaDisplayName = 'ghworksp-dev-0e45-spa',
    [guid]$ApiApplicationObjectId = [guid]::Empty,
    [guid]$SpaApplicationObjectId = [guid]::Empty,
    [string[]]$RedirectUris = @('https://chadhage.github.io/assessments/auth.html'),
    [switch]$Apply
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if (-not $Apply) {
    throw 'No changes made. Review this script and obtain identity-setup approval, then pass -Apply.'
}
if ($SubscriptionId -eq [guid]::Empty -or $TenantId -eq [guid]::Empty) {
    throw 'Explicit nonempty subscription and tenant IDs are required.'
}
if ($ApiDisplayName -eq $SpaDisplayName -or
    [string]::IsNullOrWhiteSpace($ApiDisplayName) -or
    [string]::IsNullOrWhiteSpace($SpaDisplayName) -or
    $ApiDisplayName.Length -gt 256 -or $SpaDisplayName.Length -gt 256) {
    throw 'Use distinct, nonempty API and SPA display names of at most 256 characters.'
}
if ($ApiApplicationObjectId -ne [guid]::Empty -and
    $ApiApplicationObjectId -eq $SpaApplicationObjectId) {
    throw 'API and SPA must be separate application objects.'
}
if ($RedirectUris.Count -lt 1 -or $RedirectUris.Count -gt 256) {
    throw 'Provide an explicit nonempty SPA redirect URI list.'
}
foreach ($redirect in $RedirectUris) {
    $uri = $null
    if (-not [uri]::TryCreate($redirect, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
        $redirect -cne $uri.AbsoluteUri) {
        throw 'Production SPA redirects must be canonical, absolute HTTPS URLs without credentials, query, or fragment.'
    }
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$sessionsRoot = [IO.Path]::GetFullPath((Join-Path $repo '.copilot-azure/sessions'))
$session = (Resolve-Path -LiteralPath $PrivateSessionDirectory).Path
if (-not (Test-Path -LiteralPath $session -PathType Container) -or
    -not $session.StartsWith($sessionsRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'PrivateSessionDirectory must be an existing directory beneath this repo''s ignored .copilot-azure/sessions/.'
}
$statePath = Join-Path $session 'identity-output.json'
& git -C $repo check-ignore --quiet -- $statePath
if ($LASTEXITCODE -ne 0) { throw 'Refusing to write identity state outside the existing Git ignore boundary.' }

function Invoke-AzJson {
    param([Parameter(Mandatory)][string[]]$Arguments)
    $command = Get-Command az -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $executable = $command.Source
    $prefix = @()
    if ([IO.Path]::GetExtension($executable) -in @('.cmd', '.bat')) {
        $python = Join-Path (Split-Path -Parent $executable) '..\python.exe'
        if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
            throw 'Cannot locate the Azure CLI bundled Python runtime. Install the official Azure CLI or provide a native az executable.'
        }
        $executable = (Resolve-Path -LiteralPath $python).Path
        $prefix = @('-I', '-B', '-X', 'utf8', '-m', 'azure.cli')
    }
    $startInfo = [Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $executable
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
    $startInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
    foreach ($argument in ($prefix + $Arguments + @('--subscription', $SubscriptionId.ToString(), '--only-show-errors', '--output', 'json'))) {
        $startInfo.ArgumentList.Add($argument)
    }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) { throw 'Azure CLI did not start.' }
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $text = $outputTask.GetAwaiter().GetResult()
        $errorText = $errorTask.GetAwaiter().GetResult()
        if ($errorText) { [Console]::Error.Write($errorText) }
        if ($process.ExitCode -ne 0) {
            throw "Azure CLI operation failed with exit code $($process.ExitCode). Stop before provisioning; inspect the preceding error."
        }
        if ([string]::IsNullOrWhiteSpace($text)) { return $null }
        return (ConvertFrom-Json -InputObject $text -AsHashtable)
    }
    finally {
        $process.Dispose()
    }
}

function Invoke-Graph {
    param(
        [Parameter(Mandatory)][ValidateSet('GET', 'POST', 'PATCH')][string]$Method,
        [Parameter(Mandatory)][string]$Path,
        [hashtable]$Body
    )
    $arguments = @('rest', '--method', $Method, '--url', "https://graph.microsoft.com/v1.0/$Path")
    $requestPath = $null
    try {
        if ($null -ne $Body) {
            # File input avoids Windows native-command JSON quoting and process-list payloads.
            $requestPath = Join-Path $session ("identity-request-{0}.json" -f [guid]::NewGuid())
            [IO.File]::WriteAllText($requestPath, ($Body | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
            $arguments += @('--headers', 'Content-Type=application/json', '--body', "@$requestPath")
        }
        return (Invoke-AzJson -Arguments $arguments)
    }
    finally {
        if ($requestPath -and (Test-Path -LiteralPath $requestPath)) {
            Remove-Item -LiteralPath $requestPath -Force
        }
    }
}

$account = Invoke-AzJson -Arguments @('account', 'show')
if ([guid]$account['tenantId'] -ne $TenantId) {
    throw 'The specified subscription is not in the specified tenant. No global account context was changed.'
}

$state = @{
    subscriptionId = $SubscriptionId.ToString()
    tenantId = $TenantId.ToString()
}
if (Test-Path -LiteralPath $statePath) {
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json -AsHashtable
    if ([guid]$state['tenantId'] -ne $TenantId -or [guid]$state['subscriptionId'] -ne $SubscriptionId) {
        throw 'Existing private identity state belongs to another subscription/tenant; refusing to reuse it.'
    }
}

function Save-State {
    $state['updatedAt'] = [DateTimeOffset]::UtcNow.ToString('o')
    [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
}

$select = 'id,appId,displayName,tags,signInAudience,identifierUris,api,spa,web,publicClient,passwordCredentials,keyCredentials,requiredResourceAccess,isFallbackPublicClient'

function Get-Application {
    param([Parameter(Mandatory)][string]$ObjectId)
    return (Invoke-Graph -Method GET -Path "applications/${ObjectId}?`$select=$select")
}

function Resolve-Application {
    param(
        [Parameter(Mandatory)][string]$DisplayName,
        [Parameter(Mandatory)][string]$Kind,
        [Parameter(Mandatory)][guid]$ExplicitObjectId
    )
    $stateKey = "${Kind}ApplicationObjectId"
    $objectId = $null
    if ($ExplicitObjectId -ne [guid]::Empty) {
        $objectId = $ExplicitObjectId.ToString()
        if ($state[$stateKey] -and $state[$stateKey] -ne $objectId) {
            throw 'Explicit application object ID conflicts with existing private state.'
        }
    }
    elseif ($state[$stateKey]) {
        $objectId = $state[$stateKey]
    }
    if ($objectId) {
        $application = Get-Application -ObjectId $objectId
        if ($application['displayName'] -cne $DisplayName) {
            throw 'The selected immutable application ID has a different display name; verify the dedicated registration explicitly.'
        }
        return $application
    }

    $escapedName = $DisplayName.Replace("'", "''")
    $filter = [uri]::EscapeDataString("displayName eq '$escapedName'")
    $result = Invoke-Graph -Method GET -Path "applications?`$filter=$filter&`$select=$select&`$top=2"
    $matches = @($result['value'])
    if ($matches.Count -gt 1 -or $result['@odata.nextLink']) {
        throw 'Ambiguous duplicate display names. Supply the intended immutable application object ID; no application was selected.'
    }
    if ($matches.Count -eq 1) {
        $application = $matches[0]
        if (@($application['tags']) -notcontains "github-pages-workspaces-$Kind") {
            throw 'An existing unmarked registration has this name. Review it and pass its object ID explicitly to authorize reuse.'
        }
    }
    else {
        $application = Invoke-Graph -Method POST -Path 'applications' -Body @{
            displayName = $DisplayName
            signInAudience = 'AzureADandPersonalMicrosoftAccount'
            api = @{ requestedAccessTokenVersion = 2 }
            tags = @("github-pages-workspaces-$Kind")
        }
    }
    # Record successful creation immediately. A later Graph denial must not lead to duplicates.
    $state[$stateKey] = $application['id']
    $state["${Kind}ApplicationId"] = $application['appId']
    Save-State
    return (Get-Application -ObjectId $application['id'])
}

function Assert-DedicatedRegistration {
    param([Parameter(Mandatory)][hashtable]$Application)
    if (@($Application['passwordCredentials']).Count -ne 0 -or
        @($Application['keyCredentials']).Count -ne 0) {
        throw 'Dedicated API/SPA registrations must have no client secrets or certificate credentials. Remove incompatible credentials deliberately; this script does not delete them.'
    }
    if (@($Application['web']['redirectUris']).Count -ne 0 -or
        @($Application['publicClient']['redirectUris']).Count -ne 0) {
        throw 'A selected application has Web/native redirect flows. Use a dedicated API or SPA registration instead.'
    }
}

$api = Resolve-Application -DisplayName $ApiDisplayName -Kind 'api' -ExplicitObjectId $ApiApplicationObjectId
Assert-DedicatedRegistration -Application $api
if (@($api['requiredResourceAccess']).Count -ne 0 -or @($api['spa']['redirectUris']).Count -ne 0) {
    throw 'The API registration must not request downstream API permissions or have SPA redirects.'
}
$scopes = @($api['api']['oauth2PermissionScopes'])
$workspaceScopes = @($scopes | Where-Object { $_['value'] -ceq 'Workspace.Access' })
if ($workspaceScopes.Count -gt 1 -or $scopes.Count -ne $workspaceScopes.Count) {
    throw 'Unexpected or ambiguous exposed API scopes. Review the dedicated API registration before continuing.'
}
$scopeId = if ($workspaceScopes.Count -eq 1) { $workspaceScopes[0]['id'] } else { [guid]::NewGuid().ToString() }
$identifierUri = "api://$($api['appId'])"
if (@($api['identifierUris'] | Where-Object { $_ -cne $identifierUri }).Count -ne 0) {
    throw 'The selected API has a different identifier URI. It will not be overwritten silently.'
}
$scope = @{
    id = $scopeId
    value = 'Workspace.Access'
    type = 'User'
    isEnabled = $true
    adminConsentDisplayName = 'Access registered project workspaces'
    adminConsentDescription = 'Access project-scoped workspaces on behalf of the signed-in user; membership is checked by the API.'
    userConsentDisplayName = 'Access your registered project workspaces'
    userConsentDescription = 'Access workspaces for approved projects as you, subject to your workspace memberships.'
}
$null = Invoke-Graph -Method PATCH -Path "applications/$($api['id'])" -Body @{
    signInAudience = 'AzureADandPersonalMicrosoftAccount'
    identifierUris = @($identifierUri)
    isFallbackPublicClient = $false
    api = @{
        requestedAccessTokenVersion = 2
        oauth2PermissionScopes = @($scope)
    }
    web = @{
        implicitGrantSettings = @{
            enableAccessTokenIssuance = $false
            enableIdTokenIssuance = $false
        }
    }
}
$state['apiApplicationObjectId'] = $api['id']
$state['apiApplicationId'] = $api['appId']
$state['workspaceScopeId'] = $scopeId
$state['apiScope'] = "$identifierUri/Workspace.Access"
Save-State

$spa = Resolve-Application -DisplayName $SpaDisplayName -Kind 'spa' -ExplicitObjectId $SpaApplicationObjectId
Assert-DedicatedRegistration -Application $spa
if ($spa['id'] -eq $api['id'] -or @($spa['identifierUris']).Count -ne 0 -or
    @($spa['api']['oauth2PermissionScopes']).Count -ne 0) {
    throw 'The SPA must be a separate, dedicated browser registration, not a resource API.'
}
foreach ($access in @($spa['requiredResourceAccess'])) {
    if ($access['resourceAppId'] -ne $api['appId']) {
        throw 'The SPA requests an unrelated API (including Graph). Review/remove it explicitly; no extra permission is needed by this application.'
    }
    foreach ($permission in @($access['resourceAccess'])) {
        if ($permission['id'] -ne $scopeId -or $permission['type'] -cne 'Scope') {
            throw 'The SPA has unexpected permissions; refusing to replace them silently.'
        }
    }
}
# Add approved redirects without removing previously registered consumers.
$allRedirects = @(@($spa['spa']['redirectUris']) + $RedirectUris | Select-Object -Unique)
foreach ($redirect in $allRedirects) {
    $uri = [uri]$redirect
    if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw 'Existing SPA redirect is not production HTTPS-only. Review it explicitly before reuse.'
    }
}
$null = Invoke-Graph -Method PATCH -Path "applications/$($spa['id'])" -Body @{
    signInAudience = 'AzureADandPersonalMicrosoftAccount'
    isFallbackPublicClient = $false
    api = @{ requestedAccessTokenVersion = 2 }
    spa = @{ redirectUris = $allRedirects }
    web = @{
        implicitGrantSettings = @{
            enableAccessTokenIssuance = $false
            enableIdTokenIssuance = $false
        }
    }
    requiredResourceAccess = @(@{
        resourceAppId = $api['appId']
        resourceAccess = @(@{ id = $scopeId; type = 'Scope' })
    })
}

$verifiedApi = Get-Application -ObjectId $api['id']
$verifiedSpa = Get-Application -ObjectId $spa['id']
foreach ($application in @($verifiedApi, $verifiedSpa)) {
    Assert-DedicatedRegistration -Application $application
    if ($application['signInAudience'] -cne 'AzureADandPersonalMicrosoftAccount' -or
        $application['api']['requestedAccessTokenVersion'] -ne 2 -or
        $application['web']['implicitGrantSettings']['enableAccessTokenIssuance'] -ne $false -or
        $application['web']['implicitGrantSettings']['enableIdTokenIssuance'] -ne $false -or
        $application['isFallbackPublicClient'] -ne $false) {
        throw 'Graph read-back did not confirm the requested account/token/flow settings. Stop before provisioning.'
    }
}
$verifiedScopes = @($verifiedApi['api']['oauth2PermissionScopes'])
if ($verifiedScopes.Count -ne 1 -or $verifiedScopes[0]['id'] -ne $scopeId -or
    $verifiedScopes[0]['value'] -cne 'Workspace.Access' -or $verifiedScopes[0]['isEnabled'] -ne $true -or
    @($verifiedApi['identifierUris']) -notcontains $identifierUri) {
    throw 'API identifier/scope read-back failed.'
}
$verifiedAccess = @($verifiedSpa['requiredResourceAccess'])
if ($verifiedAccess.Count -ne 1 -or $verifiedAccess[0]['resourceAppId'] -ne $api['appId'] -or
    @($verifiedAccess[0]['resourceAccess']).Count -ne 1 -or
    $verifiedAccess[0]['resourceAccess'][0]['id'] -ne $scopeId -or
    $verifiedAccess[0]['resourceAccess'][0]['type'] -cne 'Scope' -or
    @($allRedirects | Where-Object { @($verifiedSpa['spa']['redirectUris']) -cnotcontains $_ }).Count -ne 0) {
    throw 'SPA delegated permission/redirect read-back failed.'
}
$state['spaApplicationObjectId'] = $verifiedSpa['id']
$state['spaApplicationId'] = $verifiedSpa['appId']
$state['redirectUris'] = $allRedirects
$state['consentGrantedByThisScript'] = $false
Save-State
Write-Host 'Both registrations were configured and read back. Private IDs are in identity-output.json in the ignored session.'
Write-Host 'Applicable user/admin consent and real delegated sign-in still require verification. No compute was provisioned.'
