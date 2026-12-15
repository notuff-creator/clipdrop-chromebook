(() => {
  'use strict';
  if (window.__viceclipsProLoaded) return;
  window.__viceclipsProLoaded = true;
  const $ = id => document.getElementById(id);
  if (!document.querySelector('link[data-viceclips-pro-style]')) { const style = document.createElement('link'); style.rel = 'stylesheet'; style.href = '/viceclips-pro.css'; style.dataset.viceclipsProStyle = 'true'; document.head.appendChild(style); }
  const keys = { moments: 'vc-moment-vault-v1', exports: 'vc-rendered-clips-v1', recipes: 'vc-export-recipes-v1' };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const read = (key, fallback) => { try { const value = JSON.parse(localStorage.getItem(key) || 'null'); return value === null ? fallback : value; } catch { return fallback; } };
  const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  const escape = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const notify = message => { if (typeof window.notify === 'function') window.notify(message); else console.info('[ViceClips]', message); };
  const moments = () => read(keys.moments, []).filter(x => x && x.id && x.sourceId);
  const exportsList = () => read(keys.exports, []).filter(x => x && x.clipId);
  const recipes = () => read(keys.recipes, []).filter(x => x && x.id);
  const sources = () => read('vc-sources', []).filter(x => x && x.id);
  const sourceName = id => { const s = sources().find(x => x.id === id); return s ? String(s.title || s.filename || 'Video source') : 'Video source'; };
  const fmt = n => { n = Math.max(0, Math.floor(Number(n) || 0)); const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60; return (h ? String(h).padStart(2,'0') + ':' : '') + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0'); };
  const parse = value => { const p = String(value || '').trim().split(':').map(Number); return p.length === 2 ? p[0] * 60 + p[1] : p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : NaN; };

  async function api(path, method, body) {
    const init = { method: method || (body === undefined ? 'GET' : 'POST'), credentials: 'same-origin', headers: body === undefined ? {} : {'Content-Type':'application/json'}, body: body === undefined ? undefined : JSON.stringify(body) };
    const response = await window.fetch(path, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'ViceClips request failed (' + response.status + ').');
    return data;
  }

  function addPage() {
    const nav = document.querySelector('.sidebar .nav'), main = document.querySelector('.main');
    if (!nav || !main || $('view-vault')) return;
    const button = document.createElement('button');
    button.type = 'button'; button.dataset.extraView = 'vault'; button.innerHTML = '<span class="nav-icon">▣</span><span class="nav-text">Clip Vault</span>';
    button.addEventListener('click', openVault); nav.appendChild(button);
    const section = document.createElement('section'); section.id = 'view-vault'; section.className = 'view vc-extra-view vc-pro-view';
    section.innerHTML = '<header class="vc-pro-heading"><div><div class="eyebrow">YOUR CREATOR WORKSPACE</div><h1>Clip Vault</h1><p>Save moments, make platform variations, and keep your best exports together.</p></div><span class="vc-extra-tag">CREATOR WORKFLOW</span></header>' +
      '<section class="vc-pro-banner"><div><small>VICECLIPS SIGNATURE FEATURE</small><h2>One moment. Every format.</h2><p>Turn a saved highlight into vertical, square and widescreen versions. Your Windows PC renders each version one at a time.</p></div><div class="vc-pro-format-icons"><b>9:16</b><b>1:1</b><b>16:9</b></div></section>' +
      '<div class="vc-pro-columns"><section class="vc-panel"><div class="vc-pro-title"><div><h2>Saved moments</h2><p>Bookmark highlights to build a platform pack.</p></div><span class="vc-extra-tag" id="vcVaultMomentCount">0 SAVED</span></div><div id="vcVaultMoments" class="vc-pro-list"><div class="vc-empty">Run Smart Highlights and choose Save moment on a result.</div></div></section>' +
      '<section class="vc-panel"><div class="vc-pro-title"><div><h2>Platform pack builder</h2><p>Select saved moments and formats. Jobs run sequentially.</p></div><span class="vc-extra-tag">BATCH EXPORT</span></div>' +
      '<div class="vc-pro-options"><label><input type="checkbox" id="vcPackVertical" checked><span><b>Vertical · 9:16</b><small>TikTok, Reels, Shorts</small></span></label><label><input type="checkbox" id="vcPackSquare"><span><b>Square · 1:1</b><small>Social feed posts</small></span></label><label><input type="checkbox" id="vcPackWide"><span><b>Widescreen · 16:9</b><small>YouTube and landscape</small></span></label></div>' +
      '<div class="vc-pro-options"><label><input type="checkbox" id="vcPackAudio" checked><span><b>Normalize audio</b><small>Consistent loudness</small></span></label><label><input type="checkbox" id="vcPackBrand" checked><span><b>Use Brand Kit overlay</b><small>Apply saved signature text</small></span></label></div>' +
      '<div class="vc-pro-field"><label for="vcPackLayout">FRAMING</label><select id="vcPackLayout"><option value="fill">Fill frame</option><option value="fit">Fit entire frame</option></select></div><button class="vc-action" id="vcBuildPack">Build selected platform pack</button><div class="vc-pro-status" id="vcPackStatus" role="status" aria-live="polite">Select one or more saved moments.</div><div class="vc-pro-progress"><span id="vcPackProgress"></span></div><div class="vc-notice">Your current Windows worker renders one job at a time, so batch exports are deliberately sequential.</div></section></div>' +
      '<section class="vc-panel vc-pro-exports"><div class="vc-pro-title"><div><h2>Recent exports</h2><p>Preview or download videos created in this workspace.</p></div><span class="vc-extra-tag" id="vcVaultExportCount">0 EXPORTS</span></div><div id="vcVaultExports" class="vc-pro-export-grid"><div class="vc-empty">Finished clips will appear here.</div></div></section>' +
      '<section class="vc-panel vc-pro-recipes"><div class="vc-pro-title"><div><h2>Export recipes</h2><p>Save your favourite framing and export defaults.</p></div><span class="vc-extra-tag">REUSABLE PRESETS</span></div><div class="vc-pro-recipe-row"><div class="vc-pro-field"><label for="vcRecipeName">PRESET NAME</label><input id="vcRecipeName" maxlength="40" placeholder="e.g. Clean gaming vertical"></div><div class="vc-pro-field"><label for="vcRecipeRatio">DEFAULT FORMAT</label><select id="vcRecipeRatio"><option value="9:16">Vertical · 9:16</option><option value="1:1">Square · 1:1</option><option value="16:9">Widescreen · 16:9</option></select></div><button class="vc-action" id="vcSaveRecipe">Save recipe</button></div><div id="vcRecipeList" class="vc-pro-recipe-list"></div></section>';
    main.appendChild(section);
    $('vcBuildPack').addEventListener('click', buildPack);
    $('vcSaveRecipe').addEventListener('click', saveRecipe);

    const billingButton = document.createElement('button');
    billingButton.type = 'button';
    billingButton.dataset.extraView = 'billing';
    billingButton.innerHTML = '<span class="nav-icon">◈</span><span class="nav-text">Billing & Credits</span>';
    billingButton.addEventListener('click', openBilling);
    nav.appendChild(billingButton);

    const billingSection = document.createElement('section');
    billingSection.id = 'view-billing';
    billingSection.className = 'view vc-extra-view vc-pro-view';
    billingSection.innerHTML =
      '<header class="vc-pro-heading"><div><div class="eyebrow">CREATOR MEMBERSHIP</div><h1>Billing & Credits</h1><p>Manage your ViceClips plan, available processing credits and subscription settings.</p></div><span class="vc-extra-tag">SECURE CHECKOUT</span></header>' +
      '<div class="vc-billing-summary"><div><small>CURRENT PLAN</small><strong id="vcBillingPlan">Checking…</strong><span id="vcBillingState">Loading billing details</span></div><div><small>AVAILABLE CREDITS</small><strong id="vcBillingCredits">—</strong><span>Used for AI and video processing</span></div><div><small>RENEWAL</small><strong id="vcBillingRenewal">—</strong><span id="vcBillingCancel">Subscription status</span></div></div>' +
      '<section class="vc-panel vc-billing-plans"><div class="vc-pro-title"><div><h2>Choose your plan</h2><p>Plan prices are managed securely in Stripe. The owner configures the available CAD prices.</p></div><span class="vc-extra-tag">MONTHLY PLANS</span></div><div class="vc-billing-grid">' +
      '<article class="vc-billing-card"><span class="vc-extra-tag">CREATOR</span><h3>Creator</h3><strong>1,200</strong><small>credits / month</small><p>For individual creators making regular short-form clips.</p><button class="vc-action" data-billing-plan="creator">Choose Creator</button></article>' +
      '<article class="vc-billing-card featured"><span class="vc-extra-tag">MOST FLEXIBLE</span><h3>Pro</h3><strong>3,600</strong><small>credits / month</small><p>For creators processing more videos and building weekly content.</p><button class="vc-action" data-billing-plan="pro">Choose Pro</button></article>' +
      '<article class="vc-billing-card"><span class="vc-extra-tag">STUDIO</span><h3>Studio</h3><strong>10,000</strong><small>credits / month</small><p>For high-volume creators and small production teams.</p><button class="vc-action" data-billing-plan="studio">Choose Studio</button></article>' +
      '</div><div class="vc-billing-status" id="vcBillingStatus" role="status" aria-live="polite">Billing is checking account and Stripe configuration…</div><button class="vc-action secondary" id="vcBillingPortal">Manage subscription in Stripe</button></section>' +
      '<section class="vc-panel vc-billing-explainer"><h2>How credits work</h2><p>Credits will be used when you submit processing jobs. The monthly allowances above are initial plan settings; final credit costs will be calibrated against actual processing time and infrastructure usage before public launch.</p><p>Checkout and subscription management are handled by Stripe. ViceClips does not store card numbers.</p></section>';
    main.appendChild(billingSection);
    billingSection.querySelectorAll('[data-billing-plan]').forEach(button => button.addEventListener('click', () => startCheckout(button.dataset.billingPlan, button)));
    $('vcBillingPortal').addEventListener('click', openBillingPortal);
  }

  async function loadBilling() {
    const status = $('vcBillingStatus');
    try {
      const data = await api('/api/billing/status', 'GET');
      $('vcBillingPlan').textContent = String(data.plan || 'Free').toUpperCase();
      $('vcBillingState').textContent = data.status || 'No active subscription';
      $('vcBillingCredits').textContent = Number(data.credits || 0).toLocaleString();
      $('vcBillingRenewal').textContent = data.currentPeriodEnd ? new Date(data.currentPeriodEnd).toLocaleDateString() : '—';
      $('vcBillingCancel').textContent = data.cancelAtPeriodEnd ? 'Cancels at period end' : 'Current billing period';
      const configured = Boolean(data.stripeConfigured);
      status.textContent = configured
        ? 'Stripe is connected. Choose a plan to continue to secure checkout.'
        : 'Billing is not live yet. The owner must configure Stripe keys and all three plan price IDs.';
      status.classList.toggle('ready', configured);
      billingSectionVisibility(data);
    } catch (error) {
      $('vcBillingPlan').textContent = 'Unavailable';
      $('vcBillingCredits').textContent = '—';
      status.textContent = error.message || 'Could not load billing details.';
      status.classList.remove('ready');
    }
  }

  function billingSectionVisibility(data) {
    document.querySelectorAll('[data-billing-plan]').forEach(button => {
      const plan = (data.plans || []).find(item => item.key === button.dataset.billingPlan);
      button.disabled = !data.stripeConfigured || !plan || !plan.available;
      if (button.disabled) button.title = 'This Stripe plan is not configured yet.';
    });
    $('vcBillingPortal').disabled = !data.stripeConfigured || !['active','trialing','past_due'].includes(String(data.status || '').toLowerCase());
  }

  async function startCheckout(plan, button) {
    const old = button.textContent;
    button.disabled = true;
    button.textContent = 'Opening checkout…';
    $('vcBillingStatus').textContent = 'Creating a secure Stripe checkout session…';
    try {
      const data = await api('/api/billing/checkout', 'POST', { plan });
      if (!data.url || !/^https:\/\/checkout\.stripe\.com\//i.test(data.url)) throw new Error('Stripe returned an unexpected checkout URL.');
      window.location.assign(data.url);
    } catch (error) {
      $('vcBillingStatus').textContent = error.message || 'Checkout could not be started.';
      button.disabled = false;
      button.textContent = old;
    }
  }

  async function openBillingPortal() {
    const button = $('vcBillingPortal');
    button.disabled = true;
    button.textContent = 'Opening Stripe…';
    try {
      const data = await api('/api/billing/portal', 'POST', {});
      if (!data.url || !/^https:\/\/billing\.stripe\.com\//i.test(data.url)) throw new Error('Stripe returned an unexpected portal URL.');
      window.location.assign(data.url);
    } catch (error) {
      $('vcBillingStatus').textContent = error.message || 'The billing portal could not be opened.';
      button.disabled = false;
      button.textContent = 'Manage subscription in Stripe';
    }
  }

  function openBilling() {
    document.querySelectorAll('.view').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.vc-extra-view').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.nav [data-view],.nav [data-extra-view]').forEach(x => x.classList.remove('active'));
    $('view-billing').classList.add('active');
    const nav = document.querySelector('.nav [data-extra-view="billing"]');
    if (nav) nav.classList.add('active');
    if ($('crumb')) $('crumb').textContent = 'Billing & Credits';
    loadBilling();
  }

  function openVault() {
    document.querySelectorAll('.view').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.vc-extra-view').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.nav [data-view],.nav [data-extra-view]').forEach(x => x.classList.remove('active'));
    $('view-vault').classList.add('active');
    const nav = document.querySelector('.nav [data-extra-view="vault"]'); if (nav) nav.classList.add('active');
    if ($('crumb')) $('crumb').textContent = 'Clip Vault';
    renderVault();
  }

  function saveMoment(sourceId, item) {
    const list = moments();
    if (list.some(x => x.sourceId === sourceId && Math.abs(x.start - item.start) < .5 && Math.abs(x.end - item.end) < .5)) return notify('That moment is already saved.');
    list.unshift({id:'moment-' + Date.now() + '-' + Math.random().toString(36).slice(2,7), sourceId, sourceTitle:sourceName(sourceId), start:item.start, end:item.end, score:item.score || 0, savedAt:Date.now()});
    write(keys.moments, list.slice(0,100)); renderVault(); notify('Moment saved to Clip Vault.');
  }

  function readSuggestion(card) {
    const title = card.querySelector('.vc-result-title');
    const match = title && title.textContent.match(/(.+?)\s*[–-]\s*(.+)$/);
    if (!match) return null;
    const start = parse(match[1]), end = parse(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    const score = card.querySelector('.vc-score');
    return {start, end, score: score ? Number((score.textContent.match(/\d+/) || [0])[0]) : 0};
  }

  function addResultActions() {
    const root = $('vcHighlightResults'); if (!root) return;
    root.querySelectorAll('.vc-result').forEach(card => {
      const actions = card.nextElementSibling;
      if (!actions || !actions.classList.contains('vc-result-actions') || actions.dataset.proReady) return;
      const moment = readSuggestion(card), sourceId = $('vcHighlightSource') && $('vcHighlightSource').value;
      if (!moment || !sourceId) return;
      actions.dataset.proReady = '1';
      const save = document.createElement('button'); save.type='button'; save.className='vc-action secondary'; save.textContent='Save moment';
      save.addEventListener('click', () => saveMoment(sourceId, moment));
      const quick = document.createElement('button'); quick.type='button'; quick.className='vc-action secondary'; quick.textContent='Quick render';
      quick.addEventListener('click', async () => {
        quick.disabled = true; quick.textContent = 'Rendering…';
        try { await renderOne({sourceId,sourceTitle:sourceName(sourceId),start:moment.start,end:moment.end}, '9:16', renderSettings()); renderVault(); notify('Vertical clip is ready in Clip Vault.'); quick.textContent='Rendered ✓'; }
        catch (error) { notify(error.message || 'Render failed.'); quick.disabled=false; quick.textContent='Try again'; }
      });
      actions.append(save, quick);
    });
  }

  function renderSettings() {
    const kit = read('vc-brand-kit', {});
    return {layout:$('vcPackLayout') ? $('vcPackLayout').value : 'fill', overlayText:$('vcPackBrand') && $('vcPackBrand').checked ? String(kit.defaultOverlay || '').slice(0,100) : '', overlayColor:/^#[0-9a-f]{6}$/i.test(kit.color || '') ? kit.color : '#ffffff', audioEnhance:$('vcPackAudio') ? $('vcPackAudio').checked : true};
  }

  function setRenderControls(ratio, settings) {
    if ($('vcAspectRatio')) $('vcAspectRatio').value = ratio;
    if ($('vcFraming')) $('vcFraming').value = settings.layout || 'fill';
    if ($('vcOverlayText')) $('vcOverlayText').value = settings.overlayText || '';
    if ($('vcOverlayColor')) $('vcOverlayColor').value = settings.overlayColor || '#ffffff';
    if ($('vcAudioEnhance')) $('vcAudioEnhance').checked = settings.audioEnhance === true;
  }

  async function renderOne(moment, ratio, settings, progressCallback) {
    setRenderControls(ratio, settings);
    const job = await api('/api/clip', 'POST', {sourceId:moment.sourceId,start:moment.start,end:moment.end,aspectRatio:ratio,layout:settings.layout || 'fill',overlayText:settings.overlayText || '',overlayColor:settings.overlayColor || '#ffffff',audioEnhance:settings.audioEnhance === true});
    const started = Date.now();
    while (Date.now() - started < 55 * 60 * 1000) {
      await wait(1500);
      const state = await api('/api/clip/' + encodeURIComponent(job.id), 'GET');
      if (progressCallback) progressCallback(state);
      if (state.status === 'completed') {
        const entry = {clipId:job.id,sourceId:moment.sourceId,sourceTitle:moment.sourceTitle || sourceName(moment.sourceId),start:moment.start,end:moment.end,aspectRatio:ratio,filename:state.filename || 'ViceClips-' + ratio.replace(':','x') + '.mp4',createdAt:Date.now()};
        const list = exportsList(); list.unshift(entry); write(keys.exports,list.slice(0,80)); return entry;
      }
      if (state.status === 'failed') throw new Error(state.error || 'The Windows host could not render this clip.');
      if (!['queued','processing'].includes(state.status)) throw new Error('Unexpected render state: ' + String(state.status));
    }
    throw new Error('Render timed out. Check that the Windows host is online.');
  }

  async function ticket(clipId, type) { const r = await api('/api/clip/' + encodeURIComponent(clipId) + '/' + type + '-ticket', 'POST'); return r.url; }
  async function downloadClip(id) { try { const a=document.createElement('a'); a.href=await ticket(id,'file'); a.download=''; document.body.appendChild(a); a.click(); a.remove(); } catch(e) { notify(e.message || 'This export is no longer available.'); } }
  async function previewClip(id, card) { try { const video=document.createElement('video'); video.className='vc-pro-preview'; video.controls=true; video.playsInline=true; video.src=await ticket(id,'preview'); const art=card.querySelector('.vc-pro-export-art'); if(art)art.replaceWith(video); video.load(); await video.play().catch(()=>{}); } catch(e) { notify(e.message || 'This preview is no longer available.'); } }

  function renderVault() {
    if (!$('vcVaultMoments')) return;
    const saved = moments(), exports = exportsList();
    $('vcVaultMomentCount').textContent = saved.length + ' SAVED';
    $('vcVaultExportCount').textContent = exports.length + ' EXPORTS';
    $('vcVaultMoments').innerHTML = saved.length ? saved.map(x => '<article class="vc-pro-moment" data-moment="' + escape(x.id) + '"><label><input type="checkbox" class="vc-moment-select" value="' + escape(x.id) + '"></label><div><b>' + escape(x.sourceTitle || sourceName(x.sourceId)) + '</b><small>' + fmt(x.start) + ' – ' + fmt(x.end) + ' · ' + Math.round(x.end-x.start) + ' sec · Activity ' + (Number(x.score)||0) + '</small></div><button class="vc-pro-icon" data-do="render" title="Quick render">↗</button><button class="vc-pro-icon quiet" data-do="remove" title="Remove">×</button></article>').join('') : '<div class="vc-empty">No saved moments yet. Use Save moment on a Smart Highlights result.</div>';
    $('vcVaultMoments').querySelectorAll('[data-do="remove"]').forEach(btn => btn.addEventListener('click', () => { const id=btn.closest('[data-moment]').dataset.moment; write(keys.moments,moments().filter(x=>x.id!==id)); renderVault(); }));
    $('vcVaultMoments').querySelectorAll('[data-do="render"]').forEach(btn => btn.addEventListener('click', async () => { const m=moments().find(x=>x.id===btn.closest('[data-moment]').dataset.moment); if(!m)return; btn.disabled=true; try { await renderOne(m,'9:16',renderSettings()); renderVault(); notify('Vertical clip exported.'); } catch(e) { notify(e.message || 'Render failed.'); } finally { btn.disabled=false; } }));
    $('vcVaultExports').innerHTML = exports.length ? exports.slice(0,18).map(x => '<article class="vc-pro-export" data-export="' + escape(x.clipId) + '"><div class="vc-pro-export-art"><span>' + escape(x.aspectRatio) + '</span><b>VICECLIPS</b></div><div class="vc-pro-export-body"><b>' + escape(x.sourceTitle || 'Video clip') + '</b><small>' + fmt(x.start) + ' – ' + fmt(x.end) + ' · ' + escape(x.aspectRatio) + '</small><div class="vc-pro-export-actions"><button class="vc-action secondary" data-preview="' + escape(x.clipId) + '">Preview</button><button class="vc-action" data-download="' + escape(x.clipId) + '">Download</button></div></div></article>').join('') : '<div class="vc-empty">Your finished clips will appear here.</div>';
    $('vcVaultExports').querySelectorAll('[data-download]').forEach(btn => btn.addEventListener('click', () => downloadClip(btn.dataset.download)));
    $('vcVaultExports').querySelectorAll('[data-preview]').forEach(btn => btn.addEventListener('click', () => previewClip(btn.dataset.preview, btn.closest('.vc-pro-export'))));
    renderRecipes();
  }

  function renderRecipes() {
    const root = $('vcRecipeList'); if (!root) return;
    const list = recipes();
    root.innerHTML = list.length ? list.map(x => '<div class="vc-pro-recipe" data-recipe="' + escape(x.id) + '"><div><b>' + escape(x.name) + '</b><small>' + escape(x.ratio) + ' · ' + escape(x.layout) + ' · ' + (x.audioEnhance ? 'Audio normalized' : 'Original audio') + '</small></div><button class="vc-action secondary" data-apply>Apply</button><button class="vc-pro-icon quiet" data-delete>×</button></div>').join('') : '<div class="vc-empty">Save an export recipe to reuse your settings.</div>';
    root.querySelectorAll('[data-apply]').forEach(btn => btn.addEventListener('click', () => { const r=recipes().find(x=>x.id===btn.closest('[data-recipe]').dataset.recipe); if(!r)return; $('vcRecipeRatio').value=r.ratio; $('vcPackLayout').value=r.layout; $('vcPackAudio').checked=r.audioEnhance; $('vcPackBrand').checked=Boolean(r.overlayText); if($('vcAspectRatio'))$('vcAspectRatio').value=r.ratio; if($('vcFraming'))$('vcFraming').value=r.layout; if($('vcOverlayText'))$('vcOverlayText').value=r.overlayText || ''; if($('vcOverlayColor'))$('vcOverlayColor').value=r.overlayColor; if($('vcAudioEnhance'))$('vcAudioEnhance').checked=r.audioEnhance; notify('Export recipe applied.'); }));
    root.querySelectorAll('[data-delete]').forEach(btn => btn.addEventListener('click', () => { const id=btn.closest('[data-recipe]').dataset.recipe; write(keys.recipes,recipes().filter(x=>x.id!==id)); renderRecipes(); }));
  }

  function saveRecipe() {
    const name=$('vcRecipeName').value.trim(); if(!name)return notify('Enter a name for your recipe.');
    const kit=read('vc-brand-kit',{}), useBrand=$('vcPackBrand').checked;
    const list=recipes(); list.unshift({id:'recipe-'+Date.now(),name:name.slice(0,40),ratio:$('vcRecipeRatio').value,layout:$('vcPackLayout').value,overlayText:useBrand?String(kit.defaultOverlay||'').slice(0,100):'',overlayColor:/^#[0-9a-f]{6}$/i.test(kit.color||'')?kit.color:'#ffffff',audioEnhance:$('vcPackAudio').checked});
    write(keys.recipes,list.slice(0,30)); $('vcRecipeName').value=''; renderRecipes(); notify('Export recipe saved in this browser.');
  }

  async function buildPack() {
    const selected=Array.from(document.querySelectorAll('.vc-moment-select:checked')).map(x=>moments().find(m=>m.id===x.value)).filter(Boolean);
    if(!selected.length)return notify('Select at least one saved moment.');
    const formats=[]; if($('vcPackVertical').checked)formats.push('9:16'); if($('vcPackSquare').checked)formats.push('1:1'); if($('vcPackWide').checked)formats.push('16:9');
    if(!formats.length)return notify('Choose at least one format.');
    const tasks=selected.flatMap(m=>formats.map(ratio=>({moment:m,ratio}))); if(tasks.length>18)return notify('A batch can contain up to 18 renders.');
    const kit=read('vc-brand-kit',{}), settings={layout:$('vcPackLayout').value,overlayText:$('vcPackBrand').checked?String(kit.defaultOverlay||'').slice(0,100):'',overlayColor:/^#[0-9a-f]{6}$/i.test(kit.color||'')?kit.color:'#ffffff',audioEnhance:$('vcPackAudio').checked};
    const button=$('vcBuildPack'), status=$('vcPackStatus'), bar=$('vcPackProgress'); let done=0; button.disabled=true; button.textContent='Building pack…';
    try {
      for(const task of tasks){ status.textContent='Rendering '+(done+1)+' of '+tasks.length+' · '+task.ratio+' · '+(task.moment.sourceTitle||sourceName(task.moment.sourceId));
        await renderOne(task.moment,task.ratio,settings,state=>{const pct=Math.min(99,Number(state.progress)||0);bar.style.width=(((done+pct/100)/tasks.length)*100)+'%';});
        done++; bar.style.width=((done/tasks.length)*100)+'%'; renderVault();
      }
      status.textContent='Complete: '+done+' clips are ready in Recent exports.'; notify('Your platform pack is ready.');
    } catch(e) { status.textContent='Paused after '+done+' of '+tasks.length+' exports. '+(e.message||'Render failed.'); notify('Some exports are ready; the batch stopped on an error.'); }
    finally {button.disabled=false;button.textContent='Build selected platform pack';}
  }

  function init() {
    addPage();
    window.addEventListener('viceclips:refresh-vault', () => { if ($('view-vault') && $('view-vault').classList.contains('active')) renderVault(); });
    const results=$('vcHighlightResults');
    if(results){new MutationObserver(addResultActions).observe(results,{childList:true,subtree:true}); addResultActions();}
    renderVault();
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true}); else init();
})();