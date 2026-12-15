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


function Invoke-HighlightScan($Job) {
    $jobId = [string]$Job.id
    $jobDir = Join-Path $JobsDir ('highlight-' + $jobId)
    New-Item -ItemType Directory -Force -Path $jobDir | Out-Null
    $sourcePath = Join-Path $jobDir 'source.mp4'
    try {
        Write-Status 'Scanning video for visual scene changes.'
        $headers = @{ Authorization = 'Bearer ' + $script:WorkerToken }
        $sourceUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/highlights/' + $jobId + '/source'
        Invoke-WebRequest -UseBasicParsing -Uri $sourceUri -Method Get -Headers $headers -OutFile $sourcePath -TimeoutSec 1800

        $durationText = (& $FfprobePath -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 $sourcePath 2>&1 | Select-Object -Last 1)
        $duration = 0.0
        $parsed = [double]::TryParse([string]$durationText, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$duration)
        if (-not $parsed -or $duration -le 0) { throw 'FFprobe could not read the source video duration.' }

        $sceneTimes = New-Object 'System.Collections.Generic.List[double]'
        $filter = "select='gt(scene,0.22)',showinfo"
        Send-WorkerTaskProgress -Path ('/api/worker/highlights/' + $jobId + '/progress') -Progress 12 -Message 'Scanning scene changes on your Windows PC'
        & $FfmpegPath -hide_banner -i $sourcePath -vf $filter -an -f null NUL 2>&1 | ForEach-Object {
            $line = [string]$_
            if ($line -match 'pts_time:([0-9]+(?:\.[0-9]+)?)') {
                $time = 0.0
                if ([double]::TryParse($Matches[1], [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$time)) {
                    if ($time -ge 0 -and $time -le $duration -and $sceneTimes.Count -lt 1200) {
                        $sceneTimes.Add([Math]::Round($time, 3))
                    }
                }
            }
        }
        if ($LASTEXITCODE -ne 0) { throw 'FFmpeg could not scan the source video for scene changes.' }

        Send-WorkerTaskProgress -Path ('/api/worker/highlights/' + $jobId + '/progress') -Progress 88 -Message 'Ranking candidate moments'
        $result = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/highlights/' + $jobId + '/result') -Body @{
            duration = $duration
            sceneTimes = @($sceneTimes.ToArray())
        }
        Write-Status ('Visual scan complete. Candidate moments: ' + [string]$result.suggestions)
    } catch {
        $message = $_.Exception.Message
        Write-Status ('Highlight scan failed: ' + $message)
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/highlights/' + $jobId + '/fail') -Body @{ error = $message }
        } catch { Write-Status 'Could not report the highlight scan failure.' }
    } finally {
        Remove-Item -LiteralPath $jobDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}


function Invoke-Transcription($Job) {
    $jobId = [string]$Job.id
    $jobDir = Join-Path $JobsDir ('transcription-' + $jobId)
    New-Item -ItemType Directory -Force -Path $jobDir | Out-Null
    $sourcePath = Join-Path $jobDir 'source.mp4'
    try {
        Write-Status 'Preparing timestamped speech transcription with the AI provider.'
        $headers = @{ Authorization = 'Bearer ' + $script:WorkerToken }
        $sourceUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/transcriptions/' + $jobId + '/source'
        Invoke-WebRequest -UseBasicParsing -Uri $sourceUri -Method Get -Headers $headers -OutFile $sourcePath -TimeoutSec 1800

        $durationText = (& $FfprobePath -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 $sourcePath 2>&1 | Select-Object -Last 1)
        $duration = 0.0
        $parsed = [double]::TryParse([string]$durationText, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$duration)
        if (-not $parsed -or $duration -le 0) { throw 'FFprobe could not read the source video duration.' }

        $pattern = Join-Path $jobDir 'audio-%03d.flac'
        & $FfmpegPath -hide_banner -loglevel error -y -i $sourcePath -map 0:a:0 -vn -ac 1 -ar 16000 -c:a flac -compression_level 5 -f segment -segment_time 180 -reset_timestamps 1 $pattern 2>&1 | ForEach-Object { }
        if ($LASTEXITCODE -ne 0) { throw 'FFmpeg could not extract the source audio. Make sure the video contains an audio track.' }
        $chunks = @(Get-ChildItem -LiteralPath $jobDir -Filter 'audio-*.flac' -File | Sort-Object Name)
        if ($chunks.Count -lt 1) { throw 'No audio chunks were created from this video.' }
        if ($chunks.Count -gt 360) { throw 'This source is too long for one transcription job. Split it into shorter videos.' }

        $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/transcriptions/' + $jobId + '/progress') -Body @{
            duration = $duration
            chunkCount = $chunks.Count
            message = 'Audio extracted. Starting timestamped speech recognition.'
        }
        $index = 0
        foreach ($chunk in $chunks) {
            $offset = [Math]::Min($duration, $index * 180)
            $chunkHeaders = @{
                Authorization = 'Bearer ' + $script:WorkerToken
                'X-ViceClips-Chunk-Index' = [string]$index
                'X-ViceClips-Chunk-Offset-Seconds' = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', $offset)
            }
            Write-Status ('Transcribing audio segment ' + ($index + 1) + ' of ' + $chunks.Count + '.')
            $chunkUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/transcriptions/' + $jobId + '/chunks'
            $result = Invoke-WebRequest -UseBasicParsing -Uri $chunkUri -Method Post -Headers $chunkHeaders -ContentType 'application/octet-stream' -InFile $chunk.FullName -TimeoutSec 240
            $response = $result.Content | ConvertFrom-Json
            if (-not $response.ok) { throw 'The speech service rejected audio segment ' + ($index + 1) + '.' }
            $index++
        }
        $completed = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/transcriptions/' + $jobId + '/complete')
        Write-Status ('Speech transcription complete. Timestamped words: ' + [string]$completed.words)
    } catch {
        $message = $_.Exception.Message
        Write-Status ('Speech transcription failed: ' + $message)
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/transcriptions/' + $jobId + '/fail') -Body @{ error = $message }
        } catch { Write-Status 'Could not report the transcription failure.' }
    } finally {
        Remove-Item -LiteralPath $jobDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Send-WorkerTaskProgress {
    param(
        [Parameter(Mandatory=$true)][string]$Path,
        [Parameter(Mandatory=$true)][double]$Progress,
        [Parameter(Mandatory=$true)][string]$Message
    )
    try {
        $null = Invoke-ViceClipsApi -Method 'POST' -Path $Path -Body @{
            progress = [Math]::Min(99, [Math]::Max(0, $Progress))
            message = $Message
        }
    } catch { Write-Status ('Task progress update failed: ' + $_.Exception.Message) }
}

function ConvertTo-FfmpegFilterPath([string]$Value) {
    $result = $Value.Replace('\', '/')
    $result = $result.Replace(':', '\:')
    $result = $result.Replace("'", "\'")
    return $result
}

function Invoke-ClipJob($Job) {
    $jobId = [string]$Job.id
    $jobDir = Join-Path $JobsDir ('clip-' + $jobId)
    New-Item -ItemType Directory -Force -Path $jobDir | Out-Null
    $extension = [IO.Path]::GetExtension([string]$Job.sourceFilename).ToLowerInvariant()
    if ($extension -notin @('.mp4','.webm','.mkv')) { $extension = '.mp4' }
    $sourcePath = Join-Path $jobDir ('source' + $extension)
    $outputPath = Join-Path $jobDir 'ViceClips.mp4'
    try {
        Write-Status 'Rendering a requested short-form clip locally.'
        $headers = @{ Authorization = 'Bearer ' + $script:WorkerToken }
        $sourceUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/source'
        Invoke-WebRequest -UseBasicParsing -Uri $sourceUri -Method Get -Headers $headers -OutFile $sourcePath -TimeoutSec 1800

        $brollPath = ''
        if (-not [string]::IsNullOrWhiteSpace([string]$Job.brollSourceId)) {
            $brollExtension = [IO.Path]::GetExtension([string]$Job.brollSourceFilename).ToLowerInvariant()
            if ($brollExtension -notin @('.mp4','.webm','.mkv')) { $brollExtension = '.mp4' }
            $brollPath = Join-Path $jobDir ('broll' + $brollExtension)
            $brollUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/broll-source'
            Invoke-WebRequest -UseBasicParsing -Uri $brollUri -Method Get -Headers $headers -OutFile $brollPath -TimeoutSec 1800
            if (-not (Test-Path -LiteralPath $brollPath) -or (Get-Item -LiteralPath $brollPath).Length -lt 12) {
                throw 'The selected B-roll source could not be downloaded to the Windows host.'
            }
        }

        $voiceoverPath = ''
        if (-not [string]::IsNullOrWhiteSpace([string]$Job.voiceoverAssetId)) {
            $voiceoverPath = Join-Path $jobDir 'voiceover.wav'
            $voiceoverUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/voiceover-source'
            Invoke-WebRequest -UseBasicParsing -Uri $voiceoverUri -Method Get -Headers $headers -OutFile $voiceoverPath -TimeoutSec 180
            if (-not (Test-Path -LiteralPath $voiceoverPath) -or (Get-Item -LiteralPath $voiceoverPath).Length -lt 128) {
                throw 'The selected voiceover audio could not be downloaded to the Windows host.'
            }
        }

        $captionPath = Join-Path $jobDir 'captions.ass'
        if (-not [string]::IsNullOrWhiteSpace([string]$Job.transcriptionId)) {
            $captionUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/captions'
            Invoke-WebRequest -UseBasicParsing -Uri $captionUri -Method Get -Headers $headers -OutFile $captionPath -TimeoutSec 120
            if (-not (Test-Path -LiteralPath $captionPath) -or (Get-Item -LiteralPath $captionPath).Length -lt 100) {
                throw 'ViceClips did not return a valid caption track.'
            }
        }

        $reframePoints = @()
        if ($Job.smartReframe -eq $true) {
            try {
                $clipDuration = [double]$Job.end - [double]$Job.start
                $sampleRelativeTimes = @([Math]::Max(0.05, $clipDuration * 0.15), ($clipDuration * 0.5), [Math]::Max(0.1, $clipDuration * 0.85))
                $framePayload = @()
                for ($frameIndex = 0; $frameIndex -lt $sampleRelativeTimes.Count; $frameIndex++) {
                    $relativeTime = [double]$sampleRelativeTimes[$frameIndex]
                    $absoluteTime = [double]$Job.start + $relativeTime
                    $framePath = Join-Path $jobDir ('reframe-' + $frameIndex + '.jpg')
                    & $FfmpegPath -hide_banner -loglevel error -y -ss $absoluteTime -i $sourcePath -frames:v 1 -vf 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2' -q:v 5 $framePath 2>&1 | ForEach-Object { }
                    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $framePath)) {
                        $encoded = [Convert]::ToBase64String([IO.File]::ReadAllBytes($framePath))
                        $framePayload += @{ time = $relativeTime; imageBase64 = $encoded }
                    }
                }
                if ($framePayload.Count -ge 2) {
                    Write-Status 'Asking the vision model for sampled subject positions.'
                    $visionHeaders = @{ Authorization = 'Bearer ' + $script:WorkerToken }
                    $visionUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/reframe'
                    $visionBody = @{ frames = @($framePayload) } | ConvertTo-Json -Depth 8 -Compress
                    $visionResponse = Invoke-WebRequest -UseBasicParsing -Uri $visionUri -Method Post -Headers $visionHeaders -ContentType 'application/json' -Body $visionBody -TimeoutSec 180
                    $visionResult = $visionResponse.Content | ConvertFrom-Json
                    if ($visionResult.ok -and $visionResult.points) {
                        $reframePoints = @($visionResult.points | Sort-Object { [double]$_.time })
                        Write-Status ('AI Reframe received ' + $reframePoints.Count + ' subject positions.')
                    }
                } else {
                    Write-Status 'AI Reframe could not sample enough frames; using the selected manual focus.'
                }
            } catch {
                Write-Status ('AI Reframe failed; using the selected manual focus instead: ' + $_.Exception.Message)
                $reframePoints = @()
            }
        }

        $size = switch ([string]$Job.aspectRatio) {
            '1:1'  { @(1080,1080) }
            '16:9' { @(1920,1080) }
            default { @(1080,1920) }
        }
        $width = [int]$size[0]
        $height = [int]$size[1]
        if ([string]$Job.layout -eq 'fit') {
            $videoFilter = "scale=\${width}:\${height}:force_original_aspect_ratio=decrease,pad=\${width}:\${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
        } else {
            $focusPercent = 50.0
            if ($null -ne $Job.focalX) {
                $parsedFocus = 0.0
                if ([double]::TryParse([string]$Job.focalX, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsedFocus)) {
                    $focusPercent = [Math]::Max(0.0, [Math]::Min(100.0, $parsedFocus))
                }
            }
            if ($reframePoints.Count -ge 2) {
                $points = @($reframePoints | Sort-Object { [double]$_.time })
                $first = $points[0]
                $last = $points[$points.Count - 1]
                $p0 = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0.0, [Math]::Min(1.0, [double]$first.centerX)))
                $p1 = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0.0, [Math]::Min(1.0, [double]$last.centerX)))
                $clipDuration = [double]$Job.end - [double]$Job.start
                if ($points.Count -ge 3) {
                    $middle = $points[1]
                    $pm = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0.0, [Math]::Min(1.0, [double]$middle.centerX)))
                    $split = [Math]::Max(0.05, [Math]::Min($clipDuration - 0.05, [double]$middle.time))
                    $splitText = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', $split)
                    $leftExpression = $p0 + '+(' + $pm + '-' + $p0 + ')*t/' + $splitText
                    $rightExpression = $pm + '+(' + $p1 + '-' + $pm + ')*(t-' + $splitText + ')/' + [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0.05, $clipDuration - $split))
                    $focusExpression = 'if(lt(t,' + $splitText + '),' + $leftExpression + ',' + $rightExpression + ')'
                } else {
                    $focusExpression = $p0 + '+(' + $p1 + '-' + $p0 + ')*t/' + [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0.05, $clipDuration))
                }
                $focusExpression = $focusExpression.Replace(',', '\,')
                $cropX = 'max(0\,min(iw-ow\,iw*(' + $focusExpression + ')-ow/2))'
            } else {
                $focusFactor = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', ($focusPercent / 100.0))
                $cropX = '(iw-ow)*' + $focusFactor
            }
            $videoFilter = "scale=\${width}:\${height}:force_original_aspect_ratio=increase,crop=\${width}:\${height}:\${cropX}:(ih-oh)/2,setsar=1"
        }

        if (-not [string]::IsNullOrWhiteSpace([string]$Job.transcriptionId)) {
            $safeAss = ConvertTo-FfmpegFilterPath $captionPath
            $videoFilter += ",subtitles='$safeAss'"
        }

        $overlayText = [string]$Job.overlayText
        if (-not [string]::IsNullOrWhiteSpace($overlayText)) {
            $captionPath = Join-Path $jobDir 'overlay.txt'
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            [IO.File]::WriteAllText($captionPath, $overlayText, $utf8)
            $fontPath = Join-Path $env:WINDIR 'Fonts\arialbd.ttf'
            if (-not (Test-Path -LiteralPath $fontPath)) { $fontPath = Join-Path $env:WINDIR 'Fonts\arial.ttf' }
            $safeCaption = ConvertTo-FfmpegFilterPath $captionPath
            $safeFont = ConvertTo-FfmpegFilterPath $fontPath
            $color = [string]$Job.overlayColor
            if ($color -notmatch '^#[0-9a-fA-F]{6}$') { $color = '#ffffff' }
            $ffmpegColor = '0x' + $color.Substring(1)
            $drawText = "drawtext=fontfile='$safeFont':textfile='$safeCaption':fontcolor=$ffmpegColor:fontsize=54:borderw=3:bordercolor=black:box=1:boxcolor=black@0.42:boxborderw=16:x=(w-text_w)/2:y=h*0.78"
            $videoFilter += ',' + $drawText
        }

        $clipDuration = [double]$Job.end - [double]$Job.start
        $clipDurationText = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', $clipDuration)
        $arguments = @(
            '-hide_banner','-y',
            '-ss',[string]$Job.start,
            '-i',$sourcePath
        )
        $brollInputIndex = -1
        $voiceoverInputIndex = -1
        $nextInputIndex = 1
        if (-not [string]::IsNullOrWhiteSpace($brollPath)) {
            $brollSourceStart = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0, [double]$Job.brollSourceStart))
            $arguments += @('-ss',$brollSourceStart,'-i',$brollPath)
            $brollInputIndex = $nextInputIndex
            $nextInputIndex++
        }
        if (-not [string]::IsNullOrWhiteSpace($voiceoverPath)) {
            $arguments += @('-i',$voiceoverPath)
            $voiceoverInputIndex = $nextInputIndex
            $nextInputIndex++
        }
        $arguments += @('-t',$clipDurationText)

        if ($brollInputIndex -ge 0 -or $voiceoverInputIndex -ge 0) {
            $filterParts = New-Object 'System.Collections.Generic.List[string]'
            if ($brollInputIndex -ge 0) {
                $brollWidth = [Math]::Max(240, [int]($width / 3))
                $brollAt = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', [Math]::Max(0, [double]$Job.brollAt))
                $brollEnd = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', ([double]$Job.brollAt + [double]$Job.brollDuration))
                $filterParts.Add('[0:v]' + $videoFilter + '[base]')
                $filterParts.Add('[' + $brollInputIndex + ':v]scale=' + $brollWidth + ':-2[insert]')
                $filterParts.Add("[base][insert]overlay=x=main_w-overlay_w-40:y=140:enable='between(t\," + $brollAt + "\," + $brollEnd + ")'[vout]")
            } else {
                $filterParts.Add('[0:v]' + $videoFilter + '[vout]')
            }

            if ($voiceoverInputIndex -ge 0) {
                $voiceoverAtMs = [Math]::Max(0, [int]([double]$Job.voiceoverAt * 1000))
                $voiceoverAtText = [string]$voiceoverAtMs
                $voiceoverVolume = [Math]::Max(0.0, [Math]::Min(2.0, [double]$Job.voiceoverVolume))
                $volumeText = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.##}', $voiceoverVolume)
                $mainAudio = & $FfprobePath -v error -select_streams a:0 -show_entries stream=codec_type -of default=noprint_wrappers=1:nokey=1 $sourcePath 2>$null
                if ([string]$mainAudio -match 'audio') {
                    if ($Job.audioEnhance -eq $true) {
                        $filterParts.Add('[0:a]highpass=f=80,lowpass=f=15000,afftdn=nr=10:nf=-25:tn=1,volume=0.35[mainaudio]')
                    } else {
                        $filterParts.Add('[0:a]volume=0.35[mainaudio]')
                    }
                    $filterParts.Add("[" + $voiceoverInputIndex + ":a]adelay=" + $voiceoverAtText + "|" + $voiceoverAtText + ",volume=" + $volumeText + "[voiceaudio]")
                    if ($Job.audioEnhance -eq $true) {
                        $filterParts.Add('[mainaudio][voiceaudio]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-16:LRA=11:TP=-1.5[aout]')
                    } else {
                        $filterParts.Add('[mainaudio][voiceaudio]amix=inputs=2:duration=first:dropout_transition=2[aout]')
                    }
                } else {
                    if ($Job.audioEnhance -eq $true) {
                        $filterParts.Add("[" + $voiceoverInputIndex + ":a]adelay=" + $voiceoverAtText + "|" + $voiceoverAtText + ",volume=" + $volumeText + ",loudnorm=I=-16:LRA=11:TP=-1.5[aout]")
                    } else {
                        $filterParts.Add("[" + $voiceoverInputIndex + ":a]adelay=" + $voiceoverAtText + "|" + $voiceoverAtText + ",volume=" + $volumeText + "[aout]")
                    }
                }
            }

            $filterGraph = [string]::Join(';', $filterParts)
            $arguments += @('-filter_complex',$filterGraph,'-map','[vout]')
            if ($voiceoverInputIndex -ge 0) {
                $arguments += @('-map','[aout]')
            } else {
                $arguments += @('-map','0:a?')
            }
        } else {
            $arguments += @('-vf',$videoFilter)
        }

        $arguments += @('-c:v','libx264','-preset','veryfast','-crf','21')
        if ($voiceoverInputIndex -ge 0 -or $Job.audioEnhance -eq $true) {
            $arguments += @('-c:a','aac','-b:a','160k')
        } else {
            $arguments += @('-c:a','aac','-b:a','160k')
        }
        if ($Job.audioEnhance -eq $true -and $voiceoverInputIndex -lt 0) { $arguments += @('-af','highpass=f=80,lowpass=f=15000,afftdn=nr=10:nf=-25:tn=1,loudnorm=I=-16:LRA=11:TP=-1.5') }
        $arguments += @('-movflags','+faststart',$outputPath)

        Send-WorkerTaskProgress -Path ('/api/worker/clips/' + $jobId + '/progress') -Progress 15 -Message 'Preparing video layout'
        & $FfmpegPath @arguments 2>&1 | ForEach-Object { }
        if ($LASTEXITCODE -ne 0) { throw 'FFmpeg could not render this clip. Check the source format and available disk space.' }
        $file = Get-Item -LiteralPath $outputPath -ErrorAction Stop
        if ($file.Length -lt 12 -or $file.Length -gt 1GB) { throw 'The rendered clip is empty or larger than the 1 GB limit.' }
        $probe = & $FfprobePath -v error -select_streams v:0 -show_entries stream=codec_type -of default=noprint_wrappers=1:nokey=1 $outputPath 2>&1
        if ($LASTEXITCODE -ne 0 -or [string]$probe -notmatch 'video') { throw 'FFprobe could not validate the rendered clip.' }

        # Create a share-ready thumbnail from the finished clip before marking the MP4 complete.
        try {
            $thumbnailPath = Join-Path $jobDir 'thumbnail.jpg'
            $thumbnailTime = $null
            if ($null -ne $Job.thumbnailTime) {
                $parsedThumbnailTime = 0.0
                if ([double]::TryParse([string]$Job.thumbnailTime, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsedThumbnailTime)) {
                    $thumbnailTime = $parsedThumbnailTime
                }
            }
            if ($null -eq $thumbnailTime) { $thumbnailTime = $clipDuration * 0.42 }
            $thumbnailTime = [Math]::Max(0.1, [Math]::Min($clipDuration - 0.1, [double]$thumbnailTime))
            $thumbnailTimeText = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', $thumbnailTime)
            $thumbnailFilter = 'scale=iw:ih,setsar=1'
            $thumbnailTitle = [string]$Job.thumbnailText
            if (-not [string]::IsNullOrWhiteSpace($thumbnailTitle)) {
                $thumbnailTitlePath = Join-Path $jobDir 'thumbnail-title.txt'
                $utf8 = New-Object System.Text.UTF8Encoding($false)
                [IO.File]::WriteAllText($thumbnailTitlePath, $thumbnailTitle, $utf8)
                $thumbnailFont = Join-Path $env:WINDIR 'Fonts\arialbd.ttf'
                if (-not (Test-Path -LiteralPath $thumbnailFont)) { $thumbnailFont = Join-Path $env:WINDIR 'Fonts\arial.ttf' }
                $safeThumbnailTitle = ConvertTo-FfmpegFilterPath $thumbnailTitlePath
                $safeThumbnailFont = ConvertTo-FfmpegFilterPath $thumbnailFont

                $thumbnailStyle = [string]$Job.thumbnailStyle
                $thumbnailFontSize = 64
                $thumbnailBorder = 4
                $thumbnailBox = '1'
                $thumbnailBoxColor = 'black@0.55'
                $thumbnailBorderColor = 'black'
                $thumbnailY = 'h*0.70'
                switch ($thumbnailStyle) {
                    'podcast' {
                        $thumbnailFontSize = 48
                        $thumbnailBorder = 2
                        $thumbnailBox = '1'
                        $thumbnailBoxColor = 'black@0.48'
                        $thumbnailY = 'h*0.76'
                    }
                    'neon' {
                        $thumbnailFontSize = 72
                        $thumbnailBorder = 5
                        $thumbnailBox = '1'
                        $thumbnailBoxColor = 'black@0.72'
                        $thumbnailBorderColor = '0xB56CFF'
                        $thumbnailY = 'h*0.68'
                    }
                    'clean' {
                        $thumbnailFontSize = 56
                        $thumbnailBorder = 3
                        $thumbnailBox = '1'
                        $thumbnailBoxColor = 'black@0.30'
                        $thumbnailY = 'h*0.78'
                    }
                    'minimal' {
                        $thumbnailFontSize = 52
                        $thumbnailBorder = 3
                        $thumbnailBox = '0'
                        $thumbnailBoxColor = 'black@0'
                        $thumbnailY = 'h*0.80'
                    }
                    default {
                        $thumbnailFontSize = 68
                        $thumbnailBorder = 5
                        $thumbnailBox = '1'
                        $thumbnailBoxColor = 'black@0.62'
                        $thumbnailY = 'h*0.70'
                    }
                }
                $thumbnailColor = [string]$Job.thumbnailColor
                if ($thumbnailColor -notmatch '^[#][a-fA-F0-9]{6}$') { $thumbnailColor = '#ffffff' }
                $thumbnailFfmpegColor = '0x' + $thumbnailColor.Substring(1)
                $thumbnailFilter = 'drawtext=fontfile="' + $safeThumbnailFont + '":textfile="' + $safeThumbnailTitle + '":fontcolor=' + $thumbnailFfmpegColor + ':fontsize=' + $thumbnailFontSize + ':borderw=' + $thumbnailBorder + ':bordercolor=' + $thumbnailBorderColor + ':box=' + $thumbnailBox + ':boxcolor=' + $thumbnailBoxColor + ':boxborderw=20:x=(w-text_w)/2:y=' + $thumbnailY + ',setsar=1'
            }
            & $FfmpegPath -hide_banner -loglevel error -y -ss $thumbnailTimeText -i $outputPath -frames:v 1 -vf $thumbnailFilter -q:v 2 -update 1 $thumbnailPath 2>&1 | ForEach-Object { }
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $thumbnailPath) -and (Get-Item -LiteralPath $thumbnailPath).Length -gt 128) {
                $thumbnailUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/thumbnail'
                Invoke-WebRequest -UseBasicParsing -Uri $thumbnailUri -Method Put -Headers $headers -ContentType 'image/jpeg' -InFile $thumbnailPath -TimeoutSec 180
                Write-Status 'Generated a share-ready clip thumbnail.'
            } else {
                Write-Status 'Thumbnail extraction failed; the finished MP4 will still be uploaded.'
            }
        } catch {
            Write-Status ('Thumbnail generation failed; continuing with the finished MP4: ' + $_.Exception.Message)
        }

        Send-WorkerTaskProgress -Path ('/api/worker/clips/' + $jobId + '/progress') -Progress 92 -Message 'Uploading finished clip to ViceClips'
        $uploadUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/file'
        $uploadHeaders = @{
            Authorization = 'Bearer ' + $script:WorkerToken
            'X-ViceClips-Filename' = [Uri]::EscapeDataString('ViceClips-' + $jobId + '.mp4')
        }
        $uploaded = Invoke-WebRequest -UseBasicParsing -Uri $uploadUri -Method Put -Headers $uploadHeaders -ContentType 'application/octet-stream' -InFile $outputPath -TimeoutSec 1800
        if ($uploaded.StatusCode -lt 200 -or $uploaded.StatusCode -ge 300) { throw 'ViceClips did not accept the finished clip.' }
        Write-Status ('Clip render completed: ' + $jobId)
    } catch {
        $message = $_.Exception.Message
        Write-Status ('Clip render failed: ' + $message)
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/clips/' + $jobId + '/fail') -Body @{ error = $message }
        } catch { Write-Status 'Could not report the clip render failure.' }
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
                switch ([string]$next.job.jobType) {
                    'analysis' { Invoke-HighlightScan $next.job }
                    'transcription' { Invoke-Transcription $next.job }
                    'clip' { Invoke-ClipJob $next.job }
                    default { Invoke-DownloadJob $next.job }
                }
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
) { $thumbnailColor = '#ffffff' }
                $thumbnailFfmpegColor = '0x' + $thumbnailColor.Substring(1)
                $thumbnailFilter = "drawtext=fontfile='$safeThumbnailFont':textfile='$safeThumbnailTitle':fontcolor=$thumbnailFfmpegColor:fontsize=$thumbnailFontSize:borderw=$thumbnailBorder:bordercolor=$thumbnailBorderColor:box=$thumbnailBox:boxcolor=$thumbnailBoxColor:boxborderw=20:x=(w-text_w)/2:y=$thumbnailY,setsar=1"
            }
            & $FfmpegPath -hide_banner -loglevel error -y -ss $thumbnailTimeText -i $outputPath -frames:v 1 -vf $thumbnailFilter -q:v 2 -update 1 $thumbnailPath 2>&1 | ForEach-Object { }
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $thumbnailPath) -and (Get-Item -LiteralPath $thumbnailPath).Length -gt 128) {
                $thumbnailUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/thumbnail'
                Invoke-WebRequest -UseBasicParsing -Uri $thumbnailUri -Method Put -Headers $headers -ContentType 'image/jpeg' -InFile $thumbnailPath -TimeoutSec 180
                Write-Status 'Generated a share-ready clip thumbnail.'
            } else {
                Write-Status 'Thumbnail extraction failed; the finished MP4 will still be uploaded.'
            }
        } catch {
            Write-Status ('Thumbnail generation failed; continuing with the finished MP4: ' + $_.Exception.Message)
        }

        Send-WorkerTaskProgress -Path ('/api/worker/clips/' + $jobId + '/progress') -Progress 92 -Message 'Uploading finished clip to ViceClips'
        $uploadUri = $script:ServerUrl.TrimEnd('/') + '/api/worker/clips/' + $jobId + '/file'
        $uploadHeaders = @{
            Authorization = 'Bearer ' + $script:WorkerToken
            'X-ViceClips-Filename' = [Uri]::EscapeDataString('ViceClips-' + $jobId + '.mp4')
        }
        $uploaded = Invoke-WebRequest -UseBasicParsing -Uri $uploadUri -Method Put -Headers $uploadHeaders -ContentType 'application/octet-stream' -InFile $outputPath -TimeoutSec 1800
        if ($uploaded.StatusCode -lt 200 -or $uploaded.StatusCode -ge 300) { throw 'ViceClips did not accept the finished clip.' }
        Write-Status ('Clip render completed: ' + $jobId)
    } catch {
        $message = $_.Exception.Message
        Write-Status ('Clip render failed: ' + $message)
        try {
            $null = Invoke-ViceClipsApi -Method 'POST' -Path ('/api/worker/clips/' + $jobId + '/fail') -Body @{ error = $message }
        } catch { Write-Status 'Could not report the clip render failure.' }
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
                switch ([string]$next.job.jobType) {
                    'analysis' { Invoke-HighlightScan $next.job }
                    'transcription' { Invoke-Transcription $next.job }
                    'clip' { Invoke-ClipJob $next.job }
                    default { Invoke-DownloadJob $next.job }
                }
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
