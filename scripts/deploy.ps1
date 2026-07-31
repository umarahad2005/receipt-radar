<#
  ReceiptRadar deploy script.

  Bundles the Lambda, uploads it, and applies the CloudFormation stack.
  Safe to run repeatedly - it is an idempotent `cloudformation deploy`.

  Usage:
    powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1
    powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -Region us-west-2

  Note on error handling: Windows PowerShell wraps a native executable's stderr
  lines in ErrorRecords, so `$ErrorActionPreference = 'Stop'` would turn any
  chatty-but-successful aws call - and any call we *expect* to fail, like a
  bucket existence probe - into a script-killing exception. So preference stays
  'Continue' and every aws call is checked explicitly via $LASTEXITCODE, while
  the cmdlets that must not fail silently carry -ErrorAction Stop.
#>

[CmdletBinding()]
param(
  [string]$Region    = 'us-east-1',
  [string]$StackName = 'receiptradar'
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "    $msg" -ForegroundColor DarkGray }
function Die($msg)  { Write-Host "`nERROR: $msg" -ForegroundColor Red; exit 1 }

# Runs the AWS CLI, returning stdout+stderr and the exit code, without letting
# PowerShell escalate native stderr into a terminating error.
function Invoke-Aws {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$CliArgs)
  $output = & aws @CliArgs 2>&1 | Out-String
  return [pscustomobject]@{ Output = $output.Trim(); Code = $LASTEXITCODE }
}

# ---------------------------------------------------------------- preflight

Step 'Checking AWS credentials'
if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
  Die 'The AWS CLI is not on PATH. Install it, then open a fresh shell.'
}
$who = Invoke-Aws sts get-caller-identity --output json --region $Region
if ($who.Code -ne 0) { Die "aws sts get-caller-identity failed:`n$($who.Output)`n`nRun ``aws configure`` first." }
$identity = $who.Output | ConvertFrom-Json
$accountId = $identity.Account
Ok "account $accountId as $($identity.Arn)"

# ---------------------------------------------------------------- build

Step 'Installing dependencies'
if (Test-Path 'node_modules') {
  Ok 'node_modules present, skipping'
} else {
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Die 'npm install failed.' }
}

Step 'Running tests'
npm test --silent
if ($LASTEXITCODE -ne 0) { Die 'Tests failed - refusing to deploy.' }
Ok 'green'

Step 'Bundling Lambda with esbuild'
if (Test-Path 'build') { Remove-Item 'build' -Recurse -Force -ErrorAction Stop }
New-Item -ItemType Directory 'build' -ErrorAction Stop | Out-Null

# A single bundled CJS file keeps the zip flat, which matters because
# Compress-Archive mangles nested directory separators on Windows PowerShell.
npx --yes esbuild src/index.js --bundle --platform=node --target=node22 --format=cjs --outfile=build/index.js --minify
if ($LASTEXITCODE -ne 0) { Die 'esbuild failed.' }
Copy-Item 'src/ui.html' 'build/ui.html' -ErrorAction Stop
Ok "bundle $([math]::Round((Get-Item 'build/index.js').Length / 1KB)) KB + ui.html $([math]::Round((Get-Item 'build/ui.html').Length / 1KB)) KB"

Step 'Zipping'
$zip = Join-Path $root 'build\lambda.zip'
Compress-Archive -Path 'build\index.js', 'build\ui.html' -DestinationPath $zip -Force -ErrorAction Stop
Ok "$([math]::Round((Get-Item $zip).Length / 1KB)) KB"

# ---------------------------------------------------------------- upload

$artifactBucket = "receiptradar-artifacts-$accountId-$Region"

Step "Ensuring artifact bucket $artifactBucket"
# list-buckets rather than head-bucket: it exits 0 whether or not the bucket
# exists, so absence is a normal answer instead of an error to swallow.
$found = Invoke-Aws s3api list-buckets --query "Buckets[?Name=='$artifactBucket'].Name" --output text
if ($found.Code -ne 0) { Die "Could not list buckets:`n$($found.Output)" }

if ($found.Output -eq $artifactBucket) {
  Ok 'exists'
} else {
  if ($Region -eq 'us-east-1') {
    # us-east-1 rejects an explicit LocationConstraint.
    $made = Invoke-Aws s3api create-bucket --bucket $artifactBucket --region $Region
  } else {
    $made = Invoke-Aws s3api create-bucket --bucket $artifactBucket --region $Region `
      --create-bucket-configuration "LocationConstraint=$Region"
  }
  if ($made.Code -ne 0) { Die "Could not create ${artifactBucket}:`n$($made.Output)" }
  Ok 'created'
}

# A fresh key on every deploy is what tells CloudFormation the code changed.
$codeKey = "lambda/receiptradar-$(Get-Date -Format 'yyyyMMdd-HHmmss').zip"

Step "Uploading $codeKey"
$up = Invoke-Aws s3 cp $zip "s3://$artifactBucket/$codeKey" --region $Region
if ($up.Code -ne 0) { Die "Upload failed:`n$($up.Output)" }
Ok 'done'

# ---------------------------------------------------------------- deploy

Step "Deploying stack $StackName (this takes a minute or two)"
aws cloudformation deploy `
  --template-file template.yaml `
  --stack-name $StackName `
  --region $Region `
  --capabilities CAPABILITY_IAM `
  --no-fail-on-empty-changeset `
  --parameter-overrides "CodeS3Bucket=$artifactBucket" "CodeS3Key=$codeKey"

if ($LASTEXITCODE -ne 0) {
  Write-Host "`nDeploy failed. Failure events:" -ForegroundColor Yellow
  $events = Invoke-Aws cloudformation describe-stack-events --stack-name $StackName --region $Region `
    --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" `
    --output text
  Write-Host $events.Output
  Die 'CloudFormation deploy failed.'
}

$out = Invoke-Aws cloudformation describe-stacks --stack-name $StackName --region $Region `
  --query "Stacks[0].Outputs[?OutputKey=='AppUrl'].OutputValue" --output text
if ($out.Code -ne 0) { Die "Could not read stack outputs:`n$($out.Output)" }
$appUrl = $out.Output

Write-Host "`n=====================================================" -ForegroundColor Green
Write-Host " ReceiptRadar is live" -ForegroundColor Green
Write-Host " $appUrl" -ForegroundColor Green
Write-Host "=====================================================`n" -ForegroundColor Green
