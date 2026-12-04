# ViceClips Windows Download Helper
# Windows 10/11 x64. No administrator rights required.
# The helper polls ViceClips over HTTPS; it does not expose a port on your PC.
# First run pairs the dedicated host and installs an automatic background task.
param([switch]$Background)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$DefaultServerUrl = 'https://viceclips-web-production.up.railway.app'
$AppDir = Join-Path $env:LOCALAPPDATA 'ViceClips\WindowsWorker'
$BinDir = Join-Path $AppDir 'bin'
$JobsDir = Join-Path $AppDir 'jobs'
$ConfigPath = Join-Path $AppDir 'worker.json'
$TokenPath = Join-Path $AppDir 'worker-token.dpapi'
$TaskName = 'ViceClips Windows Host'
$InstalledScriptPath = Join-Path $AppDir 'Start-ViceClips-Worker.ps1'
$LogPath = Join-Path $AppDir 'worker.log'
$script:BackgroundMode = [bool]$Background
$YtDlpPath = Join-Path $BinDir 'yt-dlp.exe'
$DenoPath = Join-Path $BinDir 'deno.exe'
$FfmpegPath = Join-Path $BinDir 'ffmpeg.exe'
$FfprobePath = Join-Path $BinDir 'ffprobe.exe'

function Write-Status([string]$Message) {
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    Write-Host $line
    try {
        if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 5MB) {
            Move-Item -LiteralPath $LogPath -Destination ($LogPath + '.previous') -Force
        }
        Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
    } catch { }
}

function Save-ProtectedToken([string]$Token) {
    $secure = ConvertTo-SecureString $Token -AsPlainText -Force
    $encrypted = ConvertFrom-SecureString $secure
    Set-Content -LiteralPath $TokenPath -Value $encrypted -Encoding ASCII
}

function Read-ProtectedToken {
    if (-not (Test-Path -LiteralPath $TokenPath)) { return '' }
    try {
        $secure = Get-Content -LiteralPath $TokenPath -Raw | ConvertTo-SecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    } catch { return '' }
}

function Save-WorkerConfig([string]$ServerUrl, [string]$WorkerId) {
    @{ serverUrl = $ServerUrl; workerId = $WorkerId } |
        ConvertTo-Json |
        Set-Content -LiteralPath $ConfigPath -Encoding UTF8
}

function Invoke-ViceClipsApi {
    param(
        [Parameter(Mandatory=$true)][string]$Method,
        [Parameter(Mandatory=$true)][string]$Path,
        [object]$Body = $null,
        [switch]$NoAuth
    )
    $headers = @{}
    if (-not $NoAuth) { $headers['Authorization'] = 'Bearer ' + $script:WorkerToken }
    $parameters = @{
        Uri = $script:ServerUrl.TrimEnd('/') + $Path
        Method = $Method
        Headers = $headers
        TimeoutSec = 60
        ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
        $parameters.ContentType = 'application/json'
        $parameters.Body = ($Body | ConvertTo-Json -Depth 8 -Compress)
    }
    return Invoke-RestMethod @parameters
}

function Install-WorkerTools {
    New-Item -ItemType Directory -Force -Path $BinDir, $JobsDir | Out-Null

    if (-not (Test-Path -LiteralPath $YtDlpPath)) {
        Write-Status 'Downloading the official yt-dlp Windows executable...'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile $YtDlpPath
    }

    if (-not (Test-Path -LiteralPath $DenoPath)) {
        Write-Status 'Downloading the Deno JavaScript runtime...'
        $zip = Join-Path $AppDir 'deno.zip'
        $extract = Join-Path $AppDir 'deno-extract'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip' -OutFile $zip
        if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
        Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
        $deno = Get-ChildItem -LiteralPath $extract -Filter 'deno.exe' -Recurse | Select-Object -First 1
        if (-not $deno) { throw 'Deno archive did not contain deno.exe.' }
        Copy-Item -LiteralPath $deno.FullName -Destination $DenoPath -Force
        Remove-Item $zip, $extract -Recurse -Force
    }

    if (-not (Test-Path -LiteralPath $FfmpegPath) -or -not (Test-Path -LiteralPath $FfprobePath)) {
        Write-Status 'Downloading FFmpeg and FFprobe essentials for Windows...'
        $zip = Join-Path $AppDir 'ffmpeg.zip'
        $extract = Join-Path $AppDir 'ffmpeg-extract'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $zip
        if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
        Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
        $ffmpeg = Get-ChildItem -LiteralPath $extract -Filter 'ffmpeg.exe' -Recurse | Select-Object -First 1
        $ffprobe = Get-ChildItem -LiteralPath $extract -Filter 'ffprobe.exe' -Recurse | Select-Object -First 1
        if (-not $ffmpeg -or -not $ffprobe) { throw 'FFmpeg archive did not contain ffmpeg.exe and ffprobe.exe.' }
        Copy-Item -LiteralPath $ffmpeg.FullName -Destination $FfmpegPath -Force
        Copy-Item -LiteralPath $ffprobe.FullName -Destination $FfprobePath -Force
        Remove-Item $zip, $extract -Recurse -Force
    }

    Write-Status 'Downloader tools are ready.'
}

function Install-WorkerAutoStart {
    if (-not $PSCommandPath) { throw 'The original helper script path could not be resolved.' }
    New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination $InstalledScriptPath -Force

    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $powershellPath = Join-Path $PSHOME 'powershell.exe'
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $InstalledScriptPath + '" -Background'
    $action = New-ScheduledTaskAction -Execute $powershellPath -Argument $arguments -WorkingDirectory $AppDir
    # Interactive logon preserves this user's DPAPI token and normal outbound network access.
    # Keep the Windows account signed in (the screen may be locked) for 24/7 operation.
    $triggers = @((New-ScheduledTaskTrigger -AtLogOn -User $currentUser))
    $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $task = New-ScheduledTask -Action $action -Trigger $triggers -Principal $principal -Settings $settings
    Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null
    Write-Status 'Automatic sign-in startup is installed. The worker restarts when this Windows account signs in and after failures.'
    Start-ScheduledTask -TaskName $TaskName
}

function Connect-Worker {
    $script:WorkerToken = Read-ProtectedToken
    if ($script:WorkerToken) {
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path '/api/worker/heartbeat'
            Write-Status 'This Windows PC is already paired with ViceClips.'
            return
        } catch {
            Write-Status 'Saved pairing was rejected. A new pairing code is required.'
            $script:WorkerToken = ''
            Remove-Item -LiteralPath $TokenPath -Force -ErrorAction SilentlyContinue
            if ($script:BackgroundMode) {
                throw 'The saved Windows host pairing is no longer valid. Run the helper manually and pair this PC again.'
            }
        }
    }

    if ($script:BackgroundMode) {
        throw 'The Windows host has not been paired yet. Run the helper manually once to complete pairing.'
    }
    Write-Host ''
    Write-Host 'Open ViceClips in the website owner setup panel and copy the one-time pairing code.'
    $code = (Read-Host 'Enter the one-time pairing code').Trim().ToUpperInvariant()
    if ($code -notmatch '^[A-F0-9]{12}$') { throw 'The pairing code must contain 12 letters or numbers.' }
    $paired = Invoke-ViceClipsApi -Method 'POST' -Path '/api/worker/pair/exchange' -NoAuth -Body @{
        code = $code
        name = $env:COMPUTERNAME
    }
    if (-not $paired.workerToken) { throw 'ViceClips did not return a Windows helper token.' }
    $script:WorkerToken = [string]$paired.workerToken
    Save-ProtectedToken $script:WorkerToken
    Save-WorkerConfig $script:ServerUrl ([string]$paired.workerId)
    Write-Status ('Paired successfully as ' + [string]$paired.name + '.')
}

function Send-JobProgress {
    param([string]$JobId, [double]$Progress, [string]$Stage, [string]$Message)
    try {
        $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/jobs/' + $JobId + '/progress') -Body @{
            progress = [Math]::Min(99, [Math]::Max(0, $Progress))
            stage = $Stage
            message = $Message
        }
    } catch {
        Write-Status ('Progress update failed: ' + $_.Exception.Message)
    }
}

function Get-DownloadArguments($Job, [string]$OutputTemplate, [string]$PathFile) {
    $downloadArgs = @(
        '--no-playlist', '--force-ipv4', '--newline', '--progress', '--no-warnings',
        '--progress-template', 'download:VICECLIPS_PROGRESS %(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
        '--print-to-file', 'after_move:filepath', $PathFile,
        '--no-mtime', '--restrict-filenames', '--max-filesize', '1G',
        '--socket-timeout', '25', '--extractor-retries', '3', '--fragment-retries', '10', '--retries', '5',
        '--js-runtimes', ('deno:' + $DenoPath), '--remote-components', 'ejs:github',
        '--ffmpeg-location', $BinDir, '--output', $OutputTemplate
    )

    $isYouTube = ([string]$Job.url -match '^https?://([^/]+\.)?(youtube\.com|youtu\.be)(/|$)')
    if ($isYouTube) {
        $downloadArgs += @('--verbose', '--extractor-args', 'youtube:player_client=default')
    }

    if ($Job.audioOnly) {
        $downloadArgs += @('-f', 'ba/b', '-x', '--audio-format', [string]$Job.format)
        if ([string]$Job.audioQuality -in @('320','192','128') -and [string]$Job.format -in @('mp3','m4a','opus')) {
            $downloadArgs += @('--audio-quality', ([string]$Job.audioQuality + 'K'))
        }
        if ($Job.options.embedThumbnail -and [string]$Job.format -in @('mp3','m4a','opus','flac')) {
            $downloadArgs += '--embed-thumbnail'
        }
    } else {
        $height = switch ([string]$Job.quality) {
            '2160' { '2160' } '1440' { '1440' } '1080' { '1080' }
            '720' { '720' } '480' { '480' } '360' { '360' } default { '' }
        }
        if ($height) {
            $format = 'bestvideo[height<=' + $height + ']+bestaudio/best[height<=' + $height + ']'
        } else {
            $format = 'bestvideo*+bestaudio/best'
        }
        $sort = switch ([string]$Job.format) {
            'webm' { 'res,vcodec:vp9,acodec:opus,ext:webm' }
            'mkv' { 'res,vcodec,acodec' }
            default { 'res,vcodec:h264,acodec:aac,ext:mp4:m4a' }
        }
        $downloadArgs += @('-f', $format, '-S', $sort, '--merge-output-format', [string]$Job.format)
        if ([string]$Job.format -ne 'webm') { $downloadArgs += @('--remux-video', [string]$Job.format) }
        if ($Job.options.embedThumbnail -and [string]$Job.format -in @('mp4','mkv')) { $downloadArgs += '--embed-thumbnail' }
        if ($Job.options.writeSubtitles) {
            $languages = [string]$Job.options.subtitleLanguages
            if ($languages -notmatch '^[\w.*,-]{1,80}$') { throw 'Subtitle language selection is invalid.' }
            $downloadArgs += @('--write-subs', '--sub-langs', $languages, '--embed-subs')
        }
    }

    if ($Job.options.embedMetadata) { $downloadArgs += '--embed-metadata' }
    if ($Job.options.embedChapters) { $downloadArgs += '--embed-chapters' }
    if ($Job.options.sponsorBlock) { $downloadArgs += @('--sponsorblock-remove', 'sponsor') }
    $downloadArgs += @('--', [string]$Job.url)
    return ,$downloadArgs
}

function Invoke-DownloadJob($Job) {
    $jobId = [string]$Job.id
    $jobDir = Join-Path $JobsDir $jobId
    New-Item -ItemType Directory -Force -Path $jobDir | Out-Null
    $outputTemplate = Join-Path $jobDir '%(title).120B [%(id)s].%(ext)s'
    $pathFile = Join-Path $jobDir 'final-path.txt'
    $lastProgressSent = [DateTime]::MinValue

    try {
        Write-Status 'Starting a requested media download.'
        Send-JobProgress -JobId $jobId -Progress 1 -Stage 'Starting on Windows' -Message 'Connecting from this Windows PC'
        $arguments = Get-DownloadArguments -Job $Job -OutputTemplate $outputTemplate -PathFile $pathFile
        & $YtDlpPath @arguments 2>&1 | ForEach-Object {
            $line = [string]$_
            if ($line -match '^VICECLIPS_PROGRESS\s+([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)$') {
                $downloaded = 0.0
                $total = 0.0
                [void][double]::TryParse($Matches[1], [ref]$downloaded)
                [void][double]::TryParse($Matches[2], [ref]$total)
                if ($total -le 0) { [void][double]::TryParse($Matches[3], [ref]$total) }
                $progress = if ($total -gt 0) { [Math]::Min(99, ($downloaded / $total) * 100) } else { 0 }
                if ((Get-Date) - $lastProgressSent -gt [TimeSpan]::FromSeconds(2)) {
                    Send-JobProgress -JobId $jobId -Progress $progress -Stage 'Downloading on Windows' -Message ('Downloaded ' + [Math]::Round($progress) + '%')
                    $lastProgressSent = Get-Date
                }
            } elseif ($line -match '^\[Merger\]') {
                Send-JobProgress -JobId $jobId -Progress 99 -Stage 'Merging video and audio' -Message 'Finalizing the media file'
            }
        }
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            throw ('yt-dlp exited with code ' + $exitCode + '. YouTube or the source may still require sign-in or deny this network.')
        }

        $finalPath = ''
        if (Test-Path -LiteralPath $pathFile) { $finalPath = (Get-Content -LiteralPath $pathFile -Raw).Trim() }
        if (-not $finalPath -or -not (Test-Path -LiteralPath $finalPath)) {
            $extensions = if ($Job.audioOnly) { @('.mp3','.m4a','.opus','.flac','.wav') } else { @('.mp4','.webm','.mkv') }
            $candidate = Get-ChildItem -LiteralPath $jobDir -File |
                Where-Object { $extensions -contains $_.Extension.ToLowerInvariant() -and $_.Name -notlike '*.part' } |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if ($candidate) { $finalPath = $candidate.FullName }
        }
        if (-not $finalPath -or -not (Test-Path -LiteralPath $finalPath)) { throw 'yt-dlp finished without producing a media file.' }

        $check = & $FfprobePath -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 $finalPath 2>&1
        if ($LASTEXITCODE -ne 0) { throw 'FFprobe could not validate the downloaded media file.' }
        $file = Get-Item -LiteralPath $finalPath
        if ($file.Length -lt 1 -or $file.Length -gt 1GB) { throw 'The downloaded file is empty or exceeds the 1 GB ViceClips limit.' }

        Send-JobProgress -JobId $jobId -Progress 99 -Stage 'Uploading to ViceClips' -Message 'Sending the finished file to your workspace'
        $encodedName = [Uri]::EscapeDataString($file.Name)
        $uploadUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/jobs/' + $jobId + '/file'
        $uploadHeaders = @{
            Authorization = 'Bearer ' + $script:WorkerToken
            'X-ViceClips-Filename' = $encodedName
        }
        $uploaded = Invoke-WebRequest -UseBasicParsing -Uri $uploadUri -Method Put -Headers $uploadHeaders -ContentType 'application/octet-stream' -InFile $finalPath -TimeoutSec 1800
        if ($uploaded.StatusCode -lt 200 -or $uploaded.StatusCode -ge 300) { throw 'ViceClips did not accept the completed file upload.' }
        Write-Status ('Completed: ' + $file.Name)
    } catch {
        $message = $_.Exception.Message
        if ($message -match 'Sign in to confirm|LOGIN_REQUIRED|not a bot') {
            $message = 'YouTube still requires sign-in or blocks this Windows network. The helper does not collect Google cookies.'
        }
        Write-Status ('Job failed: ' + $message)
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/jobs/' + $jobId + '/fail') -Body @{ error = $message }
        } catch { Write-Status 'Could not report the failure to ViceClips.' }
    } finally {
        Remove-Item -LiteralPath $jobDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

try {
    if (-not $IsWindows -and $env:OS -ne 'Windows_NT') { throw 'This helper is for Windows 10 or Windows 11.' }
    if ([Environment]::Is64BitOperatingSystem -ne $true) { throw 'This helper requires 64-bit Windows.' }
    New-Item -ItemType Directory -Force -Path $AppDir | Out-Null

    # The downloaded helper is configured by the ViceClips website that served it.
    # Do not silently reuse a saved URL from a previous host; the worker must pair
    # with the same backend that issued the one-time pairing code.
    $script:ServerUrl = $DefaultServerUrl.TrimEnd('/')
    if (Test-Path -LiteralPath $ConfigPath) {
        try {
            $saved = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
            if ($saved.serverUrl -and ([string]$saved.serverUrl).TrimEnd('/') -ne $script:ServerUrl) {
                Write-Status ('Switching this helper from ' + [string]$saved.serverUrl + ' to ' + $script:ServerUrl + '. A new pairing code will be required.')
            }
        } catch { }
    }

    Connect-Worker
    Install-WorkerTools

    if (-not $Background) {
        Install-WorkerAutoStart
        Write-Status 'The central Windows host is now installed as a background task.'
        Write-Status 'You can close this PowerShell window. Website visitors do not need to install anything.'
        exit 0
    }

    Write-Status 'ViceClips central Windows host is running in the background.'
    while ($true) {
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path '/api/worker/heartbeat'
            $next = Invoke-ViceClipsApi -Method 'GET' -Path '/api/worker/next'
            if ($next.job) {
                Invoke-DownloadJob $next.job
            } else {
                Start-Sleep -Seconds 3
            }
        } catch {
            Write-Status ('Connection issue: ' + $_.Exception.Message)
            Start-Sleep -Seconds 8
        }
    }
} catch {
    Write-Status ('ViceClips Windows host could not start: ' + $_.Exception.Message)
    if (-not $Background) {
        Write-Host 'See the message above, then close this window.'
        Read-Host 'Press Enter to exit' | Out-Null
    }
    exit 1
}
