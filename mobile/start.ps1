[CmdletBinding()]
param(
    [ValidateSet('local', 'tailscale', 'wifi')] [string] $Network = 'local',
    [ValidateRange(1, 65535)] [int] $Port = 4317,
    [string] $Workspace,
    [string] $DataDir = (Join-Path $env:LOCALAPPDATA 'Trianon\mobile-history'),
    [string] $Origin,
    [switch] $ChooseNetwork
)

$ErrorActionPreference = 'Stop'

function Get-TailnetAddress {
    $cli = Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$cli) { return }
    try {
        $raw = & $cli.Source status --json 2>$null
        if ($LASTEXITCODE -ne 0) { return }
        $status = $raw -join [Environment]::NewLine | ConvertFrom-Json
        if ($status.BackendState -ne 'Running' -or !$status.Self.Online) { return }
        foreach ($address in $status.Self.TailscaleIPs) {
            $ip = [System.Net.IPAddress]::Parse($address)
            $octets = $ip.GetAddressBytes()
            if ($octets.Length -eq 4 -and $octets[0] -eq 100 -and $octets[1] -ge 64 -and $octets[1] -le 127) {
                return $ip.ToString()
            }
        }
    } catch {
        return
    }
}

function Get-WifiAddress {
    # InterfaceType 71 is IEEE 802.11. Require an active physical WLAN with
    # an IPv4 gateway so VPNs, disconnected radios and virtual NICs are excluded.
    $wireless = Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' -and $_.InterfaceType -eq 71 }
    $candidates = foreach ($adapter in $wireless) {
        $config = Get-NetIPConfiguration -InterfaceIndex $adapter.ifIndex
        if (!$config.IPv4DefaultGateway) { continue }
        $addresses = Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 |
            Where-Object { $_.AddressState -eq 'Preferred' -and !$_.SkipAsSource }
        foreach ($address in $addresses) {
            $octets = ([System.Net.IPAddress]::Parse($address.IPAddress)).GetAddressBytes()
            if ($octets[0] -eq 10 -or ($octets[0] -eq 192 -and $octets[1] -eq 168) -or
                ($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31)) {
                [pscustomobject]@{ IP = $address.IPAddress; Metric = $config.NetIPv4Interface.InterfaceMetric }
            }
        }
    }
    ($candidates | Sort-Object Metric | Select-Object -First 1).IP
}

try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$node) { throw '找不到 Node.js。请先安装 Node.js LTS，再重新打开启动器。' }
    $server = Join-Path $PSScriptRoot 'server.mjs'
    if (!(Test-Path -LiteralPath $server -PathType Leaf)) { throw '找不到 server.mjs，请将整个 mobile 文件夹解压后再运行。' }
    if ($ChooseNetwork -or $Network -eq 'tailscale') { $tailnet = Get-TailnetAddress }
    if ($ChooseNetwork) {
        Write-Host 'Trianon · 选择打开信箱的方式'
        if ($tailnet) {
            Write-Host "  1  Tailscale（$tailnet，手机与电脑连接同一私有网络）"
        } else {
            Write-Host '  1  Tailscale（当前未连接）'
        }
        Write-Host '  2  可信的同一 Wi-Fi（普通 HTTP，配对密钥和聊天内容未使用 TLS 加密）'
        Write-Host '  3  仅在这台电脑打开'
        $default = if ($tailnet) { '1' } else { '3' }
        $choice = Read-Host "输入 1、2 或 3，回车使用 $default"
        if (!$choice.Trim()) { $choice = $default }
        $Network = switch ($choice.Trim()) {
            '1' { 'tailscale' }
            '2' { 'wifi' }
            '3' { 'local' }
            default { throw '请输入菜单上的数字，再次启动即可重新选择。' }
        }
    }

    $listenAddress = switch ($Network) {
        'local' { '127.0.0.1' }
        'tailscale' {
            if (!$tailnet) { throw 'Tailscale 未连接。请先在电脑和手机上连接同一 tailnet，再重新启动。' }
            $tailnet
        }
        'wifi' {
            $address = Get-WifiAddress
            if (!$address) { throw '未找到带私有 IPv4 地址的活动无线网卡。请连接可信 Wi-Fi，或选择 Tailscale。' }
            $address
        }
    }
    if ($Origin -and $Network -ne 'local') { throw '-Origin 仅适用于本机回环地址前已有的 HTTPS 反向代理。' }

    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners | Where-Object { $_.Port -eq $Port -and $_.Address.ToString() -in @($listenAddress, '0.0.0.0', '::') }) {
        throw "地址 ${listenAddress}:$Port 已被占用。可回到已打开的窗口复制 Pair 链接，或通过 -Port 参数另选端口。"
    }
    if (!$Workspace) {
        $Workspace = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Trianon\Workspace'
        [void][IO.Directory]::CreateDirectory($Workspace)
    }
    if (!(Test-Path -LiteralPath $Workspace -PathType Container)) { throw "工作目录不存在：$Workspace" }
    $workspacePath = (Resolve-Path -LiteralPath $Workspace).ProviderPath
    $historyPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
    $parameters = @($server, '--host', $listenAddress, '--port', [string]$Port, '--workspace', $workspacePath, '--data-dir', $historyPath)
    if ($Origin) { $parameters += @('--origin', $Origin) }

    Write-Host "工作目录  $workspacePath"
    if ($Network -eq 'wifi') { Write-Host '手机需连接同一可信 Wi-Fi。此地址使用普通 HTTP。' }
    if ($Network -eq 'tailscale') { Write-Host '手机需连接同一 tailnet。HTTP 流量由 Tailscale 加密传输。' }
    Write-Host '请在浏览器打开下面的完整 Pair 链接。保留此窗口，按 Ctrl+C 结束。'
    & $node.Source @parameters
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine('Trianon · ' + $_.Exception.Message)
    exit 1
}
