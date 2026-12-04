param(
  [ValidateSet("Preflight", "Apply")]
  [string] $Mode = "Preflight"
)

$ErrorActionPreference = "Stop"
$databaseName = "crushify-production"
$applyConfirmation = "APPLY_SCHEMA_TO_crushify-production"
$scriptPath = Join-Path $PSScriptRoot "production-turso.ts"
$credentialNames = @(
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "CRUSHIFY_PRODUCTION_HOST_CONFIRM"
)
$runtimeNames = @(
  "DATABASE_PROVIDER",
  "ENVIRONMENT",
  "CRUSHIFY_MIGRATION_ENV"
)
$previousRuntimeValues = @{}
$secureToken = $null
$tokenPointer = [IntPtr]::Zero
$tokenPlainText = $null
$databaseUrl = $null
$exitCode = 1

try {
  $allEnvironmentNames = [Environment]::GetEnvironmentVariables("Process").Keys
  foreach ($name in $credentialNames) {
    if ($allEnvironmentNames -contains $name) {
      throw "A migration credential variable is already set. Start a clean PowerShell process."
    }
  }
  foreach ($name in $allEnvironmentNames) {
    if ($name -match "^(PREVIEW_|TURSO_STAGING_|CRUSHIFY_STAGING_|LOCAL_TEST_)") {
      throw "Preview, staging, or local-test settings are present. Start a clean PowerShell process."
    }
  }
  if ($allEnvironmentNames -contains "VERCEL_ENV") {
    throw "Do not run the Production migration tool inside a Vercel deployment environment."
  }

  foreach ($name in $runtimeNames) {
    $previousRuntimeValues[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
  }
  if ($previousRuntimeValues["DATABASE_PROVIDER"] -and
      $previousRuntimeValues["DATABASE_PROVIDER"] -ne "turso") {
    throw "DATABASE_PROVIDER must be unset or turso."
  }
  if ($previousRuntimeValues["ENVIRONMENT"] -and
      $previousRuntimeValues["ENVIRONMENT"] -ne "production") {
    throw "ENVIRONMENT must be unset or production."
  }
  if ($previousRuntimeValues["CRUSHIFY_MIGRATION_ENV"] -and
      $previousRuntimeValues["CRUSHIFY_MIGRATION_ENV"] -ne "production") {
    throw "CRUSHIFY_MIGRATION_ENV must be unset or production."
  }

  $typedDatabaseName = Read-Host "Type $databaseName to confirm the Production database"
  if ($typedDatabaseName -cne $databaseName) {
    throw "Production database confirmation did not match."
  }
  $databaseUrl = Read-Host "Enter the Production Turso database URL"
  try {
    $parsedDatabaseUrl = [Uri]::new($databaseUrl)
  } catch {
    throw "The supplied value is not a valid Turso database URL."
  }
  if ($parsedDatabaseUrl.Scheme -cne "libsql" -or
      -not $parsedDatabaseUrl.Host.EndsWith(".turso.io")) {
    throw "The supplied value is not a Turso libsql URL."
  }
  $hostnameConfirmation = Read-Host "Type the exact Production hostname shown in Turso Dashboard"
  if ($hostnameConfirmation.Trim().ToLowerInvariant() -cne
      $parsedDatabaseUrl.Host.ToLowerInvariant()) {
    throw "Production hostname confirmation did not match."
  }
  $secureToken = Read-Host "Enter the Production Turso auth token" -AsSecureString
  if ($secureToken.Length -eq 0) {
    throw "A Production Turso auth token is required."
  }

  $tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
  $tokenPlainText = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
  [Environment]::SetEnvironmentVariable("TURSO_DATABASE_URL", $databaseUrl, "Process")
  [Environment]::SetEnvironmentVariable("TURSO_AUTH_TOKEN", $tokenPlainText, "Process")
  [Environment]::SetEnvironmentVariable(
    "CRUSHIFY_PRODUCTION_HOST_CONFIRM",
    $hostnameConfirmation,
    "Process"
  )
  [Environment]::SetEnvironmentVariable("DATABASE_PROVIDER", "turso", "Process")
  [Environment]::SetEnvironmentVariable("ENVIRONMENT", "production", "Process")
  [Environment]::SetEnvironmentVariable("CRUSHIFY_MIGRATION_ENV", "production", "Process")

  $preflightArguments = @(
    "--experimental-strip-types",
    $scriptPath,
    "--preflight",
    "--confirm-database",
    $databaseName
  )
  $preflightOutput = & node @preflightArguments
  $preflightExitCode = $LASTEXITCODE
  if ($preflightExitCode -ne 0) {
    $preflightOutput | Write-Output
    $exitCode = $preflightExitCode
  } else {
    $preflightText = $preflightOutput -join [Environment]::NewLine
    $preflightText | Write-Output
    $preflightReport = $preflightText | ConvertFrom-Json
    if ($Mode -eq "Preflight" -or $preflightReport.state -eq "UP_TO_DATE") {
      $exitCode = 0
    } elseif ($preflightReport.state -notin @("EMPTY", "PARTIAL")) {
      throw "Production database state is not eligible for migration."
    } else {
      $typedApplyConfirmation = Read-Host "Type $applyConfirmation to apply all pending migrations"
      if ($typedApplyConfirmation -cne $applyConfirmation) {
        throw "Production apply confirmation did not match."
      }

      $applyArguments = @(
        "--experimental-strip-types",
        $scriptPath,
        "--apply",
        "--confirm-database",
        $databaseName,
        "--confirm-apply",
        $applyConfirmation
      )
      if ($preflightReport.state -eq "PARTIAL") {
        $nextVersion = [int]$preflightReport.appliedCount + 1
        $applyArguments += @("--confirm-resume-from", "$nextVersion")
      }
      $applyOutput = & node @applyArguments
      $applyOutput | Write-Output
      $exitCode = $LASTEXITCODE
    }
  }
} catch {
  [Console]::Error.WriteLine("Production migration wrapper failed; review the safe error code output.")
  $exitCode = 1
} finally {
  foreach ($name in $credentialNames) {
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
  }
  foreach ($name in $runtimeNames) {
    [Environment]::SetEnvironmentVariable(
      $name,
      $previousRuntimeValues[$name],
      "Process"
    )
  }
  if ($tokenPointer -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
  }
  if ($secureToken) {
    $secureToken.Dispose()
  }
  $tokenPlainText = $null
  $databaseUrl = $null
  $hostnameConfirmation = $null
}

exit $exitCode
