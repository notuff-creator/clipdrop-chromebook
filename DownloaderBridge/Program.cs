using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Gress;
using YoutubeDownloader.Core.Downloading;
using YoutubeDownloader.Core.Resolving;
using YoutubeExplode.Videos.Streams;

if (args.Length != 4)
{
    Console.Error.WriteLine("Usage: DownloaderBridge <url> <output-path> <quality> <format>");
    return 2;
}

var url = args[0];
var outputPath = args[1];
var qualityText = args[2];
var format = args[3].ToLowerInvariant();

if (format is not ("mp4" or "webm" or "mkv"))
{
    Console.Error.WriteLine("Unsupported YouTube output format.");
    return 2;
}

var quality = qualityText switch
{
    "360" => VideoQualityPreference.UpTo360p,
    "480" => VideoQualityPreference.UpTo480p,
    "720" => VideoQualityPreference.UpTo720p,
    "1080" => VideoQualityPreference.UpTo1080p,
    _ => VideoQualityPreference.Highest
};

var container = format switch
{
    "mp4" => Container.Mp4,
    "webm" => Container.WebM,
    _ => new Container("mkv")
};

try
{
    using var resolver = new QueryResolver();
    var resolved = await resolver.ResolveAsync(url);
    var video = resolved.Videos.FirstOrDefault();

    if (video is null)
        throw new InvalidOperationException("Tyrrrz YoutubeDownloader could not resolve a video from this link.");

    Console.WriteLine("TITLE:" + video.Title.Replace('\r', ' ').Replace('\n', ' '));
    Console.WriteLine("MESSAGE:Loading available YouTube streams");

    using var downloader = new VideoDownloader();
    var preference = new VideoDownloadPreference(container, quality);
    var option = await downloader.GetBestDownloadOptionAsync(
        video.Id,
        preference,
        includeLanguageSpecificAudioStreams: false
    );

    Console.WriteLine("MESSAGE:Downloading with Tyrrrz YoutubeDownloader");
    var progress = new Progress<Percentage>(value =>
        Console.WriteLine("PROGRESS:" + value.ToString())
    );

    await downloader.DownloadVideoAsync(
        outputPath,
        video,
        option,
        includeSubtitles: false,
        ffmpegPath: Environment.GetEnvironmentVariable("FFMPEG_PATH") ?? "/usr/bin/ffmpeg",
        progress: progress
    );

    var file = new FileInfo(outputPath);
    if (!file.Exists || file.Length < 1)
        throw new IOException("The YouTube downloader completed without creating a valid media file.");

    Console.WriteLine("DONE:" + file.Length);
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine(ex.GetType().Name + ": " + ex.Message);
    return 1;
}
