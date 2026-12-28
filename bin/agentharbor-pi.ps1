[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Launcher,
    [switch]$Inspect,
    [switch]$InspectResources,
    [string]$Profile,
    [switch]$ContextMode,
    [string]$Workspace,
    [string]$SessionFile,
    [string]$SessionStatus,
    [string]$ResourcesDirectory
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

try {
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) { throw 'Cannot parse the LocalAgentLab launcher.' }
    $profileParameter = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'Profile' }
    $validateSet = $profileParameter.Attributes | Where-Object { $_.TypeName.FullName -eq 'ValidateSet' }
    if (!$validateSet -or @($validateSet.PositionalArguments | Where-Object { $_ -isnot [Management.Automation.Language.StringConstantExpressionAst] }).Count) {
        throw 'LocalAgentLab must declare a literal Profile ValidateSet.'
    }
    $profiles = @($validateSet.PositionalArguments | ForEach-Object { $_.Value })
    if ($InspectResources) {
        $resourceParameter = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'ResourceCatalog' }
        if ($resourceParameter) { & $Launcher -ResourceCatalog }
        else { Write-Output 'null' }
        exit
    }
    if ($Inspect) {
        $supportsClaude = $ast.ParamBlock.Parameters.Name.VariablePath.UserPath -contains 'ClaudeCatalog'
        $catalog = if ($supportsClaude) { & $Launcher -ClaudeCatalog | ConvertFrom-Json }
            else { & $Launcher -SharedCatalog | ConvertFrom-Json }
        if (!$catalog.profiles) { throw "LocalAgentLab shared Basalt support is unavailable." }
        $mutex = $null
        try { $mutex = [Threading.Mutex]::OpenExisting('Local\LocalAgentLab.LocalModel') }
        catch [Threading.WaitHandleCannotBeOpenedException] {}
        $locked = $false
        if ($mutex) {
            $available = $false
            try {
                try { $available = $mutex.WaitOne(0) }
                catch [Threading.AbandonedMutexException] { $available = $true }
                $locked = !$available
            } finally {
                if ($available) { $mutex.ReleaseMutex() }
                $mutex.Dispose()
            }
        }
        $listening = @(Get-NetTCPConnection -LocalPort 8640 -State Listen -ErrorAction SilentlyContinue).Count -gt 0
        @{
            profiles = @($catalog.profiles | Where-Object { $_.engine -ne 'llama.cpp' })
            claudeProfiles = if ($catalog.installed) { @($catalog.profiles) } else { @() }
            codex = $catalog.codex -eq $true
            shared = $catalog.shared
            contextMode = Test-Path 'C:/AI/envs/local-agent/node_modules/context-mode/pi/index.js' -PathType Leaf
            installed = Test-Path 'C:/AI/envs/local-agent/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js' -PathType Leaf
            busy = !$catalog.shared -and ($locked -or $listening)
        } | ConvertTo-Json -Compress
        exit
    }

    if (!$Profile -or $Profile -cnotin $profiles) { throw 'Choose a profile from the LocalAgentLab allowlist.' }
    Set-Location -LiteralPath $Workspace
    $env:AH_PI_SESSION_FILE = $SessionFile
    $env:AH_PI_SESSION_STATUS = $SessionStatus
    $env:AH_PI_RESOURCES_DIRECTORY = $ResourcesDirectory
    $env:AH_PI_SESSION_EXTENSION = Join-Path $PSScriptRoot "agentharbor-pi-session.ts"
    $env:AH_PI_PREVIOUS_NODE_OPTIONS = $env:NODE_OPTIONS
    $preload = (Join-Path $PSScriptRoot 'agentharbor-pi-preload.cjs').Replace('\','/')
    $env:NODE_OPTIONS = "--require `"$preload`""
    & $Launcher -Profile $Profile -ContextMode:$ContextMode -SharedBasalt
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
