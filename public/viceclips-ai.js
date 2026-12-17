(() => {
  'use strict';
  if (window.__viceclipsAiStudioLoaded) return;
  window.__viceclipsAiStudioLoaded = true;
  const $ = id => document.getElementById(id);
  const STORAGE = { transcripts:'vc-ai-transcripts-v1', exports:'vc-rendered-clips-v1', moments:'vc-moment-vault-v1' };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const read = (key, fallback) => { try { const v=JSON.parse(localStorage.getItem(key)||'null'); return v===null?fallback:v; } catch { return fallback; } };
  const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  const escape = value => String(value == null ? '' : value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const notify = message => { if (typeof window.notify === 'function') window.notify(message); else console.info('[ViceClips]',message); };
  const getSources = () => read('vc-sources',[]).filter(x=>x&&x.id&&!x.audioOnly);
  const sourceName = id => {const s=getSources().find(x=>x.id===id);return s?String(s.title||s.filename||'Video source'):'Video source';};
  const formatTime = n => {n=Math.max(0,Math.floor(Number(n)||0));const h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return (h?String(h).padStart(2,'0')+':':'')+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');};
  let activeTranscript = null;
  let activeTranscriptionId = '';
  let activeAnalysisId = '';
  let lastSuggestions = [];

  async function api(path, method, body) {
    const options={method:method||(body===undefined?'GET':'POST'),credentials:'same-origin',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)};
    const response=await fetch(path,options);
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.error||'Request failed ('+response.status+').');
    return data;
  }

  function addStyle() {
    if(document.querySelector('link[data-viceclips-ai-style]'))return;
    const link=document.createElement('link');link.rel='stylesheet';link.href='/viceclips-ai.css';link.dataset.viceclipsAiStyle='true';document.head.appendChild(link);
  }

  function addPage() {
    addStyle();
    const nav=document.querySelector('.sidebar .nav'),main=document.querySelector('.main');
    if(!nav||!main||$('view-ai-studio'))return;
    const btn=document.createElement('button');btn.type='button';btn.dataset.aiView='studio';
    btn.innerHTML='<span class="nav-icon">✦</span><span class="nav-text">AI Studio</span>';
    btn.addEventListener('click',openPage);nav.appendChild(btn);
    const section=document.createElement('section');section.id='view-ai-studio';section.className='view vc-extra-view vc-ai-view';
    section.innerHTML=
      '<header class="vc-ai-heading"><div><div class="eyebrow">VICECLIPS INTELLIGENCE</div><h1>AI Studio</h1><p>Turn a long video into a searchable transcript, AI-selected highlights and captioned short clips.</p></div><div class="vc-ai-heading-actions"><span class="vc-extra-tag">SPEECH AI · BETA</span><button id="vcAiProducer" class="vc-action" type="button">✦ AI Producer · Create clips</button><span id="vcAiProducerStatus" class="vc-ai-status" role="status" aria-live="polite">One-click highlight selection and sequential rendering.</span></div></header>'+
      '<div class="vc-ai-grid">'+
        '<section class="vc-panel vc-ai-control"><div class="vc-ai-cardhead"><div><h2>1. Transcribe your video</h2><p>Word-level timestamps power synchronized captions and more accurate edit points.</p></div><span class="vc-ai-step">01</span></div>'+
          '<div class="vc-field"><label for="vcAiSource">SOURCE VIDEO</label><select id="vcAiSource"><option value="">Import or download a video first</option></select></div>'+
          '<div class="vc-field"><label for="vcAiLanguage">SPOKEN LANGUAGE</label><select id="vcAiLanguage"><option value="">Auto-detect</option><option value="en">English</option><option value="fr">French</option><option value="es">Spanish</option><option value="de">German</option><option value="pt">Portuguese</option><option value="it">Italian</option><option value="ja">Japanese</option><option value="ko">Korean</option><option value="zh">Chinese</option><option value="hi">Hindi</option></select></div>'+
          '<label class="vc-check"><input id="vcAiRights" type="checkbox"><span>I have the rights to transcribe, analyze and edit this video.</span></label>'+
          '<button id="vcAiTranscribe" class="vc-action" type="button">✦ Generate transcript</button>'+
          '<div class="vc-ai-status" id="vcAiTranscriptStatus" role="status" aria-live="polite">The paired Windows PC extracts the audio. The hosted AI service returns timestamped words.</div>'+
          '<div class="vc-ai-progress"><span id="vcAiTranscriptProgress"></span></div>'+
          '<div class="vc-ai-provider" id="vcAiProviderStatus">Checking AI provider…</div>'+
        '</section>'+
        '<section class="vc-panel"><div class="vc-ai-cardhead"><div><h2>Transcript</h2><p>Review what was said and download a text copy.</p></div><span class="vc-extra-tag" id="vcAiWordCount">NO TRANSCRIPT</span></div>'+
          '<div class="vc-ai-transcript" id="vcAiTranscriptText"><div class="vc-empty">Your transcript will appear here after speech recognition.</div></div>'+
          '<div class="vc-ai-actions"><button id="vcAiCopyTranscript" class="vc-action secondary" type="button" disabled>Copy transcript</button><button id="vcAiDownloadTranscript" class="vc-action secondary" type="button" disabled>Download .txt</button></div>'+
        '</section>'+
      '</div>'+
      '<section class="vc-panel vc-ai-analysis"><div class="vc-ai-cardhead"><div><h2>2. Let AI find your best moments</h2><p>AI evaluates the transcript for hooks, humor, surprise, useful insights, reactions and payoffs.</p></div><span class="vc-ai-step">02</span></div>'+
        '<div class="vc-ai-settings">'+
          '<div class="vc-field"><label for="vcAiContentType">VIDEO TYPE</label><select id="vcAiContentType"><option value="general">General</option><option value="gaming">Gaming / gameplay</option><option value="podcast">Podcast / interview</option><option value="streamer">Streamer / livestream</option><option value="sports">Sports commentary</option><option value="tutorial">Education / tutorial</option></select></div>'+
          '<div class="vc-field"><label for="vcAiCount">NUMBER OF CLIPS</label><select id="vcAiCount"><option>3</option><option selected>5</option><option>7</option><option>10</option></select></div>'+
          '<div class="vc-field"><label for="vcAiLength">TARGET LENGTH</label><select id="vcAiLength"><option value="15">15 seconds</option><option value="30" selected>30 seconds</option><option value="45">45 seconds</option><option value="60">60 seconds</option></select></div>'+
          '<div class="vc-field vc-ai-instructions"><label for="vcAiInstructions">CUSTOM AI INSTRUCTIONS</label><textarea id="vcAiInstructions" maxlength="500" placeholder="Example: Find funny moments, surprising reactions and complete GTA clutch plays. Avoid long introductions.">Find the strongest hooks, funny or surprising moments, useful insights and complete payoffs. Avoid setup-only sections.</textarea></div>'+
        '</div>'+
        '<div class="vc-ai-actions"><button id="vcAiFindHighlights" class="vc-action" type="button" disabled>✦ Find AI highlights</button><span class="vc-ai-status" id="vcAiAnalysisStatus">Generate a transcript first.</span></div>'+
        '<div class="vc-ai-progress"><span id="vcAiAnalysisProgress"></span></div>'+
        '<div class="vc-ai-results" id="vcAiResults"><div class="vc-empty">AI-selected moments will appear here.</div></div>'+
        '<div class="vc-ai-producer-results" id="vcAiProducerResults"><div class="vc-empty">AI Producer exports will appear here after the automatic render run.</div></div>'+
      '</section>'+
      '<section class="vc-panel vc-ai-caption-studio"><div class="vc-ai-cardhead"><div><h2>3. Caption and export</h2><p>Render a selected highlight with word-timed, animated karaoke captions on your Windows PC.</p></div><span class="vc-ai-step">03</span></div>'+
        '<div class="vc-ai-settings vc-ai-render-settings">'+
          '<div class="vc-field"><label for="vcAiCaptionStyle">CAPTION STYLE</label><select id="vcAiCaptionStyle"><option value="karaoke">Karaoke · highlighted words</option><option value="gaming">Gaming Impact</option><option value="podcast">Podcast Minimal</option><option value="neon">Neon Stream</option><option value="bold">Bold creator</option><option value="clean">Clean subtitles</option></select></div>'+
          '<div class="vc-field"><label for="vcAiFont">CAPTION FONT</label><select id="vcAiFont"><option>Arial</option><option>Arial Black</option><option>Verdana</option><option>Trebuchet MS</option><option>Georgia</option><option>Impact</option></select></div>'+
          '<div class="vc-field"><label for="vcAiRenderRatio">OUTPUT FORMAT</label><select id="vcAiRenderRatio"><option value="9:16">Vertical · 9:16</option><option value="1:1">Square · 1:1</option><option value="16:9">Widescreen · 16:9</option></select></div>'+
          '<div class="vc-field"><label for="vcAiStart">START TIME (SECONDS)</label><input id="vcAiStart" type="number" min="0" step="0.1" placeholder="0"></div>'+
          '<div class="vc-field"><label for="vcAiEnd">END TIME (SECONDS)</label><input id="vcAiEnd" type="number" min="1" step="0.1" placeholder="30"></div>'+
          '<div class="vc-field vc-ai-focus-field"><label for="vcAiFocus">MANUAL HORIZONTAL FOCUS <output id="vcAiFocusValue">50%</output></label><input id="vcAiFocus" type="range" min="0" max="100" step="1" value="50"></div>'+
          '<div class="vc-field vc-ai-thumbnail-field"><label for="vcAiThumbnailTitle">THUMBNAIL TITLE</label><input id="vcAiThumbnailTitle" maxlength="80" placeholder="Add a short title to your cover image"></div>'+
          '<div class="vc-field vc-ai-thumbnail-time"><label for="vcAiThumbnailTime">COVER FRAME · CLIP SECONDS</label><input id="vcAiThumbnailTime" type="number" min="0" step="0.1" placeholder="Auto · 42%"></div>'+
          '<div class="vc-field vc-ai-thumbnail-style"><label for="vcAiThumbnailStyle">THUMBNAIL STYLE</label><select id="vcAiThumbnailStyle"><option value="impact">Impact · bold cover</option><option value="gaming">Gaming · yellow highlight</option><option value="podcast">Podcast · minimal</option><option value="neon">Neon · cyan</option><option value="clean">Clean · no panel</option></select></div>'+

          '<div class="vc-field vc-ai-brand-overlay"><label for="vcAiOverlayText">BRAND OVERLAY TEXT</label><input id="vcAiOverlayText" maxlength="100" placeholder="Optional channel tag"></div>'+
          '<div class="vc-field vc-ai-brand-color"><label for="vcAiOverlayColor">OVERLAY COLOUR</label><input id="vcAiOverlayColor" type="color" value="#ffffff"></div>'+
        '</div>'+
        '<label class="vc-check vc-ai-reframe-toggle"><input id="vcAiSmartReframe" type="checkbox"><span><b>AI Reframe · follow the main subject</b><small>Analyzes three sampled frames and smoothly adjusts the crop. Uses vision AI; manual focus remains the fallback.</small></span></label>'+
        '<label class="vc-check vc-ai-enhance-toggle"><input id="vcAiEnhanceSpeech" type="checkbox" checked><span><b>Enhance speech · reduce noise and normalize loudness</b><small>Applies speech-oriented filtering on your Windows PC before export.</small></span></label>'+
        '<div class="vc-ai-broll-panel"><div class="vc-ai-cardhead"><div><h3>B-roll insert · optional</h3><p>Choose another imported video to show as a small picture-in-picture overlay during this clip.</p></div><span class="vc-extra-tag">YOUR MEDIA</span></div>'+
          '<div class="vc-ai-settings vc-ai-broll-settings"><div class="vc-field"><label for="vcAiBrollSource">B-ROLL VIDEO</label><select id="vcAiBrollSource"><option value="">No B-roll</option></select></div>'+
          '<div class="vc-field"><label for="vcAiBrollSourceStart">SOURCE START (SECONDS)</label><input id="vcAiBrollSourceStart" type="number" min="0" step="0.1" value="0"></div>'+
          '<div class="vc-field"><label for="vcAiBrollAt">SHOW AT (CLIP SECONDS)</label><input id="vcAiBrollAt" type="number" min="0" step="0.1" value="0"></div>'+
          '<div class="vc-field"><label for="vcAiBrollDuration">OVERLAY LENGTH (SECONDS)</label><input id="vcAiBrollDuration" type="number" min="1" max="30" step="0.1" value="6"></div></div>'+
          '<div class="vc-ai-actions"><button id="vcAiSuggestBroll" class="vc-action secondary" type="button" disabled>✦ Suggest B-roll scenes</button><span id="vcAiBrollStatus" class="vc-ai-status">Generate a transcript to create context-aware visual cutaway ideas.</span></div>'+
          '<div id="vcAiBrollSuggestions" class="vc-ai-broll-suggestions"><div class="vc-empty">AI B-roll ideas will appear here. Choose your own imported footage for the actual overlay.</div></div></div>'+
      '<section class="vc-ai-timeline"><div class="vc-ai-cardhead"><div><h3>Timeline overview</h3><p>Review where each clip layer sits before rendering. Change the time fields above to update the tracks.</p></div><span class="vc-extra-tag">EDIT MAP</span></div>'+
        '<div class="vc-ai-timeline-ruler"><span>0:00</span><span id="vcAiTimelineMid">0:15</span><span id="vcAiTimelineEnd">0:30</span></div>'+
        '<div class="vc-ai-track"><span class="vc-ai-track-label">VIDEO</span><div class="vc-ai-track-lane"><div id="vcAiTimelineMain" class="vc-ai-track-segment main">Main clip</div></div></div>'+
        '<div class="vc-ai-track"><span class="vc-ai-track-label">CAPTIONS</span><div class="vc-ai-track-lane"><div id="vcAiTimelineCaptions" class="vc-ai-track-segment captions">Word-timed captions</div></div></div>'+
        '<div class="vc-ai-track"><span class="vc-ai-track-label">B-ROLL</span><div class="vc-ai-track-lane"><div id="vcAiTimelineBroll" class="vc-ai-track-segment broll" hidden>B-roll insert</div><span id="vcAiTimelineBrollEmpty" class="vc-ai-track-empty">No B-roll selected</span></div></div>'+
        '<div class="vc-ai-track"><span class="vc-ai-track-label">VOICE</span><div class="vc-ai-track-lane"><div id="vcAiTimelineVoice" class="vc-ai-track-segment voice" hidden>Voiceover</div><span id="vcAiTimelineVoiceEmpty" class="vc-ai-track-empty">No voiceover selected</span></div></div>'+
        '<div class="vc-ai-timeline-playhead"><input id="vcAiTimelinePlayhead" type="range" min="0" max="30" step="0.1" value="0"><span id="vcAiTimelineCurrent">00:00</span></div></section>'+
        '<div class="vc-ai-voice-track"><div class="vc-ai-cardhead"><div><h3>Voiceover audio track · optional</h3><p>Use a generated WAV segment, choose its start time and mix it over the source audio.</p></div><span class="vc-extra-tag">AUDIO LAYER</span></div>'+
          '<div class="vc-ai-settings vc-ai-voice-track-settings"><div class="vc-field"><label for="vcAiVoiceTrack">VOICEOVER SEGMENT</label><select id="vcAiVoiceTrack"><option value="">No voiceover</option></select></div>'+
          '<div class="vc-field"><label for="vcAiVoiceAt">START AT (CLIP SECONDS)</label><input id="vcAiVoiceAt" type="number" min="0" step="0.1" value="0"></div>'+
          '<div class="vc-field"><label for="vcAiVoiceVolume">VOICEOVER VOLUME (0–2)</label><input id="vcAiVoiceVolume" type="number" min="0" max="2" step="0.1" value="1"></div></div></div>'+
        '<div class="vc-ai-actions"><button id="vcAiRender" class="vc-action" type="button" disabled>Render captioned clip</button><span id="vcAiRenderStatus" class="vc-ai-status">Select an AI highlight or enter a time range.</span></div>'+
        '<div class="vc-ai-progress"><span id="vcAiRenderProgress"></span></div>'+
        '<div id="vcAiRendered" class="vc-ai-rendered"><div class="vc-empty">Your captioned export will appear here.</div></div>'+
      '</section>'+
      '<section class="vc-panel vc-ai-voiceover"><div class="vc-ai-cardhead"><div><h2>4. Voiceover & Dubbing Lab</h2><p>Create spoken narration or translate a short script into English or Arabic voice audio.</p></div><span class="vc-ai-step">04</span></div>'+
        '<div class="vc-ai-settings vc-ai-voice-settings"><div class="vc-field"><label for="vcAiVoiceLanguage">OUTPUT LANGUAGE</label><select id="vcAiVoiceLanguage"><option value="en">English</option><option value="ar">Arabic · Saudi</option></select></div>'+
        '<div class="vc-field"><label for="vcAiVoice">VOICE</label><select id="vcAiVoice"><option value="hannah">Hannah</option><option value="autumn">Autumn</option><option value="diana">Diana</option><option value="austin">Austin</option><option value="daniel">Daniel</option><option value="troy">Troy</option></select></div>'+
        '<div class="vc-field"><label for="vcAiVoiceText">NARRATION TEXT · MAX 800 CHARACTERS</label><textarea id="vcAiVoiceText" maxlength="800" placeholder="Write the voiceover or paste a transcript excerpt…"></textarea></div></div>'+
        '<div class="vc-ai-actions"><label class="vc-check"><input id="vcAiTranslateVoice" type="checkbox"><span>Translate the text into the selected output language before generating audio.</span></label><button id="vcAiUseTranscript" class="vc-action secondary" type="button">Use transcript excerpt</button><button id="vcAiGenerateVoice" class="vc-action" type="button">Generate voiceover</button></div>'+
        '<div class="vc-ai-status" id="vcAiVoiceStatus" role="status" aria-live="polite">Voice generation uses the configured Groq Orpheus speech models.</div><div id="vcAiVoiceOutput" class="vc-ai-voice-output"><div class="vc-empty">Generated narration segments will appear here.</div></div></section>'+
      '<section class="vc-panel vc-ai-dubbing"><div class="vc-ai-cardhead"><div><h2>5. AI Video Dubbing</h2><p>Translate each spoken phrase, generate a selected synthetic voice and align it to the original speech timing. No speaker voice cloning.</p></div><span class="vc-ai-step">05</span></div>'+
        '<div class="vc-ai-settings vc-ai-dub-settings"><div class="vc-field"><label for="vcAiDubLanguage">DUB INTO</label><select id="vcAiDubLanguage"><option value="en">English</option><option value="ar">Arabic · Saudi</option></select></div>'+
        '<div class="vc-field"><label for="vcAiDubVoice">DUB VOICE</label><select id="vcAiDubVoice"><option value="hannah">Hannah</option><option value="autumn">Autumn</option><option value="diana">Diana</option><option value="austin">Austin</option><option value="daniel">Daniel</option><option value="troy">Troy</option></select></div>'+
        '<div class="vc-field"><label>TIME RANGE</label><div class="vc-ai-dub-range"><span id="vcAiDubRange">Uses the Start and End fields above.</span></div></div></div>'+
        '<div class="vc-ai-actions"><button id="vcAiGenerateDub" class="vc-action" type="button" disabled>✦ Translate and create dubbed track</button><span id="vcAiDubStatus" class="vc-ai-status" role="status" aria-live="polite">Generate a transcript first. Dubbing supports a selected range up to 90 seconds.</span></div>'+
        '<div class="vc-ai-progress"><span id="vcAiDubProgress"></span></div>'+
        '<div id="vcAiDubPreview" class="vc-ai-dub-preview"><div class="vc-empty">Translated dialogue and track status will appear here.</div></div></section>'+
      '<p class="vc-footer-note">AI speech recognition, translation, voice generation and semantic highlight selection use the configured Groq AI service. Dubbing aligns generated speech to transcript phrase timestamps and creates a WAV track that can be mixed into a clip render. Speech timing and translation quality can vary; preview and review the dubbed audio before publishing. The original soundtrack is ducked under the translated voice to keep quieter ambience audible. This uses a selected synthetic voice, not a clone of the original speaker. The video import and FFmpeg render remain on your paired Windows PC.</p>';
    main.appendChild(section);
    $('vcAiSource').addEventListener('change',sourceChanged);
    updateTimeline();
    $('vcAiBrollSource').addEventListener('change',()=>{ $('vcAiBrollSourceStart').disabled=!$('vcAiBrollSource').value; $('vcAiBrollAt').disabled=!$('vcAiBrollSource').value; $('vcAiBrollDuration').disabled=!$('vcAiBrollSource').value; });
    $('vcAiSuggestBroll').addEventListener('click',suggestBroll);
    $('vcAiProducer').addEventListener('click',produceClips);
    $('vcAiTranscribe').addEventListener('click',startTranscription);
    $('vcAiFindHighlights').addEventListener('click',findHighlights);
    $('vcAiCopyTranscript').addEventListener('click',copyTranscript);
    $('vcAiDownloadTranscript').addEventListener('click',downloadTranscript);
    $('vcAiRender').addEventListener('click',renderSelected);
    $('vcAiFocus').addEventListener('input',()=>{$('vcAiFocusValue').textContent=$('vcAiFocus').value+'%';});
    ['vcAiCaptionStyle','vcAiFont','vcAiThumbnailStyle','vcAiOverlayText','vcAiOverlayColor'].forEach(id=>$(id).addEventListener('input',()=>{$(id).dataset.userEdited='true';}));
    window.addEventListener('viceclips:brand-updated',()=>{['vcAiCaptionStyle','vcAiOverlayText','vcAiOverlayColor'].forEach(id=>delete $(id).dataset.userEdited);applyBrandSettings(true);});
    $('vcAiVoiceLanguage').addEventListener('change',syncVoiceOptions);
    $('vcAiDubLanguage').addEventListener('change',syncDubbingVoiceOptions);
    $('vcAiGenerateDub').addEventListener('click',generateVideoDubbing);
    ['vcAiStart','vcAiEnd'].forEach(id=>$(id).addEventListener('input',updateDubRange));
    $('vcAiUseTranscript').addEventListener('click',useTranscriptExcerpt);
    $('vcAiGenerateVoice').addEventListener('click',generateVoiceover);
    $('vcAiVoiceTrack').addEventListener('change',()=>{ if(!$('vcAiVoiceTrack').value) $('vcAiVoiceAt').value='0'; });
    ['vcAiStart','vcAiEnd','vcAiBrollAt','vcAiBrollDuration','vcAiBrollSourceStart','vcAiVoiceAt'].forEach(id=>$(id).addEventListener('input',updateTimeline));
    $('vcAiBrollSource').addEventListener('change',updateTimeline);
    $('vcAiVoiceTrack').addEventListener('change',updateTimeline);
    $('vcAiTimelinePlayhead').addEventListener('input',updateTimelinePlayhead);

  }

  function applyBrandSettings(force = false) {
    let kit = {};
    try { kit = JSON.parse(localStorage.getItem('vc-brand-kit') || '{}') || {}; } catch {}
    if (!kit || !Object.keys(kit).length) return;
    if (kit.captionStyle && (force || !$('vcAiCaptionStyle').dataset.userEdited)) $('vcAiCaptionStyle').value = kit.captionStyle;
    if (kit.fontFamily && (force || !$('vcAiFont').dataset.userEdited)) $('vcAiFont').value = kit.fontFamily;
    if (kit.thumbnailStyle && (force || !$('vcAiThumbnailStyle').dataset.userEdited)) $('vcAiThumbnailStyle').value = kit.thumbnailStyle;
    if (kit.defaultOverlay !== undefined && (force || !$('vcAiOverlayText').dataset.userEdited)) $('vcAiOverlayText').value = kit.defaultOverlay;
    if (kit.color && /^#[0-9a-f]{6}$/i.test(kit.color) && (force || !$('vcAiOverlayColor').dataset.userEdited)) $('vcAiOverlayColor').value = kit.color;
  }

  function openPage() {
    applyBrandSettings(false);
    document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
    document.querySelectorAll('.vc-extra-view').forEach(x=>x.classList.remove('active'));
    document.querySelectorAll('.nav [data-view],.nav [data-extra-view],.nav [data-ai-view]').forEach(x=>x.classList.remove('active'));
    $('view-ai-studio').classList.add('active');
    const btn=document.querySelector('.nav [data-ai-view="studio"]');if(btn)btn.classList.add('active');
    if($('crumb'))$('crumb').textContent='AI Studio';
    refreshSources();
    checkProvider();
    sourceChanged();
  }

  function refreshSources() {
    const select=$('vcAiSource');if(!select)return;
    const current=select.value;select.innerHTML='';
    const list=getSources();
    if(!list.length){select.add(new Option('Import or download a video first',''));return;}
    list.forEach(x=>select.add(new Option(x.title||x.filename||'Video source',x.id)));
    select.value=list.some(x=>x.id===current)?current:list[0].id;
    refreshBrollSources();
  }

  function refreshBrollSources() {
    const select=$('vcAiBrollSource'); if(!select)return;
    const current=select.value; select.innerHTML=''; select.add(new Option('No B-roll',''));
    getSources().filter(x=>x.id!==$('vcAiSource').value).forEach(x=>select.add(new Option(x.title||x.filename||'Video source',x.id)));
    select.value=Array.from(select.options).some(x=>x.value===current)?current:'';
    const disabled=!select.value;
    ['vcAiBrollSourceStart','vcAiBrollAt','vcAiBrollDuration'].forEach(id=>{if($(id))$(id).disabled=disabled;});
  }

  async function checkProvider() {
    const label=$('vcAiProviderStatus');if(!label)return;
    try {
      const data=await api('/api/ai/status','GET');
      label.textContent=data.groqConfigured?'AI provider connected · Groq Whisper + GPT-OSS':'AI provider not configured · Owner must add VICECLIPS_GROQ_API_KEY';
      label.classList.toggle('ready',!!data.groqConfigured);
    } catch(e) { label.textContent=e.message||'Could not check the AI provider.'; }
  }

  function setTranscriptStatus(text){if($('vcAiTranscriptStatus'))$('vcAiTranscriptStatus').textContent=text;}
  function setAnalysisStatus(text){if($('vcAiAnalysisStatus'))$('vcAiAnalysisStatus').textContent=text;}
  function setRenderStatus(text){if($('vcAiRenderStatus'))$('vcAiRenderStatus').textContent=text;}

  async function sourceChanged() {
    const sourceId=$('vcAiSource').value;
    refreshBrollSources();
    activeTranscript=null;activeTranscriptionId='';activeAnalysisId='';lastSuggestions=[];
    updateTimeline();
    $('vcAiGenerateDub').disabled=true;
    $('vcAiDubStatus').textContent='Generate a transcript first.';
    $('vcAiDubProgress').style.width='0%';
    $('vcAiGenerateDub').disabled=true;
    $('vcAiDubStatus').textContent='Generate a transcript first.';
    $('vcAiDubProgress').style.width='0%';
    $('vcAiTranscriptText').innerHTML='<div class="vc-empty">Checking for an existing transcript…</div>';
    $('vcAiWordCount').textContent='LOADING';
    $('vcAiFindHighlights').disabled=true;$('vcAiRender').disabled=true;
    setTranscriptStatus('Loading source details…');
    if(!sourceId){$('vcAiTranscriptText').innerHTML='<div class="vc-empty">Import or download a video first.</div>';$('vcAiWordCount').textContent='NO SOURCE';setTranscriptStatus('No source selected.');return;}
    const saved=read(STORAGE.transcripts,{});
    const existing=saved[sourceId];
    if(existing&&existing.id){
      try{
        const task=await api('/api/transcriptions/'+encodeURIComponent(existing.id),'GET');
        if(task.status==='completed'){acceptTranscript(task);setTranscriptStatus('Existing transcript loaded from this workspace.');}
        else if(task.status==='processing'||task.status==='queued'){activeTranscriptionId=task.id;setTranscriptStatus('A transcript job is already '+task.status+'.');pollTranscription(task.id);}
      }catch{delete saved[sourceId];write(STORAGE.transcripts,saved);}
    }else{
      setTranscriptStatus('Ready to transcribe '+sourceName(sourceId)+'.');
      $('vcAiTranscriptText').innerHTML='<div class="vc-empty">No transcript for this source yet. Select Generate transcript.</div>';
      $('vcAiWordCount').textContent='NO TRANSCRIPT';
    }
  }

  function acceptTranscript(task) {
    activeTranscript=task;activeTranscriptionId=task.id;
    const saved=read(STORAGE.transcripts,{});saved[task.sourceId]={id:task.id,createdAt:Date.now()};write(STORAGE.transcripts,saved);
    const words=Array.isArray(task.words)?task.words:[];
    $('vcAiWordCount').textContent=words.length.toLocaleString()+' WORDS';
    const text=String(task.transcriptText||words.map(w=>w.word).join(' '));
    const root=$('vcAiTranscriptText');root.innerHTML='';
    const pre=document.createElement('pre');pre.textContent=text||'No clear speech was detected.';root.appendChild(pre);
    $('vcAiCopyTranscript').disabled=!text;$('vcAiDownloadTranscript').disabled=!text;
    $('vcAiFindHighlights').disabled=!words.length;
    $('vcAiSuggestBroll').disabled=!words.length;
    $('vcAiRender').disabled=!words.length;
    $('vcAiGenerateDub').disabled=!words.length;
    updateDubRange();
    setTranscriptStatus('Transcript ready · '+words.length.toLocaleString()+' timestamped words · '+formatTime(task.duration));
    if($('vcAiEnd')&&!$('vcAiEnd').value)$('vcAiEnd').value=Math.min(30,Number(task.duration)||30);
    updateDubRange();updateTimeline();
  }


  async function obtainProducerTranscript(sourceId) {
    if(activeTranscript && activeTranscript.sourceId===sourceId && activeTranscript.status==='completed') return activeTranscript;
    const cached=read(STORAGE.transcripts,{})[sourceId];
    if(cached&&cached.id){
      try{
        const existing=await api('/api/transcriptions/'+encodeURIComponent(cached.id),'GET');
        if(existing.status==='completed'&&existing.words&&existing.words.length){
          acceptTranscript(existing);return existing;
        }
      }catch{}
    }
    const task=await api('/api/transcriptions','POST',{
      sourceId,
      language:$('vcAiLanguage').value,
      rightsConfirmed:true
    });
    activeTranscriptionId=task.id;
    $('vcAiTranscriptProgress').style.width='2%';
    setTranscriptStatus('AI Producer is transcribing your source…');
    const started=Date.now();
    while(Date.now()-started<60*60*1000){
      await delay(1600);
      const state=await api('/api/transcriptions/'+encodeURIComponent(task.id),'GET');
      $('vcAiTranscriptProgress').style.width=Math.max(2,Math.min(100,Number(state.progress)||0))+'%';
      setTranscriptStatus(state.message||'Transcribing…');
      $('vcAiProducerStatus').textContent='Step 1/3 · Transcribing source audio';
      if(state.status==='completed'&&state.words&&state.words.length){
        acceptTranscript(state);return state;
      }
      if(state.status==='failed')throw new Error(state.error||'The source could not be transcribed.');
    }
    throw new Error('Transcription timed out. Check that the Windows host is online.');
  }

  async function obtainProducerHighlights(transcriptionId) {
    const job=await api('/api/ai-highlights','POST',{
      transcriptionId,
      contentType:$('vcAiContentType').value,
      clipCount:Number($('vcAiCount').value),
      clipSeconds:Number($('vcAiLength').value),
      instructions:$('vcAiInstructions').value.trim()
    });
    const started=Date.now();
    while(Date.now()-started<5*60*1000){
      await delay(1300);
      const state=await api('/api/ai-highlights/'+encodeURIComponent(job.id),'GET');
      $('vcAiAnalysisProgress').style.width=Math.max(3,Math.min(100,Number(state.progress)||0))+'%';
      setAnalysisStatus(state.message||'Evaluating highlights…');
      $('vcAiProducerStatus').textContent='Step 2/3 · Finding the best moments';
      if(state.status==='completed')return Array.isArray(state.suggestions)?state.suggestions:[];
      if(state.status==='failed')throw new Error(state.error||'AI highlight selection failed.');
    }
    throw new Error('AI highlight selection timed out.');
  }

  async function renderProducerSuggestion(item,index,total,sourceId) {
    const payload={
      sourceId,start:Number(item.start),end:Number(item.end),
      aspectRatio:$('vcAiRenderRatio').value,layout:'fill',
      audioEnhance:$('vcAiEnhanceSpeech').checked,
      focalX:Number($('vcAiFocus').value),
      smartReframe:$('vcAiSmartReframe').checked,
      thumbnailText:$('vcAiThumbnailTitle').value.trim(),thumbnailStyle:$('vcAiThumbnailStyle').value,
      overlayText:$('vcAiOverlayText').value.trim(),
      overlayColor:$('vcAiOverlayColor').value,
      brollSourceId:$('vcAiBrollSource').value||'',
      brollSourceStart:Number($('vcAiBrollSourceStart').value)||0,
      brollAt:Number($('vcAiBrollAt').value)||0,
      brollDuration:Number($('vcAiBrollDuration').value)||6,
      voiceoverAssetId:$('vcAiVoiceTrack').value||'',
      voiceoverAt:Number($('vcAiVoiceAt').value)||0,
      voiceoverVolume:Number($('vcAiVoiceVolume').value)||1,
      transcriptionId:activeTranscript.id,
      captionStyle:$('vcAiCaptionStyle').value,
      captionFont:$('vcAiFont').value
    };
    const created=await api('/api/clip','POST',payload);
    const started=Date.now();
    let state=null;
    while(Date.now()-started<60*60*1000){
      await delay(1500);
      state=await api('/api/clip/'+encodeURIComponent(created.id),'GET');
      const percent=Math.max(0,Math.min(100,Number(state.progress)||0));
      $('vcAiRenderProgress').style.width=percent+'%';
      setRenderStatus('Rendering AI highlight '+index+' of '+total+' · '+(state.message||'Windows worker'));
      $('vcAiProducerStatus').textContent='Step 3/3 · Rendering clip '+index+' of '+total;
      if(state.status==='completed')break;
      if(state.status==='failed')throw new Error(state.error||'Clip '+index+' failed to render.');
    }
    if(!state||state.status!=='completed')throw new Error('Clip '+index+' rendering timed out.');
    const exports=read(STORAGE.exports,[]);
    exports.unshift({
      clipId:created.id,sourceId,sourceTitle:sourceName(sourceId),
      start:Number(item.start),end:Number(item.end),
      aspectRatio:payload.aspectRatio,filename:state.filename||'ViceClips-AI-Producer.mp4',
      createdAt:Date.now(),captions:true,aiProducer:true
    });
    write(STORAGE.exports,exports.slice(0,80));
    const moments=read(STORAGE.moments,[]);
    if(!moments.some(x=>x.sourceId===sourceId&&Math.abs(Number(x.start)-Number(item.start))<.5)){
      moments.unshift({
        id:'moment-ai-producer-'+Date.now()+'-'+index,
        sourceId,sourceTitle:sourceName(sourceId),start:Number(item.start),end:Number(item.end),
        score:item.score||0,savedAt:Date.now(),source:'ai-producer'
      });
      write(STORAGE.moments,moments.slice(0,100));
    }
    await appendProducerResult(created.id,state,item,index);
    window.dispatchEvent(new Event('viceclips:refresh-vault'));
    return created.id;
  }

  async function appendProducerResult(clipId,state,item,index) {
    const root=$('vcAiProducerResults');
    if(root.querySelector('.vc-empty'))root.innerHTML='';
    const card=document.createElement('article');card.className='vc-ai-producer-result';
    const info=document.createElement('div');info.className='vc-ai-producer-result-info';
    const title=document.createElement('b');title.textContent=(index)+'. '+(item.title||'AI highlight');
    const time=document.createElement('small');time.textContent=formatTime(item.start)+' – '+formatTime(item.end);
    info.append(title,time);
    const actions=document.createElement('div');actions.className='vc-ai-producer-result-actions';
    const preview=document.createElement('button');preview.type='button';preview.className='vc-action secondary';preview.textContent='Preview';
    const download=document.createElement('a');download.className='vc-action';download.textContent='Download MP4';
    const xml=document.createElement('a');xml.className='vc-action secondary';xml.textContent='Export XML';
    const thumbnail=document.createElement('img');thumbnail.className='vc-ai-thumbnail';thumbnail.alt='Generated thumbnail';
    const video=document.createElement('video');video.controls=true;video.playsInline=true;video.className='vc-ai-video';video.hidden=true;
    try{
      const previewTicket=await api('/api/clip/'+encodeURIComponent(clipId)+'/preview-ticket','POST');
      video.src=previewTicket.url;
      preview.addEventListener('click',()=>{video.hidden=!video.hidden;if(!video.hidden)video.play().catch(()=>{});});
      const fileTicket=await api('/api/clip/'+encodeURIComponent(clipId)+'/file-ticket','POST');
      download.href=fileTicket.url;download.download=state.filename||('ViceClips-'+clipId+'.mp4');
      xml.href='/api/clip/'+encodeURIComponent(clipId)+'/edit-xml';xml.download='ViceClips-'+clipId+'.fcpxml';
      try{
        const cover=await api('/api/clip/'+encodeURIComponent(clipId)+'/thumbnail-ticket','POST');
        thumbnail.src=cover.url;thumbnail.loading='lazy';
      }catch{thumbnail.hidden=true;}
      actions.append(preview,download,xml);
      card.append(info,thumbnail,video,actions);
    }catch(error){
      const failure=document.createElement('p');failure.textContent='Rendered, but secure preview links could not be created: '+(error.message||'unknown error');
      card.append(info,failure);
    }
    root.appendChild(card);
  }

  async function produceClips() {
    const sourceId=$('vcAiSource').value;
    if(!sourceId)return notify('Choose a source video first.');
    if(!$('vcAiRights').checked)return notify('Confirm that you have the rights to transcribe, analyze and edit this video.');
    const button=$('vcAiProducer');
    button.disabled=true;button.textContent='AI Producer running…';
    $('vcAiProducerResults').innerHTML='<div class="vc-empty">AI Producer is preparing your clip batch…</div>';
    $('vcAiTranscriptProgress').style.width='2%';
    $('vcAiAnalysisProgress').style.width='2%';
    $('vcAiRenderProgress').style.width='0%';
    let rendered=0,failed=0;
    try{
      const transcript=await obtainProducerTranscript(sourceId);
      if(!transcript||!transcript.words||!transcript.words.length)throw new Error('No timestamped speech was detected in this video.');
      setTranscriptStatus('Transcript ready · AI Producer is selecting moments.');
      const suggestions=await obtainProducerHighlights(transcript.id);
      lastSuggestions=suggestions;renderSuggestions(suggestions);
      if(!suggestions.length)throw new Error('AI did not find suitable clips. Try different instructions.');
      const count=Math.min(suggestions.length,Number($('vcAiCount').value)||suggestions.length);
      $('vcAiProducerResults').innerHTML='';
      for(let index=0;index<count;index++){
        const item=suggestions[index];
        try{
          await renderProducerSuggestion(item,index+1,count,sourceId);
          rendered++;
        }catch(error){
          failed++;
          const root=$('vcAiProducerResults');
          const card=document.createElement('article');card.className='vc-ai-producer-result failed';
          const title=document.createElement('b');title.textContent=(index+1)+'. '+(item.title||'AI highlight');
          const message=document.createElement('p');message.textContent=error.message||'Render failed.';
          card.append(title,message);root.appendChild(card);
        }
      }
      setRenderStatus('AI Producer finished · '+rendered+' rendered · '+failed+' failed.');
      $('vcAiProducerStatus').textContent='Complete · '+rendered+' clips rendered'+(failed?', '+failed+' failed':'')+'.';
      $('vcAiProducerResults').scrollIntoView({behavior:'smooth',block:'nearest'});
      notify('AI Producer complete: '+rendered+' clips rendered.');
    }catch(error){
      $('vcAiProducerStatus').textContent=error.message||'AI Producer could not complete this run.';
      setRenderStatus(error.message||'AI Producer failed.');
      if(!rendered)$('vcAiProducerResults').innerHTML='<div class="vc-empty">'+escape(error.message||'AI Producer failed.')+'</div>';
    }finally{
      button.disabled=false;button.textContent='✦ AI Producer · Create clips';
    }
  }

  async function startTranscription() {
    const sourceId=$('vcAiSource').value;
    if(!sourceId)return notify('Choose a source video first.');
    if(!$('vcAiRights').checked)return notify('Confirm that you have the rights to transcribe and edit this video.');
    const button=$('vcAiTranscribe');button.disabled=true;button.textContent='Starting…';
    setTranscriptStatus('Creating a transcription job…');$('vcAiTranscriptProgress').style.width='2%';
    try {
      const task=await api('/api/transcriptions','POST',{sourceId,language:$('vcAiLanguage').value,rightsConfirmed:true});
      activeTranscriptionId=task.id;
      pollTranscription(task.id);
    } catch(e) { setTranscriptStatus(e.message||'Could not start transcription.');button.disabled=false;button.textContent='✦ Generate transcript'; }
  }

  async function pollTranscription(id) {
    const button=$('vcAiTranscribe');button.disabled=true;button.textContent='Transcribing…';
    try {
      const started=Date.now();
      while(Date.now()-started<60*60*1000){
        await delay(1600);
        const state=await api('/api/transcriptions/'+encodeURIComponent(id),'GET');
        $('vcAiTranscriptProgress').style.width=Math.max(2,Math.min(100,Number(state.progress)||0))+'%';
        setTranscriptStatus(state.message||'Transcribing on the Windows host…');
        if(state.status==='completed'){
          acceptTranscript(state);setTranscriptStatus('Transcript complete. Ask AI to find your best moments.');
          $('vcAiTranscriptProgress').style.width='100%';break;
        }
        if(state.status==='failed')throw new Error(state.error||'Transcription failed.');
        if(!['queued','processing'].includes(state.status))throw new Error('Unexpected transcription state: '+state.status);
      }
      if(Date.now()-started>=60*60*1000)throw new Error('Transcription timed out. Check the Windows host and retry.');
    } catch(e) {
      setTranscriptStatus(e.message||'Transcription failed.');
      $('vcAiTranscriptText').innerHTML='<div class="vc-empty">'+escape(e.message||'Transcription failed.')+'</div>';
    } finally {button.disabled=false;button.textContent='✦ Generate transcript';}
  }

  async function findHighlights() {
    if(!activeTranscript||!activeTranscript.id)return notify('Generate a transcript first.');
    const button=$('vcAiFindHighlights');button.disabled=true;button.textContent='AI is thinking…';
    $('vcAiResults').innerHTML='<div class="vc-empty">AI is reading the transcript and looking for complete, compelling moments…</div>';
    $('vcAiAnalysisProgress').style.width='3%';
    try {
      const job=await api('/api/ai-highlights','POST',{
        transcriptionId:activeTranscript.id,
        contentType:$('vcAiContentType').value,
        clipCount:Number($('vcAiCount').value),
        clipSeconds:Number($('vcAiLength').value),
        instructions:$('vcAiInstructions').value.trim()
      });
      activeAnalysisId=job.id;
      const started=Date.now();let result=null;
      while(Date.now()-started<5*60*1000){
        await delay(1300);
        result=await api('/api/ai-highlights/'+encodeURIComponent(job.id),'GET');
        $('vcAiAnalysisProgress').style.width=Math.max(3,Math.min(100,Number(result.progress)||0))+'%';
        setAnalysisStatus(result.message||'Evaluating highlights…');
        if(result.status==='completed')break;
        if(result.status==='failed')throw new Error(result.error||'AI highlight analysis failed.');
      }
      if(!result||result.status!=='completed')throw new Error('AI highlight analysis timed out.');
      lastSuggestions=Array.isArray(result.suggestions)?result.suggestions:[];
      renderSuggestions(lastSuggestions);
      setAnalysisStatus('AI analysis complete · '+lastSuggestions.length+' moments selected.');
      $('vcAiAnalysisProgress').style.width='100%';
    } catch(e) {
      setAnalysisStatus(e.message||'Could not analyze this transcript.');
      $('vcAiResults').innerHTML='<div class="vc-empty">'+escape(e.message||'AI analysis failed.')+'</div>';
    } finally {button.disabled=false;button.textContent='✦ Find AI highlights';}
  }

  function renderSuggestions(items) {
    const root=$('vcAiResults');root.innerHTML='';
    if(!items.length){root.innerHTML='<div class="vc-empty">No suitable moments were selected. Try different instructions or another video.</div>';return;}
    items.forEach((item,index)=>{
      const card=document.createElement('article');card.className='vc-ai-result';
      const top=document.createElement('div');top.className='vc-ai-result-top';
      const rank=document.createElement('span');rank.className='vc-ai-rank';rank.textContent=String(index+1).padStart(2,'0');
      const heading=document.createElement('div');heading.className='vc-ai-result-heading';
      const title=document.createElement('b');title.textContent=item.title||'AI highlight';
      const time=document.createElement('small');time.textContent=formatTime(item.start)+' – '+formatTime(item.end)+' · '+Math.round(item.duration||item.end-item.start)+' sec';
      heading.append(title,time);
      const score=document.createElement('strong');score.className='vc-ai-score';score.textContent=Math.round(item.score||0)+'/100';
      top.append(rank,heading,score);
      const reason=document.createElement('p');reason.textContent=item.reason||'Selected from the transcript context.';
      const buttons=document.createElement('div');buttons.className='vc-ai-result-actions';
      const save=document.createElement('button');save.type='button';save.className='vc-action secondary';save.textContent='Save moment';
      save.addEventListener('click',()=>saveMoment(item));
      const edit=document.createElement('button');edit.type='button';edit.className='vc-action secondary';edit.textContent='Use time range';
      edit.addEventListener('click',()=>{ $('vcAiStart').value=Number(item.start).toFixed(1);$('vcAiEnd').value=Number(item.end).toFixed(1);$('vcAiThumbnailTitle').value=item.title||'';setRenderStatus('Selected '+(item.title||'highlight')+'. Ready to render with captions.');$('vcAiRender').disabled=false;});
      const render=document.createElement('button');render.type='button';render.className='vc-action';render.textContent='Render with captions';
      render.addEventListener('click',()=>{ $('vcAiStart').value=Number(item.start).toFixed(1);$('vcAiEnd').value=Number(item.end).toFixed(1);$('vcAiThumbnailTitle').value=item.title||'';renderSelected();});
      buttons.append(save,edit,render);card.append(top,reason,buttons);root.appendChild(card);
    });
  }

  function saveMoment(item) {
    if(!activeTranscript)return;
    const list=read(STORAGE.moments,[]);
    if(list.some(x=>x.sourceId===$('vcAiSource').value&&Math.abs(x.start-item.start)<.5&&Math.abs(x.end-item.end)<.5))return notify('That moment is already saved.');
    list.unshift({id:'moment-ai-'+Date.now()+'-'+Math.random().toString(36).slice(2,7),sourceId:$('vcAiSource').value,sourceTitle:sourceName($('vcAiSource').value),start:item.start,end:item.end,score:item.score||0,savedAt:Date.now(),source:'ai-transcript'});
    write(STORAGE.moments,list.slice(0,100));window.dispatchEvent(new Event('viceclips:refresh-vault'));notify('AI highlight saved to Clip Vault.');
  }


  async function suggestBroll() {
    if(!activeTranscript||!activeTranscript.id)return notify('Generate a transcript before planning B-roll.');
    const start=Number($('vcAiStart').value),end=Number($('vcAiEnd').value);
    if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||end-start>180)return notify('Enter the clip start and end time first.');
    const button=$('vcAiSuggestBroll');
    button.disabled=true;button.textContent='Planning…';
    $('vcAiBrollStatus').textContent='AI is matching visual cutaways to the spoken context…';
    $('vcAiBrollSuggestions').innerHTML='<div class="vc-empty">Generating B-roll shot ideas…</div>';
    try {
      const data=await api('/api/ai-broll/suggestions','POST',{
        transcriptionId:activeTranscript.id,start,end
      });
      const items=Array.isArray(data.suggestions)?data.suggestions:[];
      const root=$('vcAiBrollSuggestions');root.innerHTML='';
      if(!items.length) {
        root.innerHTML='<div class="vc-empty">No useful B-roll suggestions were found for this range.</div>';
        $('vcAiBrollStatus').textContent='Try a longer clip or another highlight.';
        return;
      }
      items.forEach((item,index)=>{
        const card=document.createElement('article');card.className='vc-ai-broll-suggestion';
        const head=document.createElement('div');head.className='vc-ai-broll-suggestion-head';
        const title=document.createElement('b');title.textContent='Cutaway '+(index+1);
        const timing=document.createElement('small');timing.textContent=Number(item.atSeconds).toFixed(1)+'s · '+Number(item.durationSeconds).toFixed(1)+'s';
        head.append(title,timing);
        const shot=document.createElement('p');shot.textContent=item.shot||'Illustrative cutaway';
        const search=document.createElement('small');search.className='vc-ai-broll-terms';
        search.textContent=(item.searchTerms||[]).join(' · ');
        const reason=document.createElement('p');reason.className='vc-ai-broll-reason';reason.textContent=item.reason||'Supports the spoken point.';
        const use=document.createElement('button');use.type='button';use.className='vc-action secondary';use.textContent='Use this timing';
        use.addEventListener('click',()=>{
          $('vcAiBrollAt').value=Number(item.atSeconds).toFixed(1);
          $('vcAiBrollDuration').value=Number(item.durationSeconds).toFixed(1);
          $('vcAiBrollStatus').textContent=$('vcAiBrollSource').value
            ? 'Timing selected. Choose the matching imported B-roll video and source start.'
            : 'Timing selected. Import or choose a matching B-roll video to add this insert.';
          $('vcAiBrollSource').focus();
        });
        card.append(head,shot,search,reason,use);root.appendChild(card);
      });
      $('vcAiBrollStatus').textContent=items.length+' B-roll ideas created. These are visual plans, not generated footage.';
    } catch(error) {
      $('vcAiBrollStatus').textContent=error.message||'Could not create B-roll suggestions.';
      $('vcAiBrollSuggestions').innerHTML='<div class="vc-empty">'+escape(error.message||'B-roll planning failed.')+'</div>';
    } finally {
      button.disabled=!activeTranscript||!activeTranscript.words.length;
      button.textContent='✦ Suggest B-roll scenes';
    }
  }

  async function renderSelected() {
    if(!activeTranscript||!activeTranscript.id)return notify('Generate a transcript before rendering captions.');
    const sourceId=$('vcAiSource').value,start=Number($('vcAiStart').value),end=Number($('vcAiEnd').value);
    if(!sourceId||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end-start<1||end-start>180)return notify('Enter a valid clip range between 1 and 180 seconds.');
    const button=$('vcAiRender');button.disabled=true;button.textContent='Rendering…';$('vcAiRenderProgress').style.width='2%';setRenderStatus('Sending the captioned render to your Windows PC…');
    try {
      const response=await api('/api/clip','POST',{
        sourceId,start,end,aspectRatio:$('vcAiRenderRatio').value,layout:'fill',
        audioEnhance:$('vcAiEnhanceSpeech').checked,focalX:Number($('vcAiFocus').value),smartReframe:$('vcAiSmartReframe').checked,
        thumbnailText:$('vcAiThumbnailTitle').value.trim(),thumbnailTime:$('vcAiThumbnailTime').value.trim()===''?null:Number($('vcAiThumbnailTime').value),thumbnailStyle:$('vcAiThumbnailStyle').value,
        overlayText:$('vcAiOverlayText').value.trim(),overlayColor:$('vcAiOverlayColor').value,
        brollSourceId:$('vcAiBrollSource').value||'',brollSourceStart:Number($('vcAiBrollSourceStart').value)||0,
        brollAt:Number($('vcAiBrollAt').value)||0,brollDuration:Number($('vcAiBrollDuration').value)||6,
        voiceoverAssetId:$('vcAiVoiceTrack').value||'',voiceoverAt:Number($('vcAiVoiceAt').value)||0,voiceoverVolume:Number($('vcAiVoiceVolume').value)||1,
        transcriptionId:activeTranscript.id,captionStyle:$('vcAiCaptionStyle').value,captionFont:$('vcAiFont').value
      });
      const began=Date.now();let state=null;
      while(Date.now()-began<60*60*1000){
        await delay(1400);
        state=await api('/api/clip/'+encodeURIComponent(response.id),'GET');
        $('vcAiRenderProgress').style.width=Math.max(2,Math.min(100,Number(state.progress)||0))+'%';
        setRenderStatus(state.message||'Rendering video and timed captions locally…');
        if(state.status==='completed')break;
        if(state.status==='failed')throw new Error(state.error||'The captioned clip failed to render.');
      }
      if(!state||state.status!=='completed')throw new Error('Clip rendering timed out. Check the Windows host.');
      const list=read(STORAGE.exports,[]);
      list.unshift({clipId:response.id,sourceId,sourceTitle:sourceName(sourceId),start,end,aspectRatio:$('vcAiRenderRatio').value,filename:state.filename||'ViceClips-captioned.mp4',createdAt:Date.now(),captions:true});
      write(STORAGE.exports,list.slice(0,80));
      await showRendered(response.id,state.filename||'ViceClips-captioned.mp4');
      window.dispatchEvent(new Event('viceclips:refresh-vault'));
      setRenderStatus('Captioned clip ready. It is also saved in Clip Vault → Recent exports.');
      $('vcAiRenderProgress').style.width='100%';notify('Captioned clip rendered successfully.');
    } catch(e) {
      setRenderStatus(e.message||'The captioned clip could not be rendered.');
      $('vcAiRendered').innerHTML='<div class="vc-empty">'+escape(e.message||'Render failed.')+'</div>';
    } finally {button.disabled=false;button.textContent='Render captioned clip';}
  }

  async function showRendered(clipId, filename) {
    const root=$('vcAiRendered');root.innerHTML='';
    const actions=document.createElement('div');actions.className='vc-ai-rendered-actions';
    const video=document.createElement('video');video.controls=true;video.playsInline=true;video.className='vc-ai-video';
    const preview=await api('/api/clip/'+encodeURIComponent(clipId)+'/preview-ticket','POST');
    video.src=preview.url;
    const download=document.createElement('button');download.type='button';download.className='vc-action';download.textContent='Download MP4';
    download.addEventListener('click',async()=>{try{const t=await api('/api/clip/'+encodeURIComponent(clipId)+'/file-ticket','POST');const a=document.createElement('a');a.href=t.url;a.download=filename;document.body.appendChild(a);a.click();a.remove();}catch(e){notify(e.message||'Download failed.');}});
    actions.append(download);
    try {
      const thumbnail=await api('/api/clip/'+encodeURIComponent(clipId)+'/thumbnail-ticket','POST');
      const cover=document.createElement('img');cover.className='vc-ai-thumbnail';cover.src=thumbnail.url;cover.alt='Generated thumbnail for '+filename;cover.loading='lazy';
      const coverDownload=document.createElement('a');coverDownload.className='vc-action secondary';coverDownload.href=thumbnail.url;coverDownload.download=filename.replace(/\.mp4$/i,'-thumbnail.jpg');coverDownload.textContent='Download thumbnail';
      actions.append(coverDownload);root.append(cover);
    } catch {}
    const xmlLink=document.createElement('a');xmlLink.className='vc-action secondary';xmlLink.href='/api/clip/'+encodeURIComponent(clipId)+'/edit-xml';xmlLink.download='ViceClips-'+clipId+'.fcpxml';xmlLink.textContent='Export project XML';
    xmlLink.title='FCPXML timeline with source, B-roll and voiceover references. Original media must be relinked in your editor.';
    actions.append(xmlLink);
    root.append(video,actions);video.load();
  }

  async function copyTranscript() {
    if(!activeTranscript)return;
    try{await navigator.clipboard.writeText(activeTranscript.transcriptText||'');notify('Transcript copied.');}
    catch{notify('Clipboard access is unavailable.');}
  }

  function downloadTranscript() {
    if(!activeTranscript)return;
    const blob=new Blob([activeTranscript.transcriptText||''],{type:'text/plain;charset=utf-8'});
    const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='ViceClips-transcript.txt';document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
  }



  const VOICEOVER_ASSETS_KEY = 'vc-voiceover-assets-v1';

  function getVoiceoverAssets() {
    try { return JSON.parse(localStorage.getItem(VOICEOVER_ASSETS_KEY) || '[]').filter(x=>x&&x.id); }
    catch { return []; }
  }

  function saveVoiceoverAssets(list) {
    localStorage.setItem(VOICEOVER_ASSETS_KEY,JSON.stringify(list.slice(-30)));
  }

  function refreshVoiceoverOptions() {
    const select=$('vcAiVoiceTrack'); if(!select)return;
    const selected=select.value; select.innerHTML=''; select.add(new Option('No voiceover',''));
    getVoiceoverAssets().forEach(asset=>select.add(new Option(asset.label+' · temporary',asset.id)));
    select.value=Array.from(select.options).some(x=>x.value===selected)?selected:'';
  }

  async function uploadVoiceoverAsset(blob, filename, assetType = 'voiceover') {
    const response=await fetch('/api/voiceover-assets',{
      method:'POST',credentials:'same-origin',
      headers:{
        'Content-Type':'audio/wav',
        'X-ViceClips-Filename':filename,
        'X-ViceClips-Asset-Type':assetType
      },
      body:blob
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.error||'Could not save this WAV as a voiceover track.');
    return data;
  }



  function setTimelineSegment(id, start, length, total, visible = true) {
    const element=$(id);
    if(!element)return;
    if(!visible||!Number.isFinite(start)||!Number.isFinite(length)||length<=0||total<=0){
      element.hidden=true;
      return;
    }
    const left=Math.max(0,Math.min(100,(start/total)*100));
    const width=Math.max(1,Math.min(100-left,(length/total)*100));
    element.style.left=left+'%';
    element.style.width=width+'%';
    element.hidden=false;
  }

  function updateTimeline() {
    if(!$('vcAiTimelineMain'))return;
    const start=Math.max(0,Number($('vcAiStart').value)||0);
    const end=Number($('vcAiEnd').value);
    const total=Number.isFinite(end)&&end>start?end-start:30;
    const mid=total/2;
    $('vcAiTimelineMid').textContent=formatTime(start+mid);
    $('vcAiTimelineEnd').textContent=formatTime(start+total);
    setTimelineSegment('vcAiTimelineMain',0,total,total,true);
    setTimelineSegment('vcAiTimelineCaptions',0,total,total,!!activeTranscript&&!!activeTranscript.words.length);
    const brollSelected=!!$('vcAiBrollSource').value;
    const brollAt=Math.max(0,Number($('vcAiBrollAt').value)||0);
    const brollDuration=Math.max(0,Number($('vcAiBrollDuration').value)||0);
    setTimelineSegment('vcAiTimelineBroll',brollAt,brollDuration,total,brollSelected&&brollDuration>0&&brollAt<total);
    $('vcAiTimelineBrollEmpty').hidden=brollSelected;
    const voiceId=$('vcAiVoiceTrack').value;
    const asset=getVoiceoverAssets().find(item=>item.id===voiceId);
    const voiceAt=Math.max(0,Number($('vcAiVoiceAt').value)||0);
    const voiceDuration=asset&&Number(asset.durationSeconds)>0?Number(asset.durationSeconds):Math.max(0,total-voiceAt);
    setTimelineSegment('vcAiTimelineVoice',voiceAt,voiceDuration,total,!!asset&&voiceAt<total);
    $('vcAiTimelineVoiceEmpty').hidden=!!asset;
    const playhead=$('vcAiTimelinePlayhead');
    playhead.max=String(total);
    if(Number(playhead.value)>total)playhead.value=String(total);
    updateTimelinePlayhead();
  }

  function updateTimelinePlayhead() {
    if(!$('vcAiTimelineCurrent')||!$('vcAiTimelinePlayhead'))return;
    const start=Math.max(0,Number($('vcAiStart').value)||0);
    const offset=Math.max(0,Number($('vcAiTimelinePlayhead').value)||0);
    $('vcAiTimelineCurrent').textContent=formatTime(start+offset);
  }

  function syncDubbingVoiceOptions() {
    const language=$('vcAiDubLanguage').value;
    const voices=language==='ar'
      ? [['abdullah','Abdullah'],['fahad','Fahad'],['sultan','Sultan'],['lulwa','Lulwa'],['noura','Noura'],['aisha','Aisha']]
      : [['hannah','Hannah'],['autumn','Autumn'],['diana','Diana'],['austin','Austin'],['daniel','Daniel'],['troy','Troy']];
    const select=$('vcAiDubVoice'),previous=select.value;
    select.innerHTML='';
    voices.forEach(([value,label])=>select.add(new Option(label,value)));
    select.value=voices.some(item=>item[0]===previous)?previous:voices[0][0];
  }

  function updateDubRange() {
    const start=Number($('vcAiStart')&&$('vcAiStart').value||0);
    const end=Number($('vcAiEnd')&&$('vcAiEnd').value||0);
    const valid=Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end-start>=5&&end-start<=90;
    if($('vcAiDubRange'))$('vcAiDubRange').textContent=valid?formatTime(start)+' – '+formatTime(end)+' · '+Math.round(end-start)+' seconds':'Set a valid 5–90 second range in Caption and Export.';
    if($('vcAiGenerateDub'))$('vcAiGenerateDub').disabled=!activeTranscript||!activeTranscript.words.length||!valid;
  }

  function base64ToArrayBuffer(value) {
    const binary=atob(value),bytes=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    return bytes.buffer;
  }

  function encodeMonoWav(audioBuffer) {
    const samples=audioBuffer.getChannelData(0);
    const bytes=new ArrayBuffer(44+samples.length*2),view=new DataView(bytes);
    const sampleRate=audioBuffer.sampleRate,channels=1,bits=16;
    const write=(offset,value)=>{for(let i=0;i<value.length;i++)view.setUint8(offset+i,value.charCodeAt(i));};
    write(0,'RIFF');view.setUint32(4,36+samples.length*2,true);write(8,'WAVE');write(12,'fmt ');
    view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,channels,true);
    view.setUint32(24,sampleRate,true);view.setUint32(28,sampleRate*channels*bits/8,true);
    view.setUint16(32,channels*bits/8,true);view.setUint16(34,bits,true);write(36,'data');
    view.setUint32(40,samples.length*2,true);
    let offset=44;
    for(let i=0;i<samples.length;i++){
      const sample=Math.max(-1,Math.min(1,samples[i]));
      view.setInt16(offset,sample<0?sample*0x8000:sample*0x7fff,true);
      offset+=2;
    }
    return new Blob([bytes],{type:'audio/wav'});
  }

  async function assembleDubbedTrack(data) {
    const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;
    const Audio=window.AudioContext||window.webkitAudioContext;
    if(!Offline||!Audio)throw new Error('This browser does not support offline audio mixing. Try a current version of Chrome.');
    const decodeContext=new Audio();
    try {
      const decoded=[];
      for(const segment of data.segments){
        const buffer=await decodeContext.decodeAudioData(base64ToArrayBuffer(segment.audioBase64));
        decoded.push({segment,buffer});
      }
      const duration=Number(data.duration);
      const sampleRate=48000;
      const frameCount=Math.ceil(duration*sampleRate);
      if(!Number.isFinite(duration)||duration<=0||duration>90||frameCount>sampleRate*90)throw new Error('The dubbed audio duration is outside the supported range.');
      const offline=new Offline(1,frameCount,sampleRate);
      for(const item of decoded){
        const at=Math.max(0,Number(item.segment.start)||0);
        const slot=Math.max(0.5,Number(item.segment.end)-Number(item.segment.start));
        if(at>=duration)continue;
        const source=offline.createBufferSource();
        source.buffer=item.buffer;
        const requiredRate=item.buffer.duration/slot;
        if(requiredRate>1.65) {
          throw new Error('Translated line '+(Number(item.segment.index)+1)+' is too long for its original speech window. Try a shorter section or a different translation language.');
        }
        const rate=Math.max(1,requiredRate);
        source.playbackRate.value=rate;
        const gain=offline.createGain();gain.gain.value=0.95;
        source.connect(gain);gain.connect(offline.destination);
        source.start(at,0,Math.max(0.01,item.buffer.duration));
      }
      const rendered=await offline.startRendering();
      return encodeMonoWav(rendered);
    } finally {
      try{await decodeContext.close();}catch{}
    }
  }

  async function generateVideoDubbing() {
    if(!activeTranscript||!activeTranscript.id)return notify('Generate a transcript first.');
    const start=Number($('vcAiStart').value),end=Number($('vcAiEnd').value);
    if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end-start<5||end-start>90)return notify('Choose a valid 5–90 second range in Caption and Export.');
    if(end>Number(activeTranscript.duration)+0.25)return notify('The dubbing range must finish inside the source video.');
    const button=$('vcAiGenerateDub');button.disabled=true;button.textContent='Dubbing…';
    $('vcAiDubProgress').style.width='2%';
    $('vcAiDubPreview').innerHTML='<div class="vc-empty">Translating speech and generating timed voice segments…</div>';
    $('vcAiDubStatus').textContent='Preparing timestamped dialogue…';
    try{
      const data=await api('/api/dubbing','POST',{
        transcriptionId:activeTranscript.id,start,end,
        language:$('vcAiDubLanguage').value,voice:$('vcAiDubVoice').value
      });
      $('vcAiDubProgress').style.width='55%';
      $('vcAiDubStatus').textContent='Generated '+data.segmentCount+' spoken lines. Aligning the WAV track to the source transcript…';
      const wav=await assembleDubbedTrack(data);
      $('vcAiDubProgress').style.width='82%';
      const languageName=data.language==='ar'?'Arabic':'English';
      const filename='ViceClips-Dub-'+data.language+'-'+data.voice+'.wav';
      const saved=await uploadVoiceoverAsset(wav,filename,'dubbing');
      const list=getVoiceoverAssets();
      const asset={
        id:saved.id,
        label:'Dubbed '+languageName+' · '+data.voice+' · '+Math.round(data.duration)+'s',
        filename:saved.filename||filename,
        durationSeconds:data.duration,
        assetType:'dubbing',
        dubbing:true,
        sourceStart:start,
        sourceEnd:end,
        createdAt:Date.now()
      };
      list.push(asset);saveVoiceoverAssets(list);refreshVoiceoverOptions();
      window.dispatchEvent(new Event('viceclips:audio-assets-updated'));
      $('vcAiVoiceTrack').value=asset.id;
      $('vcAiVoiceAt').value=0;
      updateTimeline();
      $('vcAiVoiceVolume').value='1';
      const root=$('vcAiDubPreview');root.innerHTML='';
      const heading=document.createElement('b');heading.textContent='Dubbed '+languageName+' track ready';
      const note=document.createElement('p');note.textContent=data.segmentCount+' translated speech segments · '+Math.round(data.duration)+' seconds · '+data.voice+'. The track is now selected in the render audio layer.';
      const transcript=document.createElement('div');transcript.className='vc-ai-dub-lines';
      data.segments.forEach(segment=>{
        const row=document.createElement('div');row.className='vc-ai-dub-line';
        const time=document.createElement('small');time.textContent=formatTime(segment.start)+' – '+formatTime(segment.end);
        const text=document.createElement('span');text.textContent=segment.translatedText;
        row.append(time,text);transcript.append(row);
      });
      root.append(heading,note,transcript);
      const previewUrl=URL.createObjectURL(wav);voiceObjectUrls.push(previewUrl);
      const audio=document.createElement('audio');audio.controls=true;audio.src=previewUrl;audio.className='vc-ai-dub-audio';root.append(audio);
      $('vcAiDubProgress').style.width='100%';
      $('vcAiDubStatus').textContent='Dubbed track saved and selected for the next render. Check the timing and listen before exporting.';
      notify('AI dubbed track is ready and selected in the render audio layer.');
    }catch(error){
      $('vcAiDubStatus').textContent=error.message||'AI dubbing failed.';
      $('vcAiDubPreview').innerHTML='<div class="vc-empty">'+escape(error.message||'AI dubbing failed.')+'</div>';
    }finally{
      button.disabled=!activeTranscript||!activeTranscript.words.length;button.textContent='✦ Translate and create dubbed track';
      updateDubRange();
    }
  }

  function syncVoiceOptions() {
    const language = $('vcAiVoiceLanguage').value;
    const voices = language === 'ar'
      ? [['abdullah','Abdullah'],['fahad','Fahad'],['sultan','Sultan'],['lulwa','Lulwa'],['noura','Noura'],['aisha','Aisha']]
      : [['hannah','Hannah'],['autumn','Autumn'],['diana','Diana'],['austin','Austin'],['daniel','Daniel'],['troy','Troy']];
    const select = $('vcAiVoice'), previous = select.value;
    select.innerHTML = '';
    voices.forEach(([value,label]) => select.add(new Option(label,value)));
    select.value = voices.some(item=>item[0]===previous) ? previous : voices[0][0];
  }

  function useTranscriptExcerpt() {
    if (!activeTranscript || !activeTranscript.transcriptText) return notify('Generate a transcript first.');
    $('vcAiVoiceText').value = activeTranscript.transcriptText.slice(0,800);
    if (activeTranscript.transcriptText.length > 800) notify('The first 800 characters were added. Shorten the excerpt before generating.');
  }

  let voiceObjectUrls = [];
  function clearVoiceOutput() {
    voiceObjectUrls.forEach(url => URL.revokeObjectURL(url));
    voiceObjectUrls = [];
  }

  async function generateVoiceover() {
    const textValue = $('vcAiVoiceText').value.trim();
    if (!textValue) return notify('Enter narration text or add a transcript excerpt.');
    const button = $('vcAiGenerateVoice');
    button.disabled = true; button.textContent = 'Generating…';
    $('vcAiVoiceStatus').textContent = 'Preparing speech segments…';
    $('vcAiVoiceOutput').innerHTML = '<div class="vc-empty">Generating expressive narration audio…</div>';
    clearVoiceOutput();
    try {
      const data = await api('/api/voiceovers','POST',{
        text:textValue,
        language:$('vcAiVoiceLanguage').value,
        voice:$('vcAiVoice').value,
        translate:$('vcAiTranslateVoice').checked
      });
      $('vcAiVoiceStatus').textContent = data.outputText === data.originalText
        ? 'Voiceover generated · '+data.chunks.length+' audio segment(s) · '+data.voice
        : 'Translated script and voiceover generated · '+data.chunks.length+' audio segment(s).';
      const root = $('vcAiVoiceOutput'); root.innerHTML = '';
      if (data.outputText !== data.originalText) {
        const translated = document.createElement('p'); translated.className='vc-ai-translation'; translated.textContent=data.outputText; root.appendChild(translated);
      }
      for (const [index,chunk] of data.chunks.entries()) {
        const row=document.createElement('article');row.className='vc-ai-voice-chunk';
        const heading=document.createElement('b');heading.textContent='Audio segment '+(index+1);
        const script=document.createElement('p');script.textContent=chunk.text;
        const binary=atob(chunk.audioBase64),bytes=new Uint8Array(binary.length);
        for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
        const blob=new Blob([bytes],{type:'audio/wav'}),url=URL.createObjectURL(blob);voiceObjectUrls.push(url);
        let durationSeconds=0;
        try {
          const wavView=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
          const byteRate=wavView.getUint32(28,true),dataBytes=wavView.getUint32(40,true);
          if(byteRate>0&&dataBytes>0)durationSeconds=dataBytes/byteRate;
        } catch {}
        const audio=document.createElement('audio');audio.controls=true;audio.preload='none';audio.src=url;
        const download=document.createElement('a');download.className='vc-action secondary';download.href=url;download.download='ViceClips-voiceover-'+(index+1)+'.wav';download.textContent='Download WAV';
        const useTrack=document.createElement('button');useTrack.type='button';useTrack.className='vc-action';useTrack.textContent='Saving audio track…';useTrack.disabled=true;
        row.append(heading,script,audio,download,useTrack);root.appendChild(row);
        try {
          const filename='ViceClips-'+data.language+'-'+data.voice+'-'+(index+1)+'.wav';
          const saved=await uploadVoiceoverAsset(blob,filename);
          const list=getVoiceoverAssets();
          const asset={id:saved.id,label:data.voice+' · segment '+(index+1),filename:saved.filename||filename,durationSeconds,createdAt:Date.now()};
          list.push(asset);saveVoiceoverAssets(list);
          refreshVoiceoverOptions();
          window.dispatchEvent(new Event('viceclips:audio-assets-updated'));
          useTrack.disabled=false;useTrack.textContent='Use in next render';
          useTrack.addEventListener('click',()=>{
            $('vcAiVoiceTrack').value=asset.id;
            $('vcAiVoiceAt').value=0;
            updateTimeline();
            notify('Voiceover added to the next clip render. It will be mixed with the original audio.');
          });
          $('vcAiVoiceStatus').textContent='Generated '+(index+1)+' of '+data.chunks.length+' voice segment(s) and saved a temporary audio track.';
        } catch(uploadError) {
          useTrack.textContent='Track save failed';useTrack.title=uploadError.message||'Could not save voiceover track.';
          $('vcAiVoiceStatus').textContent='Audio preview is ready, but this segment could not be attached: '+(uploadError.message||'Upload failed.');
        }
      }
      if(!data.chunks.length)root.innerHTML='<div class="vc-empty">No audio segments were returned.</div>';
    } catch(e) {
      $('vcAiVoiceStatus').textContent=e.message||'Voice generation failed.';
      $('vcAiVoiceOutput').innerHTML='<div class="vc-empty">'+escape(e.message||'Voice generation failed.')+'</div>';
    } finally { button.disabled=false;button.textContent='Generate voiceover'; }
  }

  function init() {
    addPage();refreshSources();refreshVoiceoverOptions();
    if(document.querySelector('.nav [data-ai-view="studio"]'))checkProvider();
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();