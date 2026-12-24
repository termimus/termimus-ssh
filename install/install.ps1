# Termimus installer for Windows 10/11 (Windows PowerShell 5.1 or later).
#
#   irm https://raw.githubusercontent.com/termimus/termimus-ssh/main/install/install.ps1 | iex
#
# Optional, set before running:
#   $env:TERMIMUS_VERSION = '0.10.0'   install this release instead of the latest
#   $env:TERMIMUS_UNINSTALL = '1'      remove Termimus (your saved data is kept)
#
# Running it again updates Termimus. The download is checked against the
# SHA-256 digest GitHub publishes for the release file.

# Everything runs in a child scope: `iex` shares the caller's session, so this
# must not change its preferences, and must `throw` instead of `exit`.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # the progress bar makes 5.1 downloads very slow
    $repo = 'termimus/termimus-ssh'

    if ($env:OS -ne 'Windows_NT') { throw 'This script is for Windows. Use install.sh on Linux and macOS.' }
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'Termimus needs 64-bit Windows.' }

    function Invoke-Installer($path, $arguments, [switch]$Elevate) {
        $options = @{ FilePath = $path; ArgumentList = $arguments; Wait = $true; PassThru = $true }
        if ($Elevate) { $options.Verb = 'RunAs' }
        $process = Start-Process @options
        # 3010: success, restart needed
        if ($process.ExitCode -notin 0, 3010) { throw "The installer failed with exit code $($process.ExitCode)." }
    }

    if (Get-Process -Name termimus -ErrorAction SilentlyContinue) {
        throw 'Termimus is running. Close it, then run this script again.'
    }

    $installed = @(Get-ItemProperty -ErrorAction SilentlyContinue -Path @(
            'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
            'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
        ) | Where-Object { $_.DisplayName -eq 'Termimus' })
    $msi = $installed | Where-Object { $_.WindowsInstaller -eq 1 } | Select-Object -First 1

    if ($env:TERMIMUS_UNINSTALL -eq '1') {
        if (-not $installed) { throw 'Termimus is not installed.' }
        foreach ($entry in $installed) {
            if ($entry.WindowsInstaller -eq 1) {
                Invoke-Installer 'msiexec.exe' "/x $($entry.PSChildName) /passive /norestart" -Elevate
            } else {
                Invoke-Installer $entry.UninstallString.Trim('"') '/S'
            }
        }
        Write-Host 'Termimus was removed. Your saved data was kept.'
        return
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $path = 'latest'
    if ($env:TERMIMUS_VERSION) { $path = 'tags/v' + $env:TERMIMUS_VERSION.TrimStart('v') }
    try {
        $release = Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$repo/releases/$path"
    } catch {
        throw "Could not read release '$path' from GitHub (wrong version, no network, or API rate limit): $_"
    }

    # Keep using the MSI if that is what is installed, or there would be two copies.
    $suffix = if ($msi) { '_x64_en-US.msi' } else { '_x64-setup.exe' }
    $asset = $release.assets | Where-Object { $_.name.EndsWith($suffix) } | Select-Object -First 1
    if (-not $asset) { throw "Release $($release.tag_name) has no Windows installer." }

    $dir = Join-Path ([IO.Path]::GetTempPath()) ('termimus-' + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $dir | Out-Null
    try {
        $file = Join-Path $dir (Split-Path -Leaf $asset.name)
        Write-Host "Downloading $($asset.name)"
        Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $file

        $actual = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
        if ($actual -ne $asset.digest) { throw "Checksum mismatch for $($asset.name), nothing was installed." }

        Write-Host "Installing Termimus $($release.tag_name)"
        if ($msi) {
            Invoke-Installer 'msiexec.exe' "/i `"$file`" /passive /norestart" -Elevate
        } else {
            Invoke-Installer $file '/S'
        }
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $dir -ErrorAction SilentlyContinue
    }
    Write-Host 'Done. Start Termimus from the Start menu.'
}
