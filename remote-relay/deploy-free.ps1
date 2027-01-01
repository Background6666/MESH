param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$relayDir = $PSScriptRoot
$configPath = Join-Path $relayDir 'wrangler.toml'
$suffix = ([Guid]::NewGuid().ToString('N').Substring(0, 8))
$workerName = "mesh-mobile-relay-$suffix"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js 没找到。请先安装 MESH 自带的 Node 运行环境，或把 node 加入 PATH。'
}

if ($DryRun) {
  Write-Output "Dry run: worker=$workerName; configuration=$configPath; no network or settings will be changed."
  exit 0
}

Write-Output '即将把 MESH 的加密手机中继部署到 Cloudflare Workers 免费方案。不会购买套餐，也不会开放电脑入站端口。'
Write-Output "本次会创建独立 Worker：$workerName"
Write-Output '需要在浏览器中登录并授权 Cloudflare；不要把登录信息或密钥发给任何人。'

$npx = (Get-Command npx.cmd -ErrorAction SilentlyContinue).Source
if (-not $npx) { throw '找不到 npx.cmd。请检查 Node.js 安装。' }

Push-Location $relayDir
$workerDeployed = $false
$configurationSaved = $false
try {
  & $npx --yes wrangler@4.102.0 whoami *> $null
  if ($LASTEXITCODE -ne 0) {
    Write-Output '需要先完成 Cloudflare 登录授权，正在打开官方登录流程。'
    & $npx --yes wrangler@4.102.0 login
    if ($LASTEXITCODE -ne 0) { throw 'Cloudflare 登录没有完成；没有部署 Worker，也没有更改本机配置。' }
  }

  $deployOutput = & $npx --yes wrangler@4.102.0 deploy --config $configPath --name $workerName 2>&1
  $deployOutput | ForEach-Object { Write-Output $_ }
  if ($LASTEXITCODE -ne 0) { throw 'Cloudflare Worker 部署失败；本机连接配置尚未更改。' }
  $workerDeployed = $true

  $relayUrl = $null
  foreach ($line in $deployOutput) {
    if ([string]$line -match 'https://[a-zA-Z0-9-]+\.[a-zA-Z0-9-]+\.workers\.dev') {
      $relayUrl = $Matches[0]
      break
    }
  }
  if (-not $relayUrl) { throw 'Worker 已部署，但无法从 Wrangler 输出识别 workers.dev 地址。请保留输出，手动核对后再配置；没有保存密钥。' }

  $tokenBytes = [byte[]]::new(32)
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($tokenBytes)
  $token = [Convert]::ToBase64String($tokenBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $token | & $npx --yes wrangler@4.102.0 secret put MESH_REMOTE_RELAY_TOKEN --config $configPath --name $workerName
  if ($LASTEXITCODE -ne 0) { throw 'Worker 已部署，但密钥设置失败。本机连接配置未更改；请在 Cloudflare 中删除这个临时 Worker 后重试。' }

  [Environment]::SetEnvironmentVariable('MESH_REMOTE_RELAY_URL', $relayUrl, 'User')
  [Environment]::SetEnvironmentVariable('MESH_REMOTE_RELAY_TOKEN', $token, 'User')
  $env:MESH_REMOTE_RELAY_URL = $relayUrl
  $env:MESH_REMOTE_RELAY_TOKEN = $token
  [Array]::Clear($tokenBytes, 0, $tokenBytes.Length)
  $token = $null
  $configurationSaved = $true

  Write-Output ''
  Write-Output '中继部署并配置完成。连接地址已保存到当前 Windows 用户环境变量，密钥不会显示在屏幕上。'
  Write-Output '下一步：完全退出并重新打开 MESH，让它读取新配置；然后在桌面端「手机远程」生成配对码，用手机扫描并在电脑上批准。'
  Write-Output '中继会转发加密消息，不能读取对话内容。不要把配对二维码发给别人。'
} finally {
  if ($workerDeployed -and -not $configurationSaved) {
    Write-Output '部署未完整结束，正在删除本脚本刚创建的临时 Worker。'
    & $npx --yes wrangler@4.102.0 delete --config $configPath --name $workerName --force *> $null
  }
  Pop-Location
}
