(() => {
  'use strict';
  if (window.__viceclipsExtrasLoaded) return;
  window.__viceclipsExtrasLoaded = true;

  const $ = id => document.getElementById(id);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const safeJson = (value, fallback) => { try { return JSON.parse(value); } catch { return fallback; } };
  const getSources = () => safeJson(localStorage.getItem('vc-sources') || '[]', []).filter(item => item && item.id && !item.audioOnly);
  const getBrandKit = () => safeJson(localStorage.getItem('vc-brand-kit') || '{}', {});
  const originalFetch = window.fetch.bind(window);

  async function api(path, method, body) {
    const response = await originalFetch(path, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || ('Request failed (' + response.status + ').'));
    return data;
  }

  function showExtra(name, title) {
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.querySelectorAll('.vc-extra-view').forEach(view => view.classList.remove('active'));
    document.querySelectorAll('.nav [data-view]').forEach(button => button.classList.remove('active'));
    document.querySelectorAll('[data-extra-view]').forEach(button => button.classList.toggle('active', button.dataset.extraView === name));
    const target = $('view-' + name);
    if (target) target.classList.add('active');
    if ($('crumb')) $('crumb').textContent = title;
    if (name === 'highlights') refreshSourceOptions();
    if (name === 'brand') loadBrandKit();
    if (name === 'social') { loadSocialSourceOptions(); renderCalendar(); defaultCalendarPlanDate(); }
    if (name === 'team') loadTeamWorkspace();
  }

  function clearExtra() {
    document.querySelectorAll('.vc-extra-view').forEach(view => view.classList.remove('active'));
    document.querySelectorAll('[data-extra-view]').forEach(button => button.classList.remove('active'));
  }

  const nav = document.querySelector('.sidebar .nav');
  if (nav) {
    nav.insertAdjacentHTML('beforeend',
      '<button type="button" data-extra-view="highlights"><span class="nav-icon">✦</span><span class="nav-text">Smart Highlights</span></button>' +
      '<button type="button" data-extra-view="inspiration"><span class="nav-icon">✧</span><span class="nav-text">Inspiration</span></button>' +
      '<button type="button" data-extra-view="brand"><span class="nav-icon">◇</span><span class="nav-text">Brand Kit</span></button>' +
      '<button type="button" data-extra-view="social"><span class="nav-icon">↗</span><span class="nav-text">Social Studio</span></button>' +
      '<button type="button" data-extra-view="team"><span class="nav-icon">◎</span><span class="nav-text">Team Workspace</span></button>'
    );
    nav.querySelectorAll('[data-extra-view]').forEach(button => {
      button.addEventListener('click', () => showExtra(button.dataset.extraView,
        button.dataset.extraView === 'highlights' ? 'Smart Highlights' :
        button.dataset.extraView === 'inspiration' ? 'Inspiration Gallery' :
        button.dataset.extraView === 'brand' ? 'Brand Kit' :
        button.dataset.extraView === 'team' ? 'Team Workspace' : 'Social Studio'));
    });
  }
  document.querySelectorAll('.nav [data-view], [data-go]').forEach(button => {
    button.addEventListener('click', () => { clearExtra(); });
  });

  const main = document.querySelector('.main');
  if (main) {
    main.insertAdjacentHTML('beforeend',
      '<section class="view vc-extra-view" id="view-highlights">' +
        '<div class="vc-extra-head"><div><div class="eyebrow">VICECLIPS MOMENT FINDER</div><h1>Smart Highlights</h1><p>Scan an imported video for scene changes, then review suggested moments and send the ones you like to Clip Studio.</p></div><span class="vc-extra-tag">VISUAL SCAN · BETA</span></div>' +
        '<div class="vc-layout">' +
          '<section class="vc-panel"><h2>Find moments in your video</h2><p>Choose a source and tell ViceClips how many short clips to suggest.</p>' +
            '<div class="vc-field"><label for="vcHighlightSource">SOURCE VIDEO</label><select id="vcHighlightSource"><option value="">Import or download a video first</option></select></div>' +
            '<div class="vc-inline"><div class="vc-field"><label for="vcHighlightCount">NUMBER OF CLIPS</label><select id="vcHighlightCount"><option>3</option><option selected>5</option><option>7</option><option>10</option></select></div>' +
              '<div class="vc-field"><label for="vcHighlightLength">CLIP LENGTH</label><select id="vcHighlightLength"><option value="15">15 seconds</option><option value="30" selected>30 seconds</option><option value="45">45 seconds</option><option value="60">60 seconds</option><option value="90">90 seconds</option></select></div></div>' +
            '<label class="vc-check"><input id="vcScanRights" type="checkbox"><span>I own this video or have the rights and platform permission needed to analyze and edit it.</span></label>' +
            '<button class="vc-action" id="vcScanButton" type="button">✦ Scan for moments</button><div class="vc-status-line" id="vcScanStatus" role="status" aria-live="polite">Your Windows host performs the scan locally.</div>' +
            '<div class="vc-progress"><span id="vcScanProgress"></span></div>' +
            '<div class="vc-notice"><strong>Beta limitation:</strong> this first scanner detects visual scene-change activity. It does not yet understand what people say, identify jokes or gameplay events, or judge emotions. Those require the next speech-and-vision AI layer.</div>' +
          '</section>' +
          '<section class="vc-panel"><div class="vc-inline" style="justify-content:space-between"><div><h2>Suggested moments</h2><p id="vcHighlightSummary">Your scan results will appear here.</p></div><span class="vc-extra-tag" id="vcHighlightCountBadge">0 CLIPS</span></div>' +
            '<div class="vc-stat-row"><div class="vc-stat"><strong id="vcSceneCount">—</strong><span>Scene changes</span></div><div class="vc-stat"><strong id="vcDurationStat">—</strong><span>Video duration</span></div><div class="vc-stat"><strong id="vcSourceStat">—</strong><span>Source status</span></div></div>' +
            '<div class="vc-results" id="vcHighlightResults"><div class="vc-empty">Choose a source, then run Smart Highlights to see suggested moments.</div></div>' +
          '</section>' +
        '</div>' +
        '<p class="vc-footer-note">The activity score is a visual-change heuristic, not a prediction of virality or viewer retention. Review every suggested moment before publishing.</p>' +
      '</section>' +

      '<section class="view vc-extra-view" id="view-brand">' +
        '<div class="vc-extra-head"><div><div class="eyebrow">YOUR CREATOR IDENTITY</div><h1>Brand Kit</h1><p>Save a simple signature look and apply its export text and colour to clips rendered in Clip Studio.</p></div><span class="vc-extra-tag">SAVED IN THIS BROWSER</span></div>' +
        '<div class="vc-layout">' +
          '<section class="vc-panel"><h2>Brand settings</h2><p>These settings are stored in this browser. Your chosen overlay text and colour are used in new exports.</p>' +
            '<div class="vc-field"><label for="vcBrandName">BRAND / CHANNEL NAME</label><input id="vcBrandName" maxlength="48" placeholder="e.g. Notuff Gaming"></div>' +
            '<div class="vc-field"><label for="vcBrandTagline">TAGLINE</label><input id="vcBrandTagline" maxlength="80" placeholder="e.g. Best moments. No filler."></div>' +
            '<div class="vc-field"><label for="vcBrandOverlay">DEFAULT VIDEO OVERLAY TEXT</label><input id="vcBrandOverlay" maxlength="100" placeholder="e.g. FOLLOW FOR MORE"></div>' +
            '<div class="vc-field"><label for="vcBrandTemplate">BRAND TEMPLATE</label><select id="vcBrandTemplate"><option value="gaming">Gaming Impact</option><option value="podcast">Podcast Minimal</option><option value="neon">Neon Stream</option><option value="clean">Clean Creator</option><option value="custom">Custom</option></select></div>' +
            '<div class="vc-field"><label for="vcBrandCaptionStyle">CAPTION PRESET</label><select id="vcBrandCaptionStyle"><option value="gaming">Gaming Impact</option><option value="podcast">Podcast Minimal</option><option value="neon">Neon Stream</option><option value="karaoke">Karaoke Highlight</option><option value="bold">Bold Creator</option><option value="clean">Clean Subtitles</option></select></div>' +
            '<div class="vc-field"><label for="vcBrandFont">CAPTION FONT</label><select id="vcBrandFont"><option>Arial</option><option>Arial Black</option><option>Verdana</option><option>Trebuchet MS</option><option>Georgia</option><option>Impact</option></select></div>' +
            '<div class="vc-field"><label for="vcBrandThumbnailStyle">THUMBNAIL STYLE</label><select id="vcBrandThumbnailStyle"><option value="impact">Impact · bold cover</option><option value="gaming">Gaming · yellow highlight</option><option value="podcast">Podcast · minimal</option><option value="neon">Neon · cyan</option><option value="clean">Clean · no panel</option></select></div>' +
            '<div class="vc-field"><label for="vcBrandColor">SIGNATURE TEXT COLOUR</label><input id="vcBrandColor" type="color" value="#ffffff"></div>' +
            '<button class="vc-action" id="vcSaveBrand" type="button">Save brand kit</button><div class="vc-status-line" id="vcBrandStatus" role="status"></div>' +
          '</section>' +
          '<section class="vc-panel"><h2>Live brand preview</h2><p>A preview of the channel identity and the overlay colour saved with your kit.</p>' +
            '<div class="vc-brand-preview" id="vcBrandPreview"><div><strong id="vcBrandPreviewName">YOUR CHANNEL</strong><span id="vcBrandPreviewTagline">YOUR SIGNATURE STYLE</span></div></div>' +
            '<div class="vc-notice">Templates now apply a coordinated caption style, overlay text and signature colour to new AI Studio exports. Multi-layer logo placement and animated intro/outro scenes are still separate editor features.</div>' +
            '<button class="vc-action secondary" id="vcApplyBrand" type="button">Apply defaults in Clip Studio</button>' +
          '</section>' +
        '</div>' +
      '</section>' +

      '<section class="view vc-extra-view" id="view-social">' +
        '<div class="vc-extra-head"><div><div class="eyebrow">PUBLISHING WORKSPACE</div><h1>Social Studio</h1><p>Prepare platform-ready titles, captions and hashtags, then copy your post pack into the social app you use.</p></div><span class="vc-extra-tag">POST PACK BUILDER</span></div>' +
        '<div class="vc-layout">' +
          '<section class="vc-panel"><h2>Build a post pack</h2><p>Use the clip title and a short description of the moment to prepare social copy.</p>' +
            '<div class="vc-field"><label for="vcSocialSource">CLIP / SOURCE</label><select id="vcSocialSource"><option value="">Choose an imported video</option></select></div>' +
            '<div class="vc-field"><label for="vcSocialMoment">WHAT HAPPENS IN THIS CLIP?</label><textarea id="vcSocialMoment" maxlength="240" placeholder="e.g. I survive a 1v4 clutch with one HP."></textarea></div>' +
            '<div class="vc-field"><label for="vcSocialPlatform">PLATFORM</label><select id="vcSocialPlatform"><option value="TikTok">TikTok</option><option value="YouTube Shorts">YouTube Shorts</option><option value="Instagram Reels">Instagram Reels</option></select></div>' +
            '<button class="vc-action" id="vcGeneratePack" type="button">Create post pack</button>' +
            '<div class="vc-status-line" id="vcSocialStatus" role="status"></div>' +
          '</section>' +
          '<section class="vc-panel"><h2>Copy-ready post</h2><p>Review the copy, make any changes, then copy it.</p>' +
            '<div class="vc-field"><label for="vcSocialOutput">TITLE, DESCRIPTION & HASHTAGS</label><textarea class="vc-copy-output" id="vcSocialOutput" placeholder="Your post pack will appear here."></textarea></div>' +
            '<button class="vc-action secondary" id="vcCopyPack" type="button">Copy post pack</button>' +
          '</section>' +
        '</div>' +
        '<section class="vc-panel" style="margin-top:16px"><h2>Hook Lab · A/B opening ideas</h2><p>Draft three alternative opening lines from your description. These are editable writing patterns, not AI-generated predictions.</p>' +
          '<div class="vc-field"><label for="vcHookTopic">CLIP TOPIC OR MOMENT</label><input id="vcHookTopic" maxlength="160" placeholder="Describe the moment you want people to watch"></div>' +
          '<button class="vc-action secondary" id="vcGenerateHooks" type="button">Draft 3 hook ideas</button>' +
          '<div class="vc-hook-list" id="vcHookList" style="margin-top:12px"><div class="vc-empty">Describe your clip to draft different openings.</div></div>' +
        '</section>' +
        '<section class="vc-panel vc-calendar-panel" style="margin-top:16px"><div class="vc-inline" style="justify-content:space-between"><div><h2>Content Calendar</h2><p>Plan your next posts and keep a publishing checklist in one place.</p></div><span class="vc-extra-tag">WORKSPACE SCHEDULER</span></div>' +
          '<section class="vc-calendar-plan"><div class="vc-ai-cardhead"><div><h3>AI Calendar Planner</h3><p>Generate a varied 7, 14 or 30-post schedule from one campaign brief.</p></div><span class="vc-extra-tag">AI PLAN</span></div>' +
            '<div class="vc-field"><label for="vcCalendarCampaign">CAMPAIGN / CHANNEL BRIEF</label><textarea id="vcCalendarCampaign" maxlength="1000" placeholder="Describe your channel, audience, video niche and the kind of clips you want to post…"></textarea></div>' +
            '<div class="vc-calendar-plan-grid"><div class="vc-field"><label for="vcCalendarPlanCount">NUMBER OF POSTS</label><select id="vcCalendarPlanCount"><option value="7">7 posts</option><option value="14" selected>14 posts</option><option value="30">30 posts</option></select></div>' +
              '<div class="vc-field"><label for="vcCalendarPlanStart">FIRST POST DATE & TIME</label><input id="vcCalendarPlanStart" type="datetime-local"></div>' +
              '<div class="vc-field"><label for="vcCalendarPlanCadence">POST EVERY</label><select id="vcCalendarPlanCadence"><option value="1">1 day</option><option value="2">2 days</option><option value="3">3 days</option></select></div></div>' +
            '<div class="vc-field"><label>PLATFORMS</label><div class="vc-plan-platforms">' +
              '<label><input type="checkbox" data-calendar-platform value="TikTok" checked><span>TikTok</span></label>' +
              '<label><input type="checkbox" data-calendar-platform value="YouTube Shorts" checked><span>YouTube Shorts</span></label>' +
              '<label><input type="checkbox" data-calendar-platform value="Instagram Reels" checked><span>Instagram Reels</span></label>' +
              '<label><input type="checkbox" data-calendar-platform value="Facebook Reels"><span>Facebook Reels</span></label>' +
              '<label><input type="checkbox" data-calendar-platform value="LinkedIn"><span>LinkedIn</span></label>' +
              '<label><input type="checkbox" data-calendar-platform value="X"><span>X</span></label>' +
            '</div></div>' +
            '<div class="vc-inline"><button class="vc-action" id="vcCalendarGeneratePlan" type="button">✦ Generate content plan</button><span class="vc-status-line" id="vcCalendarPlanStatus" role="status" aria-live="polite">Creates copy and visual ideas. It does not auto-publish.</span></div>' +
            '<div id="vcCalendarPlanPreview" class="vc-calendar-plan-preview"><div class="vc-empty">Your AI-generated posting plan will appear here for review.</div></div>' +
            '<button class="vc-action secondary" id="vcCalendarSavePlan" type="button" disabled>Save all posts to calendar</button>' +
          '</section>' +
          '<div class="vc-calendar-form"><div class="vc-field"><label for="vcCalendarPlatform">PLATFORM</label><select id="vcCalendarPlatform"><option>TikTok</option><option>YouTube Shorts</option><option>Instagram Reels</option><option>Facebook Reels</option><option>LinkedIn</option><option>X</option></select></div>' +
          '<div class="vc-field"><label for="vcCalendarDate">SCHEDULED DATE & TIME</label><input id="vcCalendarDate" type="datetime-local"></div></div>' +
          '<div class="vc-field"><label for="vcCalendarCaption">POST CAPTION</label><textarea id="vcCalendarCaption" maxlength="2200" placeholder="Paste your final caption, description and hashtags."></textarea></div>' +
          '<div class="vc-inline"><button class="vc-action" id="vcCalendarSave" type="button">Add to calendar</button><button class="vc-action secondary" id="vcCalendarUsePack" type="button">Use generated post pack</button></div>' +
          '<div class="vc-status-line" id="vcCalendarStatus" role="status"></div><div class="vc-calendar-list" id="vcCalendarList"><div class="vc-empty">Your planned posts will appear here.</div></div>' +
        '</section>' +
        '<p class="vc-footer-note">The calendar stores a local publishing plan in this browser. It does not automatically publish, connect social accounts or fetch platform analytics; those require platform-specific OAuth approval and a backend publishing service.</p>' +
      '</section>'
    );
  }


  if (main && !$('view-team')) {
    main.insertAdjacentHTML('beforeend',
      '<section class="view vc-extra-view" id="view-team">' +
        '<div class="vc-extra-head"><div><div class="eyebrow">COLLABORATION WORKSPACE</div><h1>Team Workspace</h1><p>Invite editors and viewers, switch between workspaces and control who can access your creator projects.</p></div><span class="vc-extra-tag">ACCOUNT FEATURE</span></div>' +
        '<div class="vc-team-grid">' +
          '<section class="vc-panel"><div class="vc-ai-cardhead"><div><h2>Workspace members</h2><p>People who can access the current workspace.</p></div><span class="vc-extra-tag" id="vcTeamMemberCount">— MEMBERS</span></div>' +
            '<div class="vc-field"><label for="vcTeamWorkspaceSelect">CURRENT WORKSPACE</label><select id="vcTeamWorkspaceSelect"><option value="">Loading workspaces…</option></select></div>' +
            '<div id="vcTeamMembers" class="vc-team-members"><div class="vc-empty">Sign in to a personal account to load team members.</div></div>' +
            '<div class="vc-team-invites"><h3>Pending invitations</h3><div id="vcTeamPending"><div class="vc-empty">No invitations loaded.</div></div></div>' +
          '</section>' +
          '<section class="vc-panel"><div class="vc-ai-cardhead"><div><h2>Invite a teammate</h2><p>Generate a time-limited invite code for a specific email account.</p></div><span class="vc-ai-step">01</span></div>' +
            '<div class="vc-field"><label for="vcTeamInviteEmail">TEAMMATE EMAIL</label><input id="vcTeamInviteEmail" type="email" maxlength="254" placeholder="teammate@example.com"></div>' +
            '<div class="vc-field"><label for="vcTeamInviteRole">ROLE</label><select id="vcTeamInviteRole"><option value="editor">Editor · can work on the workspace</option><option value="viewer">Viewer · read-only team member</option></select></div>' +
            '<button class="vc-action" id="vcTeamInviteButton" type="button">Generate invitation code</button>' +
            '<div class="vc-team-invite-result" id="vcTeamInviteResult"><div class="vc-empty">An invitation code will appear here after creation.</div></div>' +
            '<div class="vc-notice">ViceClips does not have an email delivery provider connected yet. Copy the code and send it to the exact email address you invited. The code expires after seven days.</div>' +
            '<div class="vc-team-accept"><h3>Accept an invitation</h3><p>Paste a code you received for this email account.</p><div class="vc-field"><label for="vcTeamAcceptToken">INVITATION CODE</label><input id="vcTeamAcceptToken" type="password" maxlength="64" placeholder="Paste your 64-character code"></div><button class="vc-action secondary" id="vcTeamAcceptButton" type="button">Accept invitation</button></div>' +
            '<div id="vcTeamStatus" class="vc-status-line" role="status" aria-live="polite"></div>' +
          '</section>' +
        '</div>' +
        '<section class="vc-panel vc-developer-panel"><div class="vc-ai-cardhead"><div><h2>Developer API & MCP</h2><p>Create workspace-scoped API keys for REST integrations and MCP-compatible AI tools.</p></div><span class="vc-extra-tag">INTEGRATIONS</span></div>'+
          '<div class="vc-team-api-create"><div class="vc-field"><label for="vcApiKeyLabel">KEY NAME</label><input id="vcApiKeyLabel" maxlength="60" placeholder="e.g. My automation agent"></div>'+
          '<div class="vc-field"><label for="vcApiKeyExpiry">EXPIRES AFTER</label><select id="vcApiKeyExpiry"><option value="7">7 days</option><option value="30">30 days</option><option value="90" selected>90 days</option><option value="365">1 year</option></select></div></div>'+
          '<div class="vc-team-api-scopes"><label><input type="checkbox" data-api-scope="workspace:read" checked><span>Workspace read</span></label><label><input type="checkbox" data-api-scope="jobs:read" checked><span>Jobs read</span></label><label><input type="checkbox" data-api-scope="jobs:write"><span>Submit downloads</span></label><label><input type="checkbox" data-api-scope="clips:read" checked><span>Clips read</span></label><label><input type="checkbox" data-api-scope="clips:write"><span>Render clips</span></label><label><input type="checkbox" data-api-scope="ai:run"><span>Run AI tools</span></label><label><input type="checkbox" data-api-scope="timeline:export"><span>Export XML timelines</span></label></div>'+
          '<button id="vcCreateApiKey" class="vc-action" type="button">Create API key</button>'+
          '<div id="vcNewApiKey" class="vc-team-invite-result"><div class="vc-empty">Your new key will appear once. Store it somewhere secure.</div></div>'+
          '<div class="vc-team-api-list" id="vcApiKeyList"><div class="vc-empty">Loading API keys…</div></div>'+
          '<div class="vc-team-mcp-guide"><h3>MCP connection</h3><p>Use this server URL in an MCP client that supports Streamable HTTP and protocol version 2026-07-28. Authenticate with your API key as a Bearer token.</p><code id="vcMcpEndpoint">https://your-viceclips-domain/mcp</code><button id="vcCopyMcpEndpoint" class="vc-action secondary" type="button">Copy MCP endpoint</button><pre>{&#10;  "url": "https://your-viceclips-domain/mcp",&#10;  "headers": { "Authorization": "Bearer YOUR_VICECLIPS_API_KEY" },&#10;  "protocolVersion": "2026-07-28"&#10;}</pre><p>Available tools include workspace info, recent jobs, job status, clip listing, source downloads, local clip rendering, transcript generation, AI highlights and FCPXML export. The paired Windows worker must be online for new media jobs.</p></div>'+
        '</section>'+
        '<p class="vc-footer-note">Team Workspace requires a PostgreSQL-backed account. Workspace members share access to the workspace; editors/viewers currently use shared workspace access rather than per-project sharing. Owner/admin members manage invitations, membership and API keys. Invitation delivery is manual until an email provider is configured.</p>' +
      '</section>'
    );
  }


  if (main && !$('view-inspiration')) {
    main.insertAdjacentHTML('beforeend',
      '<section class="view vc-extra-view" id="view-inspiration">' +
        '<div class="vc-extra-head"><div><div class="eyebrow">CREATOR PROMPT LIBRARY</div><h1>Inspiration Gallery</h1><p>Choose a starting recipe for AI Producer. Each prompt can be edited in AI Studio before you run it.</p></div><span class="vc-extra-tag">PROMPT RECIPES</span></div>' +
        '<div class="vc-inspiration-callout"><b>ClipAnything · custom instructions</b><span>Pick a recipe below or write your own instructions. ViceClips analyzes the transcript and returns timestamped candidate moments for you to review.</span></div>' +
        '<div class="vc-inspiration-grid" id="vcInspirationGrid"><div class="vc-empty">Loading creator prompts…</div></div>' +
        '<section class="vc-panel vc-inspiration-custom"><div class="vc-ai-cardhead"><div><h2>Build your own prompt</h2><p>Tell ViceClips exactly what moments to look for.</p></div><span class="vc-ai-step">CUSTOM</span></div>' +
          '<div class="vc-field"><label for="vcInspirationType">CONTENT TYPE</label><select id="vcInspirationType"><option value="gaming">Gaming</option><option value="podcast">Podcast</option><option value="streamer">Streaming</option><option value="sports">Sports</option><option value="tutorial">Tutorial</option><option value="general" selected>General</option></select></div>' +
          '<div class="vc-field"><label for="vcInspirationPrompt">YOUR INSTRUCTIONS</label><textarea id="vcInspirationPrompt" maxlength="500" placeholder="Example: Find the 5 most surprising reactions, keep the complete setup and payoff, and skip introductions."></textarea></div>' +
          '<button class="vc-action" id="vcInspirationUseCustom" type="button">Use custom prompt in AI Studio</button>' +
        '</section>' +
      '</section>'
    );
    renderInspirationGallery();
  }


  const inspirationPrompts = [
    {title:'The impossible clutch',category:'Gaming',contentType:'gaming',description:'Find a complete high-pressure play with a clear setup and payoff.',instructions:'Find the most impressive clutch plays, close fights, last-second escapes and comebacks. Include enough lead-in to understand the situation and keep the full payoff. Skip routine gameplay.'},
    {title:'Funny fails and reactions',category:'Gaming',contentType:'gaming',description:'Prioritize surprising mistakes, funny reactions and unexpected outcomes.',instructions:'Find the funniest fails, unexpected glitches, surprising reactions and moments where the outcome is genuinely entertaining. Include the reaction after the moment and avoid clips that need too much context.'},
    {title:'The strongest podcast take',category:'Podcast',contentType:'podcast',description:'Find a clear opinion or surprising statement with enough context.',instructions:'Find the most interesting, bold or surprising statements. Include the question or setup if needed, preserve the complete point and avoid clipping a sentence before its explanation.'},
    {title:'The story with a payoff',category:'Podcast',contentType:'podcast',description:'Find personal stories with a turning point or satisfying ending.',instructions:'Find stories with a strong opening, clear turning point and satisfying payoff. Keep the full story arc when possible, including the final reveal or lesson. Avoid introductions and unfinished anecdotes.'},
    {title:'Streamer peak moment',category:'Streaming',contentType:'streamer',description:'Find strong reactions, chat moments and exciting live events.',instructions:'Find high-energy streamer reactions, funny chat interactions, unexpected live events and moments with a visible emotional response. Include the event that triggered the reaction and the payoff afterward.'},
    {title:'The decisive sports moment',category:'Sports',contentType:'sports',description:'Find a decisive action or turning point in the match.',instructions:'Find the most decisive plays, skillful actions, momentum shifts and exciting finishes. Preserve the build-up and immediate reaction. Prefer moments that are understandable without the entire match.'},
    {title:'The satisfying aha moment',category:'Tutorial',contentType:'tutorial',description:'Find an explanation or demonstration that teaches one useful idea.',instructions:'Find concise explanations, practical demonstrations and aha moments that solve a clear problem. Include the problem and the useful result. Avoid long introductions and incomplete instructions.'},
    {title:'The best general story',category:'General',contentType:'general',description:'Look for an interesting hook, emotional beat and complete ending.',instructions:'Find distinct moments with a strong hook, surprise, humor, useful insight or emotional payoff. Preserve enough context to make each clip understandable and finish on a complete thought.'}
  ];

  function renderInspirationGallery() {
    const root=$('vcInspirationGrid');if(!root)return;
    root.innerHTML='';
    inspirationPrompts.forEach((item,index)=>{
      const card=document.createElement('article');card.className='vc-inspiration-card';
      const number=document.createElement('span');number.className='vc-inspiration-number';number.textContent=String(index+1).padStart(2,'0');
      const category=document.createElement('span');category.className='vc-extra-tag';category.textContent=item.category.toUpperCase();
      const title=document.createElement('h3');title.textContent=item.title;
      const description=document.createElement('p');description.textContent=item.description;
      const prompt=document.createElement('p');prompt.className='vc-inspiration-prompt';prompt.textContent=item.instructions;
      const button=document.createElement('button');button.type='button';button.className='vc-action';button.textContent='Use this prompt';
      button.addEventListener('click',()=>useInspirationPrompt(item.contentType,item.instructions));
      card.append(number,category,title,description,prompt,button);root.append(card);
    });
  }

  function useInspirationPrompt(contentType,instructions) {
    const type=$('vcAiContentType'),prompt=$('vcAiInstructions');
    if(type)type.value=contentType;
    if(prompt)prompt.value=instructions;
    const studio=document.querySelector('.nav [data-ai-view="studio"]');
    if(studio)studio.click();
    if(window.notify)window.notify('Inspiration prompt loaded in AI Studio. Choose a source and generate a transcript first.');
  }

  async function loadTeamWorkspace() {
    const membersRoot=$('vcTeamMembers');
    if(!membersRoot)return;
    membersRoot.innerHTML='<div class="vc-empty">Loading workspace…</div>';
    $('vcTeamPending').innerHTML='<div class="vc-empty">Loading invitations…</div>';
    $('vcTeamStatus').textContent='';
    try {
      const data=await api('/api/team','GET');
      const selector=$('vcTeamWorkspaceSelect');
      selector.innerHTML='';
      (data.workspaces||[]).forEach(workspace=>selector.add(new Option(workspace.name+' · '+workspace.role,workspace.id)));
      selector.value=data.workspace.id;
      selector.disabled=(data.workspaces||[]).length<2;
      $('vcTeamInviteButton').disabled=!data.canManage;
      $('vcTeamInviteEmail').disabled=!data.canManage;
      $('vcTeamInviteRole').disabled=!data.canManage;
      $('vcTeamMemberCount').textContent=(data.members||[]).length+' MEMBERS';
      membersRoot.innerHTML='';
      (data.members||[]).forEach(member=>{
        const card=document.createElement('article');card.className='vc-team-member';
        const main=document.createElement('div');main.className='vc-team-member-main';
        const avatar=document.createElement('span');avatar.className='vc-team-avatar';avatar.textContent=(member.displayName||member.email||'?').trim().charAt(0).toUpperCase();
        const copy=document.createElement('div');copy.className='vc-team-member-copy';
        const name=document.createElement('b');name.textContent=member.displayName||member.email;
        const email=document.createElement('small');email.textContent=member.email;
        copy.append(name,email);main.append(avatar,copy);
        const meta=document.createElement('div');meta.className='vc-team-member-meta';
        const role=document.createElement('span');role.className='vc-extra-tag';role.textContent=String(member.role||'member').toUpperCase();
        meta.append(role);
        if(data.canManage&&member.role!=='owner'){
          const remove=document.createElement('button');remove.type='button';remove.className='vc-action secondary';remove.textContent='Remove';
          remove.addEventListener('click',async()=>{
            if(!window.confirm('Remove '+(member.displayName||member.email)+' from this workspace?'))return;
            try{await api('/api/team/members/'+encodeURIComponent(member.id),'DELETE');loadTeamWorkspace();}
            catch(error){$('vcTeamStatus').textContent=error.message||'Could not remove member.';}
          });
          meta.append(remove);
        }
        card.append(main,meta);membersRoot.append(card);
      });
      if(!(data.members||[]).length)membersRoot.innerHTML='<div class="vc-empty">No workspace members found.</div>';
      const pending=$('vcTeamPending');pending.innerHTML='';
      (data.invites||[]).forEach(invite=>{
        const card=document.createElement('article');card.className='vc-team-pending-item';
        const detail=document.createElement('div');detail.className='vc-team-member-copy';
        const email=document.createElement('b');email.textContent=invite.invited_email;
        const role=document.createElement('small');role.textContent=String(invite.role).toUpperCase()+' · expires '+new Date(invite.expires_at).toLocaleString();
        detail.append(email,role);card.append(detail);
        if(data.canManage){
          const revoke=document.createElement('button');revoke.type='button';revoke.className='vc-action secondary';revoke.textContent='Revoke';
          revoke.addEventListener('click',async()=>{try{await api('/api/team/invites/'+encodeURIComponent(invite.id),'DELETE');loadTeamWorkspace();}catch(error){$('vcTeamStatus').textContent=error.message;}});
          card.append(revoke);
        }
        pending.append(card);
      });
      if(!(data.invites||[]).length)pending.innerHTML='<div class="vc-empty">No pending invitations.</div>';
      $('vcTeamStatus').textContent='Workspace: '+data.workspace.name+' · Your role: '+data.role+'.';
      await loadDeveloperKeys(data.canManage);
    } catch(error) {
      membersRoot.innerHTML='<div class="vc-empty">'+escapeText(error.message||'Team Workspace is unavailable.')+'</div>';
      $('vcTeamPending').innerHTML='';
      $('vcTeamInviteButton').disabled=true;
      $('vcTeamInviteEmail').disabled=true;
      $('vcTeamInviteRole').disabled=true;
      $('vcTeamStatus').textContent=error.message||'Sign in with a database-backed account to use Team Workspace.';
    }
  }


  async function loadDeveloperKeys(canManage) {
    const root=$('vcApiKeyList');if(!root)return;
    root.innerHTML='<div class="vc-empty">Loading API keys…</div>';
    try {
      const data=await api('/api/developer/keys','GET');
      root.innerHTML='';
      if(!(data.keys||[]).length){root.innerHTML='<div class="vc-empty">No active API keys for this workspace.</div>';return;}
      data.keys.forEach(key=>{
        const card=document.createElement('article');card.className='vc-api-key-item';
        const details=document.createElement('div');details.className='vc-team-member-copy';
        const label=document.createElement('b');label.textContent=key.label;
        const prefix=document.createElement('code');prefix.textContent=key.key_prefix+'…';
        const scopes=document.createElement('small');scopes.textContent=(key.scopes||[]).join(' · ');
        const lastUsed=document.createElement('small');lastUsed.textContent=key.last_used_at?'Last used '+new Date(key.last_used_at).toLocaleString():'Never used';
        details.append(label,prefix,scopes,lastUsed);card.append(details);
        if(canManage){
          const revoke=document.createElement('button');revoke.type='button';revoke.className='vc-action secondary';revoke.textContent='Revoke';
          revoke.addEventListener('click',async()=>{try{await api('/api/developer/keys/'+encodeURIComponent(key.id),'DELETE');loadDeveloperKeys(canManage);}catch(error){$('vcTeamStatus').textContent=error.message;}});
          card.append(revoke);
        }
        root.append(card);
      });
    } catch(error) {
      root.innerHTML='<div class="vc-empty">'+escapeText(error.message||'Could not load API keys.')+'</div>';
    }
    if($('vcCreateApiKey'))$('vcCreateApiKey').disabled=!canManage;
  }

  async function createDeveloperApiKey() {
    const label=$('vcApiKeyLabel').value.trim()||'ViceClips integration';
    const scopes=Array.from(document.querySelectorAll('[data-api-scope]:checked')).map(input=>input.dataset.apiScope);
    if(!scopes.length){$('vcTeamStatus').textContent='Select at least one API permission.';return;}
    const button=$('vcCreateApiKey');button.disabled=true;button.textContent='Creating key…';
    try {
      const data=await api('/api/developer/keys','POST',{label,scopes,expiryDays:Number($('vcApiKeyExpiry').value)});
      const root=$('vcNewApiKey');root.innerHTML='';
      const note=document.createElement('p');note.textContent='Copy this API key now. ViceClips will not show the full value again.';
      const key=document.createElement('code');key.className='vc-team-invite-code';key.textContent=data.token;
      const copy=document.createElement('button');copy.type='button';copy.className='vc-action secondary';copy.textContent='Copy API key';copy.addEventListener('click',()=>copyText(data.token));
      root.append(note,key,copy);
      $('vcTeamStatus').textContent='API key created with '+scopes.length+' permission(s).';
      loadDeveloperKeys(true);
    } catch(error) {$('vcTeamStatus').textContent=error.message||'Could not create API key.';}
    finally {button.disabled=false;button.textContent='Create API key';}
  }

  async function createTeamInvite() {
    const email=$('vcTeamInviteEmail').value.trim();
    if(!email){$('vcTeamStatus').textContent='Enter the teammate email address.';return;}
    const button=$('vcTeamInviteButton');button.disabled=true;button.textContent='Creating…';
    try {
      const result=await api('/api/team/invites','POST',{email,role:$('vcTeamInviteRole').value});
      const root=$('vcTeamInviteResult');root.innerHTML='';
      const label=document.createElement('p');label.textContent='Send this code to '+result.invite.invited_email+'. Expires '+new Date(result.invite.expires_at).toLocaleString()+'.';
      const code=document.createElement('code');code.className='vc-team-invite-code';code.textContent=result.token;
      const copy=document.createElement('button');copy.type='button';copy.className='vc-action secondary';copy.textContent='Copy invitation code';copy.addEventListener('click',()=>copyText(result.token));
      root.append(label,code,copy);
      $('vcTeamInviteEmail').value='';
      $('vcTeamStatus').textContent=result.message||'Invitation created.';
      loadTeamWorkspace();
    } catch(error) {
      $('vcTeamStatus').textContent=error.message||'Could not create invitation.';
    } finally {button.disabled=false;button.textContent='Generate invitation code';}
  }

  async function acceptTeamInvite() {
    const token=$('vcTeamAcceptToken').value.trim();
    if(!token){$('vcTeamStatus').textContent='Paste the invitation code first.';return;}
    const button=$('vcTeamAcceptButton');button.disabled=true;button.textContent='Accepting…';
    try {
      const data=await api('/api/team/accept','POST',{token});
      $('vcTeamAcceptToken').value='';
      $('vcTeamStatus').textContent='Invitation accepted. Switched to '+(data.workspace&&data.workspace.name||'the invited workspace')+'.';
      loadTeamWorkspace();
    } catch(error) {$('vcTeamStatus').textContent=error.message||'Could not accept this invitation.';}
    finally {button.disabled=false;button.textContent='Accept invitation';}
  }

  function refreshSourceOptions() {
    const select = $('vcHighlightSource');
    if (!select) return;
    const previous = select.value;
    const sources = getSources();
    select.innerHTML = '';
    if (!sources.length) {
      select.add(new Option('Import or download a video first', ''));
      return;
    }
    sources.forEach(source => select.add(new Option(source.title || source.filename || 'Video source', source.id)));
    select.value = sources.some(source => source.id === previous) ? previous : sources[0].id;
  }

  function loadSocialSourceOptions() {
    const select = $('vcSocialSource');
    if (!select) return;
    const previous = select.value;
    const sources = getSources();
    select.innerHTML = '';
    if (!sources.length) {
      select.add(new Option('Import or download a video first', ''));
      return;
    }
    sources.forEach(source => select.add(new Option(source.title || source.filename || 'Video source', source.id)));
    select.value = sources.some(source => source.id === previous) ? previous : sources[0].id;
  }

  function fmtTime(value) {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }

  function saveLocalHistory(sourceId, start, end, score, reason) {
    const list = safeJson(localStorage.getItem('vc-smart-suggestions') || '[]', []);
    list.unshift({ sourceId, start, end, score, reason, created: Date.now() });
    localStorage.setItem('vc-smart-suggestions', JSON.stringify(list.slice(0, 50)));
  }

  function renderSuggestions(data, sourceId) {
    const root = $('vcHighlightResults');
    root.innerHTML = '';
    const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    $('vcHighlightCountBadge').textContent = suggestions.length + ' CLIPS';
    $('vcSceneCount').textContent = data.sceneCount === undefined ? '—' : String(data.sceneCount);
    $('vcDurationStat').textContent = data.duration ? fmtTime(data.duration) : '—';
    $('vcSourceStat').textContent = 'Scanned';
    $('vcHighlightSummary').textContent = suggestions.length
      ? 'Review each suggested range. Open one in Clip Studio to make your edit.'
      : 'No scene-change candidates were found. Try another source or a different clip length.';
    if (!suggestions.length) {
      root.innerHTML = '<div class="vc-empty">No moments were suggested. This does not mean the video has no good highlights; this beta scanner only looks for visual scene changes.</div>';
      return;
    }
    suggestions.forEach((item, index) => {
      const card = document.createElement('article');
      card.className = 'vc-result';
      const rank = document.createElement('div');
      rank.className = 'vc-result-rank';
      rank.textContent = String(index + 1).padStart(2, '0');
      const details = document.createElement('div');
      details.className = 'vc-result-main';
      const title = document.createElement('div');
      title.className = 'vc-result-title';
      title.textContent = fmtTime(item.start) + ' – ' + fmtTime(item.end);
      const meta = document.createElement('div');
      meta.className = 'vc-result-meta';
      meta.textContent = (item.reason || 'Visual scene activity') + ' · ' + Math.round(item.duration || 0) + ' sec';
      const scoreLine = document.createElement('div');
      scoreLine.className = 'vc-progress';
      const scoreFill = document.createElement('span');
      scoreFill.style.width = Math.max(0, Math.min(100, Number(item.score) || 0)) + '%';
      scoreLine.appendChild(scoreFill);
      details.append(title, meta, scoreLine);
      const side = document.createElement('div');
      side.className = 'vc-score';
      side.textContent = 'Activity ' + String(item.score || 0);
      const actions = document.createElement('div');
      actions.className = 'vc-result-actions';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'vc-action secondary';
      open.textContent = 'Open in editor';
      open.addEventListener('click', () => openSuggestion(sourceId, item));
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'vc-action secondary';
      copy.textContent = 'Copy time';
      copy.addEventListener('click', () => copyText(fmtTime(item.start) + '–' + fmtTime(item.end)));
      actions.append(open, copy);
      card.append(rank, details, side);
      root.append(card, actions);
      saveLocalHistory(sourceId, item.start, item.end, item.score, item.reason);
    });
  }

  async function copyText(value) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(value);
      else {
        const temp = document.createElement('textarea');
        temp.value = value;
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        temp.remove();
      }
      if (window.notify) window.notify('Copied to clipboard.');
    } catch { if (window.notify) window.notify('Could not copy text in this browser.'); }
  }

  function openSuggestion(sourceId, item) {
    const select = $('clipSource');
    const start = $('clipStart');
    const end = $('clipEnd');
    if (select) {
      select.value = sourceId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (start) {
      start.value = Number(item.start).toFixed(1);
      start.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (end) {
      end.value = Number(item.end).toFixed(1);
      end.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const studio = document.querySelector('.nav [data-view="studio"]');
    if (studio) studio.click();
  }

  async function startHighlightScan() {
    const sourceId = $('vcHighlightSource').value;
    const rights = $('vcScanRights').checked;
    if (!sourceId) return setScanStatus('Import or download a video before scanning.');
    if (!rights) return setScanStatus('Confirm that you have the rights to analyze and edit this video.');
    const button = $('vcScanButton');
    button.disabled = true;
    button.textContent = 'Starting scan…';
    $('vcHighlightResults').innerHTML = '<div class="vc-empty">Preparing your video scan…</div>';
    $('vcHighlightProgress').style.width = '3%';
    $('vcHighlightCountBadge').textContent = 'SCANNING';
    $('vcSourceStat').textContent = 'Queued';
    try {
      const job = await api('/api/highlights', 'POST', {
        sourceId: sourceId,
        clipCount: Number($('vcHighlightCount').value),
        clipSeconds: Number($('vcHighlightLength').value),
        rightsConfirmed: true
      });
      setScanStatus(job.message || 'Waiting for your Windows PC.');
      button.textContent = 'Scanning on your PC…';
      let lastState = null;
      while (true) {
        await delay(1600);
        lastState = await api('/api/highlights/' + encodeURIComponent(job.id), 'GET');
        $('vcHighlightProgress').style.width = Math.max(3, Math.min(100, Number(lastState.progress) || 0)) + '%';
        setScanStatus(lastState.message || 'Scanning visual scene changes on your Windows PC.');
        if (lastState.status === 'completed') {
          renderSuggestions(lastState, sourceId);
          setScanStatus('Scan complete. Choose a moment to open it in Clip Studio.');
          break;
        }
        if (lastState.status === 'failed') throw new Error(lastState.error || 'The visual scan failed.');
        if (!['queued', 'processing'].includes(lastState.status)) throw new Error('Unexpected scan state: ' + String(lastState.status));
      }
    } catch (error) {
      setScanStatus(error.message || 'The scan could not be completed.');
      $('vcHighlightResults').innerHTML = '<div class="vc-empty">' + escapeText(error.message || 'The scan could not be completed.') + '</div>';
      $('vcHighlightCountBadge').textContent = 'FAILED';
      $('vcSourceStat').textContent = 'Failed';
    } finally {
      button.disabled = false;
      button.textContent = '✦ Scan again';
    }
  }

  function setScanStatus(message) {
    if ($('vcScanStatus')) $('vcScanStatus').textContent = message;
  }

  function escapeText(value) {
    return String(value).replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
  }

  const brandTemplates = {
    gaming: { captionStyle:'gaming', thumbnailStyle:'gaming', color:'#FFD84D', overlay:'FOLLOW FOR MORE', tagline:'BEST MOMENTS · NO FILLER' },
    podcast: { captionStyle:'podcast', thumbnailStyle:'podcast', color:'#FFFFFF', overlay:'NEW EPISODES WEEKLY', tagline:'CONVERSATIONS THAT MATTER' },
    neon: { captionStyle:'neon', thumbnailStyle:'neon', color:'#55E7FF', overlay:'SUBSCRIBE FOR MORE', tagline:'STAY IN THE LOOP' },
    clean: { captionStyle:'clean', thumbnailStyle:'clean', color:'#FFFFFF', overlay:'', tagline:'MADE TO BE WATCHED' }
  };

  function applyBrandTemplateToForm() {
    const template = $('vcBrandTemplate') ? $('vcBrandTemplate').value : 'custom';
    const preset = brandTemplates[template];
    if (!preset) return;
    $('vcBrandCaptionStyle').value = preset.captionStyle;
    $('vcBrandThumbnailStyle').value = preset.thumbnailStyle;
    $('vcBrandColor').value = preset.color;
    $('vcBrandOverlay').value = preset.overlay;
    if (!$('vcBrandTagline').value.trim()) $('vcBrandTagline').value = preset.tagline;
    updateBrandPreview();
  }

  async function loadBrandKit() {
    let kit = getBrandKit();
    try {
      const response = await api('/api/brand-kit','GET');
      if (response && response.kit) {
        kit = response.kit;
        localStorage.setItem('vc-brand-kit',JSON.stringify(kit));
      }
    } catch {}
    if ($('vcBrandName')) $('vcBrandName').value = kit.name || '';
    if ($('vcBrandTagline')) $('vcBrandTagline').value = kit.tagline || '';
    if ($('vcBrandOverlay')) $('vcBrandOverlay').value = kit.defaultOverlay || '';
    if ($('vcBrandColor')) $('vcBrandColor').value = /^#[0-9a-f]{6}$/i.test(kit.color || '') ? kit.color : '#ffffff';
    if ($('vcBrandTemplate')) $('vcBrandTemplate').value = kit.template || 'gaming';
    if ($('vcBrandCaptionStyle')) $('vcBrandCaptionStyle').value = kit.captionStyle || 'gaming';
    if ($('vcBrandFont')) $('vcBrandFont').value = kit.fontFamily || 'Arial';
    if ($('vcBrandThumbnailStyle')) $('vcBrandThumbnailStyle').value = kit.thumbnailStyle || ({gaming:'gaming',podcast:'podcast',neon:'neon',clean:'clean'}[kit.template] || 'impact');
    updateBrandPreview();
  }

  function updateBrandPreview() {
    const name = ($('vcBrandName').value || '').trim() || 'YOUR CHANNEL';
    const tagline = ($('vcBrandTagline').value || '').trim() || 'YOUR SIGNATURE STYLE';
    $('vcBrandPreviewName').textContent = name.toUpperCase();
    $('vcBrandPreviewTagline').textContent = tagline.toUpperCase();
    $('vcBrandPreviewName').style.color = $('vcBrandColor').value || '#ffffff';
    const template = $('vcBrandTemplate') ? $('vcBrandTemplate').value : 'custom';
    const backgrounds = { gaming:'linear-gradient(145deg,#242a35,#101319)', podcast:'linear-gradient(145deg,#292724,#11100f)', neon:'linear-gradient(145deg,#10252d,#101319)', clean:'linear-gradient(145deg,#343943,#191d25)', custom:'linear-gradient(145deg,#252a34,#11151c)' };
    $('vcBrandPreview').style.background = backgrounds[template] || backgrounds.custom;
  }

  async function saveBrandKit() {
    const kit = {
      name: $('vcBrandName').value.trim().slice(0, 48),
      tagline: $('vcBrandTagline').value.trim().slice(0, 80),
      defaultOverlay: $('vcBrandOverlay').value.trim().slice(0, 100),
      color: $('vcBrandColor').value,
      template: $('vcBrandTemplate').value,
      captionStyle: $('vcBrandCaptionStyle').value,
      fontFamily: $('vcBrandFont').value,
      thumbnailStyle: $('vcBrandThumbnailStyle').value
    };
    const button=$('vcSaveBrand');
    if(button){button.disabled=true;button.textContent='Saving…';}
    localStorage.setItem('vc-brand-kit', JSON.stringify(kit));
    let synced=false;
    try {
      const response=await api('/api/brand-kit','PUT',kit);
      if(response&&response.kit){
        Object.assign(kit,response.kit);
        localStorage.setItem('vc-brand-kit',JSON.stringify(kit));
        synced=true;
      }
    } catch {}
    updateBrandPreview();
    $('vcBrandStatus').textContent = synced
      ? 'Brand kit saved to your workspace and synced across devices.'
      : 'Brand kit saved in this browser. Add a PostgreSQL-backed account to sync it across devices.';
    if ($('vcOverlayText') && !$('vcOverlayText').value.trim()) $('vcOverlayText').value = kit.defaultOverlay;
    if ($('vcOverlayColor')) $('vcOverlayColor').value = kit.color;
    window.dispatchEvent(new Event('viceclips:brand-updated'));
    if(button){button.disabled=false;button.textContent='Save brand kit';}
  }

  function applyBrandDefaults() {
    const kit = getBrandKit();
    if ($('vcOverlayText')) $('vcOverlayText').value = kit.defaultOverlay || '';
    if ($('vcOverlayColor')) $('vcOverlayColor').value = kit.color || '#ffffff';
    window.dispatchEvent(new Event('viceclips:brand-updated'));
    const studio = document.querySelector('.nav [data-view="studio"]');
    if (studio) studio.click();
    if (window.notify) window.notify('Brand template defaults applied in Clip Studio and AI Studio.');
  }

  function titleFromSource(source) {
    return (source && (source.title || source.filename) || 'My video').replace(/\.[a-z0-9]{2,5}$/i, '');
  }

  async function buildPostPack() {
    const sources = getSources();
    const source = sources.find(item => item.id === $('vcSocialSource').value);
    const topic = $('vcSocialMoment').value.trim();
    if (!source) {
      $('vcSocialStatus').textContent = 'Choose a video source first.';
      return;
    }
    if (!topic) {
      $('vcSocialStatus').textContent = 'Describe what happens in this clip first.';
      return;
    }
    const platform = $('vcSocialPlatform').value;
    const button = $('vcGeneratePack');
    button.disabled = true;
    button.textContent = 'Writing with AI…';
    $('vcSocialStatus').textContent = 'Creating a platform-specific title, caption and hashtags…';
    try {
      const data = await api('/api/social/copy','POST',{
        platform,
        moment:topic,
        sourceTitle:titleFromSource(source),
        contentType:'general',
        tone:'engaging, natural, creator-friendly and not clickbait'
      });
      $('vcSocialOutput').value = data.title + '\n\n' + data.caption + '\n\n' + (data.hashtags || []).join(' ');
      $('vcSocialStatus').textContent = 'AI post pack generated for ' + platform + '. Review and edit before publishing.';
    } catch (error) {
      const cleanTitle = topic.replace(/[.!?]+$/g, '').trim();
      const fallback = platform === 'YouTube Shorts' ? 'You need to see this: ' + cleanTitle :
        platform === 'Instagram Reels' ? 'Wait for it — ' + cleanTitle :
        'POV: ' + cleanTitle;
      const tags = platform === 'YouTube Shorts' ? '#Shorts #Highlights' :
        platform === 'Instagram Reels' ? '#Reels #Creator' : '#TikTok #FYP';
      $('vcSocialOutput').value = fallback + '\n\n' + titleFromSource(source) + '\n\n' + tags;
      $('vcSocialStatus').textContent = 'AI writing is unavailable (' + (error.message || 'provider not configured') + '). A basic editable draft was created instead.';
    } finally {
      button.disabled = false;
      button.textContent = 'Create post pack';
    }
  }

  async function generateHooks() {
    const topic = $('vcHookTopic').value.trim();
    const root = $('vcHookList');
    if (!topic) {
      root.innerHTML = '<div class="vc-empty">Add a short description of the moment first.</div>';
      return;
    }
    const button = $('vcGenerateHooks');
    button.disabled = true;
    button.textContent = 'Writing hooks…';
    root.innerHTML = '<div class="vc-empty">AI is drafting different openings for this moment…</div>';
    const platform = $('vcSocialPlatform') ? $('vcSocialPlatform').value : 'TikTok';
    let hooks = [];
    try {
      const data = await api('/api/social/copy','POST',{
        platform,
        moment:topic,
        contentType:'general',
        tone:'short, punchy, curiosity-building, specific and not clickbait'
      });
      hooks = Array.isArray(data.hooks) ? data.hooks : [];
    } catch {
      const clean = topic.replace(/[.!?]+$/g, '');
      hooks = [
        'I did not expect this: ' + clean,
        'Watch what happens when ' + clean.charAt(0).toLowerCase() + clean.slice(1),
        'The moment everything changed: ' + clean,
        'This is the part I keep replaying: ' + clean,
        'Stay until the end: ' + clean
      ];
    }
    root.innerHTML = '';
    hooks.forEach(hook => {
      const row = document.createElement('div');
      row.className = 'vc-hook';
      const text = document.createElement('p');
      text.textContent = hook;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'vc-action secondary';
      button.textContent = 'Copy';
      button.addEventListener('click', () => copyText(hook));
      row.append(text, button);
      root.appendChild(row);
    });
    button.disabled = false;
    button.textContent = 'Draft 5 hook ideas';
  }


  const CALENDAR_KEY = 'vc-social-calendar-v1';
  let calendarItemsCache = [];
  let calendarUsesBackend = false;
  let calendarRefreshToken = 0;
  let pendingCalendarPlan = [];

  function getCalendarItems() {
    return safeJson(localStorage.getItem(CALENDAR_KEY) || '[]', []).filter(item => item && item.id && item.scheduledAt);
  }

  async function loadCalendarItems() {
    const token = ++calendarRefreshToken;
    try {
      const data = await api('/api/calendar/posts','GET');
      if (token !== calendarRefreshToken) return calendarItemsCache;
      calendarUsesBackend = true;
      calendarItemsCache = (Array.isArray(data.posts) ? data.posts : []).map(item => ({
        id:String(item.id),
        platform:String(item.platform),
        caption:String(item.caption || ''),
        metadata:item.metadata && typeof item.metadata==='object' ? item.metadata : {},
        scheduledAt:item.scheduledAt,
        status:item.status === 'published' ? 'published' : 'planned',
        createdAt:item.createdAt
      }));
    } catch {
      if (token !== calendarRefreshToken) return calendarItemsCache;
      calendarUsesBackend = false;
      calendarItemsCache = getCalendarItems();
    }
    return calendarItemsCache;
  }

  async function renderCalendar() {
    const root = $('vcCalendarList');
    if (!root) return;
    root.innerHTML = '<div class="vc-empty">Loading your content calendar…</div>';
    const items = (await loadCalendarItems()).slice().sort((a,b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
    if (!root.isConnected) return;
    root.innerHTML = '';
    if (!items.length) {
      root.innerHTML = '<div class="vc-empty">Your planned posts will appear here.</div>';
      return;
    }
    items.forEach(item => {
      const card = document.createElement('article');
      card.className = 'vc-calendar-item';
      const main = document.createElement('div');
      main.className = 'vc-calendar-main';
      const platform = document.createElement('strong');
      platform.textContent = item.platform;
      const time = document.createElement('small');
      time.textContent = new Date(item.scheduledAt).toLocaleString();
      const caption = document.createElement('p');
      caption.textContent = item.caption;
      const status = document.createElement('span');
      status.className = 'vc-calendar-status' + (item.status === 'published' ? ' published' : '');
      status.textContent = item.status === 'published' ? 'Published manually' : 'Planned · not auto-published';
      main.append(platform,time,caption,status);
      const actions = document.createElement('div');
      actions.className = 'vc-calendar-actions';
      const copy = document.createElement('button');
      copy.type = 'button'; copy.className = 'vc-action secondary'; copy.textContent = 'Copy caption';
      copy.addEventListener('click', () => copyText(item.caption));
      const mark = document.createElement('button');
      mark.type = 'button'; mark.className = 'vc-action secondary'; mark.textContent = item.status === 'published' ? 'Mark planned' : 'Mark published';
      mark.addEventListener('click', async () => {
        try {
          if (calendarUsesBackend) {
            await api('/api/calendar/posts/'+encodeURIComponent(item.id),'PATCH',{status:item.status === 'published' ? 'scheduled' : 'published'});
          } else {
            const list = getCalendarItems(), found = list.find(x => x.id === item.id);
            if (found) found.status = found.status === 'published' ? 'planned' : 'published';
            localStorage.setItem(CALENDAR_KEY,JSON.stringify(list));
          }
          await renderCalendar();
        } catch(error) {
          $('vcCalendarStatus').textContent = error.message || 'Could not update this calendar item.';
        }
      });
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'vc-action secondary'; remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        try {
          if (calendarUsesBackend) {
            await api('/api/calendar/posts/'+encodeURIComponent(item.id),'DELETE');
          } else {
            localStorage.setItem(CALENDAR_KEY,JSON.stringify(getCalendarItems().filter(x => x.id !== item.id)));
          }
          await renderCalendar();
        } catch(error) {
          $('vcCalendarStatus').textContent = error.message || 'Could not delete this calendar item.';
        }
      });
      actions.append(copy,mark,remove);
      card.append(main,actions);
      root.appendChild(card);
    });
  }


  function localDateTimeValue(date) {
    const local = new Date(date.getTime() - date.getTimezoneOffset()*60000);
    return local.toISOString().slice(0,16);
  }

  function defaultCalendarPlanDate() {
    const input=$('vcCalendarPlanStart');
    if(!input||input.value)return;
    const date=new Date(Date.now()+24*60*60*1000);
    date.setHours(17,0,0,0);
    input.value=localDateTimeValue(date);
  }

  function renderCalendarPlanPreview(posts) {
    const root=$('vcCalendarPlanPreview');
    if(!root)return;
    root.innerHTML='';
    if(!posts.length){
      root.innerHTML='<div class="vc-empty">No posts were generated.</div>';
      $('vcCalendarSavePlan').disabled=true;
      return;
    }
    posts.forEach((post,index)=>{
      const card=document.createElement('article');card.className='vc-calendar-plan-item';
      const header=document.createElement('div');header.className='vc-calendar-plan-item-head';
      const platform=document.createElement('b');platform.textContent=(index+1)+'. '+post.platform;
      const date=document.createElement('small');date.textContent=new Date(post.scheduledAt).toLocaleString();
      header.append(platform,date);
      const title=document.createElement('strong');title.textContent=post.title||'Creator post';
      const caption=document.createElement('p');caption.textContent=post.caption||'';
      const details=document.createElement('small');details.className='vc-calendar-plan-details';
      details.textContent=[post.metadata&&post.metadata.creativeAngle,post.metadata&&post.metadata.visualIdea].filter(Boolean).join(' · ');
      card.append(header,title,caption,details);root.appendChild(card);
    });
    $('vcCalendarSavePlan').disabled=false;
  }

  async function generateCalendarPlan() {
    const campaign=$('vcCalendarCampaign').value.trim();
    const count=Number($('vcCalendarPlanCount').value);
    const startValue=$('vcCalendarPlanStart').value;
    const cadenceDays=Number($('vcCalendarPlanCadence').value);
    const platforms=Array.from(document.querySelectorAll('[data-calendar-platform]:checked')).map(input=>input.value);
    if(campaign.length<12)return $('vcCalendarPlanStatus').textContent='Describe your channel and audience in a little more detail.';
    if(!startValue||!Number.isFinite(new Date(startValue).getTime()))return $('vcCalendarPlanStatus').textContent='Choose the first post date and time.';
    if(!platforms.length)return $('vcCalendarPlanStatus').textContent='Select at least one platform.';
    const button=$('vcCalendarGeneratePlan');
    button.disabled=true;button.textContent='Planning…';
    $('vcCalendarSavePlan').disabled=true;
    $('vcCalendarPlanStatus').textContent='AI is creating varied hooks, captions and visual ideas for your schedule…';
    $('vcCalendarPlanPreview').innerHTML='<div class="vc-empty">Building your content calendar…</div>';
    pendingCalendarPlan=[];
    try{
      const result=await api('/api/social/calendar-plan','POST',{
        campaign,count,platforms,
        startAt:new Date(startValue).toISOString(),
        cadenceDays,
        tone:'engaging, authentic, high-retention, creator-native and not clickbait'
      });
      pendingCalendarPlan=Array.isArray(result.posts)?result.posts:[];
      renderCalendarPlanPreview(pendingCalendarPlan);
      $('vcCalendarPlanStatus').textContent=pendingCalendarPlan.length+' posts generated · '+Number(result.creditsCharged||0)+' credits charged for this plan. Review before saving.';
    }catch(error){
      $('vcCalendarPlanPreview').innerHTML='<div class="vc-empty">'+escapeText(error.message||'AI planning failed.')+'</div>';
      $('vcCalendarPlanStatus').textContent=error.message||'Could not generate a content plan.';
    }finally{
      button.disabled=false;button.textContent='✦ Generate content plan';
    }
  }

  async function saveCalendarPlan() {
    if(!pendingCalendarPlan.length)return $('vcCalendarPlanStatus').textContent='Generate a content plan first.';
    const button=$('vcCalendarSavePlan');button.disabled=true;button.textContent='Saving posts…';
    const posts=pendingCalendarPlan.map(item=>({
      platform:item.platform,
      caption:item.caption,
      scheduledAt:item.scheduledAt,
      metadata:item.metadata||{}
    }));
    try{
      const result=await api('/api/calendar/posts/batch','POST',{posts});
      if(!result.saved||!Array.isArray(result.posts))throw new Error('The workspace did not confirm the calendar save.');
      calendarUsesBackend=true;
      calendarItemsCache.push(...result.posts.map(item=>({
        id:String(item.id),platform:item.platform,caption:item.caption,metadata:item.metadata||{},
        scheduledAt:item.scheduledAt,status:'planned',createdAt:item.createdAt||Date.now()
      })));
      $('vcCalendarPlanStatus').textContent=result.posts.length+' posts saved to your workspace calendar. ViceClips will not auto-publish them.';
    }catch(error){
      calendarUsesBackend=false;
      const items=getCalendarItems();
      const localPosts=posts.map((item,index)=>({
        id:'plan-'+Date.now()+'-'+index,
        ...item,status:'planned',createdAt:Date.now()
      }));
      localStorage.setItem(CALENDAR_KEY,JSON.stringify(items.concat(localPosts).slice(-200)));
      calendarItemsCache=items.concat(localPosts).slice(-200);
      $('vcCalendarPlanStatus').textContent=localPosts.length+' posts saved in this browser. Sign in with a PostgreSQL-backed workspace to sync across devices.';
    }
    pendingCalendarPlan=[];
    await renderCalendar();
    renderCalendarPlanPreview([]);
    button.disabled=true;button.textContent='Save all posts to calendar';
  }

  async function saveCalendarPost() {
    const caption = $('vcCalendarCaption').value.trim();
    const scheduledAt = $('vcCalendarDate').value;
    if (!caption) return $('vcCalendarStatus').textContent = 'Add a caption before scheduling.';
    if (!scheduledAt || !Number.isFinite(new Date(scheduledAt).getTime())) return $('vcCalendarStatus').textContent = 'Choose a valid date and time.';
    const item = {
      platform:$('vcCalendarPlatform').value,
      scheduledAt:new Date(scheduledAt).toISOString(),
      caption:caption.slice(0,2200)
    };
    const button=$('vcCalendarSave');
    if(button){button.disabled=true;button.textContent='Saving…';}
    try {
      try {
        const data = await api('/api/calendar/posts','POST',item);
        if (data.post) {
          calendarUsesBackend = true;
          calendarItemsCache.push({
            id:String(data.post.id),platform:data.post.platform,caption:data.post.caption,
            scheduledAt:data.post.scheduledAt,status:'planned',createdAt:Date.now()
          });
          $('vcCalendarStatus').textContent = 'Post saved to your workspace calendar. ViceClips will not publish it automatically yet.';
        } else throw new Error('The calendar did not return the saved post.');
      } catch(error) {
        calendarUsesBackend = false;
        const items = getCalendarItems();
        items.push({
          id:'post-'+Date.now()+'-'+Math.random().toString(36).slice(2,7),
          ...item,status:'planned',createdAt:Date.now()
        });
        localStorage.setItem(CALENDAR_KEY,JSON.stringify(items.slice(-200)));
        calendarItemsCache = items.slice(-200);
        $('vcCalendarStatus').textContent = 'Saved locally in this browser. Sign in with a PostgreSQL-backed account to sync across devices.';
      }
      $('vcCalendarCaption').value = '';
      await renderCalendar();
    } finally {
      if(button){button.disabled=false;button.textContent='Add to calendar';}
    }
  }

  function useGeneratedPostPack() {
    const pack = $('vcSocialOutput') && $('vcSocialOutput').value.trim();
    if (!pack) return $('vcCalendarStatus').textContent = 'Create a post pack first.';
    $('vcCalendarCaption').value = pack.slice(0,2200);
    $('vcCalendarPlatform').value = $('vcSocialPlatform').value;
    $('vcCalendarStatus').textContent = 'Generated post pack added to the calendar draft.';
  }

  function generateHooks() {
    const topic = $('vcHookTopic').value.trim();
    const root = $('vcHookList');
    if (!topic) {
      root.innerHTML = '<div class="vc-empty">Add a short description of the moment first.</div>';
      return;
    }
    const clean = topic.replace(/[.!?]+$/g, '');
    const hooks = [
      'I did not expect this: ' + clean,
      'Watch what happens when ' + clean.charAt(0).toLowerCase() + clean.slice(1),
      'The moment everything changed: ' + clean
    ];
    root.innerHTML = '';
    hooks.forEach(hook => {
      const row = document.createElement('div');
      row.className = 'vc-hook';
      const text = document.createElement('p');
      text.textContent = hook;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'vc-action secondary';
      button.textContent = 'Copy';
      button.addEventListener('click', () => copyText(hook));
      row.append(text, button);
      root.appendChild(row);
    });
  }

  // Add practical framing, brand-overlay and audio-normalization options to the existing clip render form.
  const details = document.querySelector('#view-studio .details-panel');
  const selectionSummary = details && details.querySelector('.selection-summary');
  if (details && selectionSummary && !document.getElementById('vcEditorExtras')) {
    const box = document.createElement('section');
    box.className = 'vc-editor-extras';
    box.id = 'vcEditorExtras';
    box.innerHTML =
      '<div class="vc-editor-extras-head"><strong>EXPORT STYLE</strong><span class="vc-extra-tag">LOCAL RENDER</span></div>' +
      '<div class="vc-inline"><div class="vc-field"><label for="vcAspectRatio">ASPECT RATIO</label><select id="vcAspectRatio"><option value="9:16">Vertical · 9:16</option><option value="1:1">Square · 1:1</option><option value="16:9">Landscape · 16:9</option></select></div>' +
      '<div class="vc-field"><label for="vcFraming">FRAMING</label><select id="vcFraming"><option value="fill">Fill frame</option><option value="fit">Fit entire frame</option></select></div></div>' +
      '<div class="vc-field"><label for="vcOverlayText">BRAND TEXT OVERLAY · OPTIONAL</label><input id="vcOverlayText" maxlength="100" placeholder="e.g. FOLLOW FOR MORE"></div>' +
      '<div class="vc-field"><label for="vcOverlayColor">OVERLAY COLOUR</label><input id="vcOverlayColor" type="color" value="#ffffff"></div>' +
      '<label class="vc-check"><input id="vcAudioEnhance" type="checkbox"><span>Normalize audio loudness for a more consistent listening level.</span></label>' +
      '<div class="vc-footer-note">This export overlay is a single static text layer, not synchronized subtitles. Smart speaker tracking and animated word captions are not enabled yet.</div>';
    selectionSummary.before(box);
    const kit = getBrandKit();
    if ($('vcOverlayText') && kit.defaultOverlay) $('vcOverlayText').value = kit.defaultOverlay;
    if ($('vcOverlayColor') && kit.color) $('vcOverlayColor').value = kit.color;
  }

  // Extend the current app's existing /api/clip call without replacing its original UI logic.
  if (!window.__vcClipFetchExtended) {
    window.__vcClipFetchExtended = true;
    window.fetch = function(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url === '/api/clip' && init && typeof init.body === 'string') {
        try {
          const body = JSON.parse(init.body);
          body.aspectRatio = $('vcAspectRatio') ? $('vcAspectRatio').value : '9:16';
          body.layout = $('vcFraming') ? $('vcFraming').value : 'fill';
          body.overlayText = $('vcOverlayText') ? $('vcOverlayText').value.trim() : '';
          body.overlayColor = $('vcOverlayColor') ? $('vcOverlayColor').value : '#ffffff';
          body.audioEnhance = $('vcAudioEnhance') ? $('vcAudioEnhance').checked : false;
          init = Object.assign({}, init, { body: JSON.stringify(body) });
        } catch { /* Leave the original request untouched if it is not valid JSON. */ }
      }
      return originalFetch(input, init);
    };
  }

  if ($('vcScanButton')) $('vcScanButton').addEventListener('click', startHighlightScan);
  if ($('vcSaveBrand')) $('vcSaveBrand').addEventListener('click', saveBrandKit);
  if ($('vcBrandApply')) $('vcBrandApply').addEventListener('click', applyBrandDefaults);
  if ($('vcApplyBrand')) $('vcApplyBrand').addEventListener('click', applyBrandDefaults);
  if ($('vcBrandTemplate')) $('vcBrandTemplate').addEventListener('change', applyBrandTemplateToForm);
  if ($('vcBrandCaptionStyle')) $('vcBrandCaptionStyle').addEventListener('change', updateBrandPreview);
  ['vcBrandName','vcBrandTagline','vcBrandColor'].forEach(id => {
    if ($(id)) $(id).addEventListener('input', updateBrandPreview);
  });
  if ($('vcGeneratePack')) $('vcGeneratePack').addEventListener('click', buildPostPack);
  if ($('vcCopyPack')) $('vcCopyPack').addEventListener('click', () => copyText($('vcSocialOutput').value));
  if ($('vcGenerateHooks')) $('vcGenerateHooks').addEventListener('click', generateHooks);
  if ($('vcCalendarSave')) $('vcCalendarSave').addEventListener('click', saveCalendarPost);
  if ($('vcCalendarGeneratePlan')) $('vcCalendarGeneratePlan').addEventListener('click', generateCalendarPlan);
  if ($('vcCalendarSavePlan')) $('vcCalendarSavePlan').addEventListener('click', saveCalendarPlan);
  if ($('vcCalendarUsePack')) $('vcCalendarUsePack').addEventListener('click', useGeneratedPostPack);
  if ($('vcTeamInviteButton')) $('vcTeamInviteButton').addEventListener('click', createTeamInvite);
  if ($('vcInspirationUseCustom')) $('vcInspirationUseCustom').addEventListener('click',()=>useInspirationPrompt($('vcInspirationType').value,$('vcInspirationPrompt').value.trim()));
  if ($('vcTeamAcceptButton')) $('vcTeamAcceptButton').addEventListener('click', acceptTeamInvite);
  if ($('vcCreateApiKey')) $('vcCreateApiKey').addEventListener('click', createDeveloperApiKey);
  if ($('vcCopyMcpEndpoint')) $('vcCopyMcpEndpoint').addEventListener('click',()=>copyText($('vcMcpEndpoint').textContent));
  if ($('vcTeamWorkspaceSelect')) $('vcTeamWorkspaceSelect').addEventListener('change', async()=>{
    const workspaceId=$('vcTeamWorkspaceSelect').value;
    if(!workspaceId)return;
    try {
      await api('/api/team/switch','POST',{workspaceId});
      window.location.reload();
    } catch(error) {$('vcTeamStatus').textContent=error.message||'Could not switch workspace.';loadTeamWorkspace();}
  });

  refreshSourceOptions();
  loadSocialSourceOptions();
  loadBrandKit();
})();
