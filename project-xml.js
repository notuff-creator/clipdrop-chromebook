'use strict';

function xmlEscape(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'
  })[character]);
}

function seconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error('The edit contains an invalid time value.');
  return number.toFixed(5).replace(/0+$/,'').replace(/\.$/,'') + 's';
}

function mediaReference(filename) {
  const safeName = String(filename || 'media-file').replace(/[\\/]/g,'_').replace(/[\u0000-\u001f]/g,'').slice(0,180) || 'media-file';
  return 'file:///ViceClips_Relink/' + encodeURIComponent(safeName);
}

function dimensions(aspectRatio) {
  if (aspectRatio === '1:1') return { width:1080, height:1080 };
  if (aspectRatio === '16:9') return { width:1920, height:1080 };
  return { width:1080, height:1920 };
}

function buildFcpxml(clip, source, brollSource = null, voiceover = null) {
  if (!clip || !source) throw new Error('A rendered clip and its original source are required.');
  const duration = Number(clip.duration);
  const start = Number(clip.start);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(start) || start < 0) {
    throw new Error('The clip has invalid source timing.');
  }
  const frame = dimensions(clip.aspectRatio);
  const mainName = source.filename || source.title || 'source-video.mp4';
  const mainDuration = Math.max(Number(source.duration) || 0, start + duration);
  const resources = [];
  resources.push('<format id="r1" name="FFVideoFormat' + frame.width + 'x' + frame.height + 'p30" frameDuration="1/30s" width="' + frame.width + '" height="' + frame.height + '" colorSpace="1-1-1 (Rec. 709)"/>');
  resources.push('<asset id="r2" name="' + xmlEscape(mainName) + '" src="' + xmlEscape(mediaReference(mainName)) + '" start="0s" duration="' + seconds(mainDuration) + '" hasVideo="1" hasAudio="1" format="r1"/>');
  let nextId = 3;
  let connected = '';
  if (clip.brollSourceId && brollSource && Number(clip.brollDuration) > 0) {
    const id = 'r' + nextId++;
    const name = brollSource.filename || brollSource.title || 'broll-video.mp4';
    const sourceStart = Number(clip.brollSourceStart) || 0;
    const brollDuration = Number(clip.brollDuration);
    resources.push('<asset id="' + id + '" name="' + xmlEscape(name) + '" src="' + xmlEscape(mediaReference(name)) + '" start="0s" duration="' + seconds(sourceStart + brollDuration) + '" hasVideo="1" hasAudio="1" format="r1"/>');
    connected += '<asset-clip name="' + xmlEscape(name) + '" ref="' + id + '" lane="1" offset="' + seconds(Number(clip.brollAt) || 0) + '" start="' + seconds(sourceStart) + '" duration="' + seconds(brollDuration) + '" tcFormat="NDF"/>';
  }
  if (clip.voiceoverAssetId && voiceover) {
    const id = 'r' + nextId++;
    const name = voiceover.filename || 'voiceover.wav';
    const offset = Number(clip.voiceoverAt) || 0;
    const voiceDuration = Math.max(0.1, duration - offset);
    resources.push('<asset id="' + id + '" name="' + xmlEscape(name) + '" src="' + xmlEscape(mediaReference(name)) + '" start="0s" duration="' + seconds(voiceDuration) + '" hasVideo="0" hasAudio="1"/>');
    connected += '<asset-clip name="' + xmlEscape(name) + '" ref="' + id + '" lane="-1" offset="' + seconds(offset) + '" start="0s" duration="' + seconds(voiceDuration) + '" tcFormat="NDF" audioRole="dialogue"/>';
  }
  const title = xmlEscape(clip.filename || 'ViceClips edit');
  const mainClip = '<asset-clip name="' + title + '" ref="r2" offset="0s" start="' + seconds(start) + '" duration="' + seconds(duration) + '" tcFormat="NDF" format="r1">' + connected + '</asset-clip>';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '<resources>',
    resources.join('\n'),
    '</resources>',
    '<library>',
    '<event name="ViceClips">',
    '<project name="' + title + '">',
    '<sequence format="r1" duration="' + seconds(duration) + '" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">',
    '<spine>' + mainClip + '</spine>',
    '</sequence>',
    '</project>',
    '</event>',
    '</library>',
    '</fcpxml>',
    ''
  ].join('\n');
}

module.exports = { buildFcpxml, xmlEscape, mediaReference, seconds };
