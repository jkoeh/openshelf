'use strict';
const $ = id => document.getElementById(id);
const fragment = location.hash.slice(1);
if (fragment) { sessionStorage.setItem('monitor-session', fragment); history.replaceState(null, '', '/'); }
const token = sessionStorage.getItem('monitor-session') || '';
let snapshot, busy = false, closed = false, refreshing = false;
async function api(path, data, signal) {
  const response = await fetch(path, {method: data ? 'POST' : 'GET', headers: {
    'X-Monitor-Token': token, ...(data ? {'Content-Type': 'application/json'} : {})
  }, ...(data ? {body: JSON.stringify(data)} : {}), cache: 'no-store', credentials: 'omit', signal});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not reach the monitor.');
  return result;
}
function element(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function narrationLabel(job) {
  if (job.source_id === 'user-document') return 'Standard';
  if (job.mode === 'expressive') return 'Chatterbox · Expressive';
  if (job.rendition === 'qwen3-serena') return 'Qwen3 · Serena';
  if (job.rendition === 'kokoro-af-heart') return 'Kokoro · Heart';
  return 'Standard';
}
function stage(job) {
  if (job.state === 'queued' && job.stage === 'resuming') return [0, 'Waiting to resume', 'A compatible consumer will continue from any saved work.'];
  if (job.state === 'queued') return [0, 'Waiting in the wings', 'Queued · ready when the consumer is free'];
  if (job.state === 'completed') return [100, 'Ready for the bookshelf', job.source_id === 'user-document' ? 'Audio ready' : 'Audio published'];
  if (['claimed', 'download', 'parse', 'direction', 'preparing'].includes(job.stage)) return [25, 'Ruffling the pages', 'Preparing the book for narration'];
  return [50, 'Hooting the story to life', 'Creating, aligning, and publishing audio'];
}
function button(text, fn, style = 'secondary') { const node = element('button', text, style); node.disabled = busy || closed; node.addEventListener('click', fn); return node; }
const steps = {
  claimed: ['Preparing the book', 'A consumer has picked up this job.'],
  preparing: ['Preparing the book', 'Checking the source and preparing the reading copy.'],
  download: ['Getting the source', 'Fetching and validating the book.'],
  parse: ['Preparing the text', 'Extracting text and splitting it into sections.'],
  direction: ['Preparing narration', 'Setting up the voice and speech segments for this section.'],
  synthesis: ['Narrating and aligning', 'Each chunk is narrated, matched to word timings and saved before the next one starts.'],
  alignment: ['Aligning words', 'Matching spoken words to their positions in the audio.'],
  finishing: ['Finishing the section', 'The section needs encoded audio and validated word timings before the book can be published.'],
  encode: ['Encoding audio', 'Converting the recorded audio to AAC for playback.'],
  packaging: ['Finalizing the book', 'All sections have local saves. The book still needs to be packaged and published.'],
  upload: ['Uploading the book', 'Sending the audio, text and playback files to storage.'],
  verification: ['Checking publication', 'Upload finished. Waiting for the publication check.'],
};
function recoveryCopy(job) {
  if (job.attempts >= 3) return 'The lease expired and this job reached the attempt limit.';
  if (snapshot.desktop && !snapshot.consumer.running) return 'Select Resume generation to restart the local consumer. A compatible consumer can reclaim this job and continue from saved work.';
  return 'The heartbeat stopped. A compatible consumer can reclaim this job and continue from saved work.';
}
function stepInfo(job, progress) {
  if (job.status.startsWith('Stuck')) return ['Lease expired', recoveryCopy(job)];
  if (job.state === 'queued' && job.stage === 'resuming') return ['Waiting to resume', 'A compatible consumer will continue from any saved work on the same attempt.'];
  if (job.state === 'queued') return ['Waiting in the queue', 'An available consumer with the required voice will pick up this job.'];
  if (job.state === 'completed') return ['Audio ready', 'Narration and publication are complete.'];
  if (job.state === 'failed') return ['Generation failed', job.error_code ? `Reported error · ${job.error_code}` : 'No further error information was reported.'];
  if (job.state === 'canceled') return ['Generation canceled', 'This attempt was stopped before publication.'];
  if (!progress && job.stage === 'synthesis') return ['Creating audio', 'The consumer is generating or publishing audio. Section counts are unavailable.'];
  return steps[progress?.step || job.stage] || ['In progress', 'Waiting for the next update from the consumer.'];
}
function meter(label, count, total) {
  const bar = element('progress', undefined, 'save-progress');
  bar.max = total; bar.value = count; bar.setAttribute('aria-label',label);
  return bar;
}
let selectedId;
function renderDetails() {
  const job = [...snapshot.active, ...snapshot.recent].find(item => item.id === selectedId);
  const content = $('detail-content');
  content.replaceChildren();
  if (!job) {
    content.append(element('p', 'This job is no longer in the queue or recent history.'));
    return;
  }
  $('detail-title').textContent = job.title;
  const progress = job.source_id !== 'user-document' && job.status === 'Working' ? job.progress : null;
  const [title, copy] = stepInfo(job, progress);
  const panel = element('section', undefined, 'current-step');
  panel.append(element('strong', title), element('p', copy));
  if (progress) {
    const {section, sections, completed, chunks, saved} = progress;
    const row = (label, value) => {
      const line = element('div', undefined, 'detail-line');
      line.append(element('span', label), element('strong', value));
      panel.append(line);
    };
    row('Sections complete', `${completed} of ${sections}`);
    panel.append(meter('Sections complete', completed, sections));
    if (['direction','synthesis','finishing'].includes(progress.step)) {
      row(`Section ${section} of ${sections}`, chunks ? `${saved} of ${chunks} chunks saved` : 'Heading only');
      if (chunks) panel.append(meter('Body chunks saved', saved, chunks));
    }
  }
  const facts = element('dl', undefined, 'job-facts');
  const fact = (label, value) => facts.append(element('dt',label), element('dd',value));
  fact('Status', job.status);
  fact('Narration', narrationLabel(job));
  fact('Attempt', job.attempts ? `${job.attempts} of 3` : 'Awaiting first start');
  if (job.state === 'queued') fact('Priority',job.priority ? 'High' : 'Normal');
  fact('Added', `${job.age} ago`);
  fact(job.state === 'running' ? 'Last heartbeat' : 'Last update', `${job.heartbeat_age} ago`);
  if (progress) fact('Last local save', progress.save_age ? `${progress.save_age} ago` : 'None yet');
  if (job.lease_until && job.state === 'running') fact('Lease expires', new Date(job.lease_until).toLocaleString());
  content.append(panel, facts);
}
function showDetails(job) {
  selectedId = job.id;
  renderDetails();
  $('details').showModal();
  $('details').scrollTop = 0;
}
$('detail-close').addEventListener('click', () => $('details').close());
$('detail-refresh').addEventListener('click', () => refresh());
$('details').addEventListener('close', () => {
  const trigger = [...document.querySelectorAll('[data-details]')].find(node => node.dataset.details === selectedId);
  (trigger || $('refresh')).focus({preventScroll:true});
  selectedId = undefined;
});
function confirm(title, copy, action) {
  $('confirm-title').textContent = title; $('confirm-copy').textContent = copy;
  $('confirm-yes').textContent = action; $('confirm').returnValue = 'cancel'; $('confirm').showModal();
  return new Promise(resolve => $('confirm').addEventListener('close', () => resolve($('confirm').returnValue === 'ok'), {once:true}));
}
async function mutate(path, data, message, pendingMessage = '') {
  if (busy) return;
  busy = true; if (snapshot) render(); $('notice').textContent = pendingMessage; $('error').hidden = true;
  try { await api(path, data); $('notice').textContent = message; }
  catch (error) { $('notice').textContent = ''; $('error').textContent = error.message; $('error').hidden = false; }
  finally { busy = false; if (snapshot) render(); await refresh(false); }
}
async function jobAction(job, action) {
  if (action === 'cancel' && !await confirm('Cancel this audiobook?', `${job.title} will stop at the next consumer heartbeat, usually within 30 seconds. Its daily start is not refunded.`, 'Cancel audiobook')) return;
  if (action === 'retry' && !await confirm('Give this book another go?', `${job.title} will return to the queue. Daily and queue limits still apply.`, 'Retry audiobook')) return;
  await mutate('/api/job', {id:job.id, action}, action === 'cancel' ? 'Cancellation requested. The consumer will stop at its next heartbeat.' : action === 'retry' ? 'Book returned to the queue.' : 'Queue priority updated.');
}
function actions(job) {
  const node = element('div', undefined, 'book-actions');
  const details = button('View details', () => showDetails(job));
  details.dataset.details = job.id;
  details.setAttribute('aria-haspopup','dialog');
  node.append(details);
  if (job.source_id === 'user-document' || snapshot.queue_error) return node;
  if (job.state === 'queued') node.append(button(job.priority ? '↓ Normal priority' : '↑ Move up next', () => jobAction(job, job.priority ? 'normal' : 'high')));
  if (['queued','running'].includes(job.state)) node.append(button('Cancel', () => jobAction(job, 'cancel'), 'secondary cancel'));
  if (['failed','canceled'].includes(job.state) && job.attempts < 3) node.append(button('Retry', () => jobAction(job, 'retry')));
  return node;
}
function render() {
  const {active, recent, consumer} = snapshot;
  $('close').textContent = snapshot.desktop ? 'Quit Studio' : 'Close monitor';
  $('close').disabled = busy || closed;
  $('queued').textContent = active.filter(j => j.state === 'queued').length;
  $('working').textContent = active.filter(j => j.status === 'Working').length;
  $('stuck').textContent = active.filter(j => j.status.startsWith('Stuck')).length;
  $('active-count').textContent = active.length;
  const stopping = consumer.state === 'stopping';
  $('consumer-state').textContent = stopping ? 'Stopping' : consumer.running ? 'Running' : consumer.state === 'paused' ? 'Paused' : 'Offline';
  $('consumer-detail').textContent = consumer.running ? `Process ${consumer.pid} · on this PC` : 'Ready to pick up queued books when resumed';
  $('consumer-action').textContent = snapshot.desktop ? (consumer.running ? 'Pause generation' : 'Resume generation') : (consumer.running ? 'Stop while idle' : 'Start consumer');
  $('consumer-action').disabled = busy || closed || stopping || (!snapshot.desktop && consumer.running && active.some(j => j.state === 'running'));
  $('active').replaceChildren();
  for (const job of active) {
    const working = job.status === 'Working'; const card = element('article', undefined, `book ${working ? 'working' : ''}`);
    const stuck = job.status.startsWith('Stuck');
    const resumed = job.state === 'queued' && job.stage === 'resuming';
    const top = element('div', undefined, 'book-top'); const badge = element('span', stuck ? 'LEASE EXPIRED' : working ? 'IN PRODUCTION' : resumed ? 'WAITING TO RESUME' : job.priority ? 'UP NEXT · HIGH PRIORITY' : 'QUEUED', `badge ${stuck ? 'stuck' : ''}`);
    const owl = element('div', '🦉', 'owl'); owl.setAttribute('aria-hidden','true'); top.append(badge, owl);
    const [percent, label, note] = stage(job); const progress = element('div', undefined, 'progress'); progress.append(element('span', undefined, `p${percent}`)); progress.setAttribute('role','progressbar'); progress.setAttribute('aria-valuenow',percent); progress.setAttribute('aria-valuemin','0'); progress.setAttribute('aria-valuemax','100'); progress.setAttribute('aria-label','Audio creation milestone');
    const metadata = element('div', undefined, 'book-meta'); metadata.append(element('span',narrationLabel(job)), element('span',`Attempt ${job.attempts}`), element('span', working ? `Heartbeat ${job.heartbeat_age} ago` : `Added ${job.age} ago`));
    card.append(top, element('h3',job.title), element('p',job.author,'author'));
    if (working && job.progress && job.source_id !== 'user-document') {
      const {section, sections, completed, chunks, saved, step} = job.progress;
      const sectionActive = ['synthesis','direction','finishing'].includes(step) && chunks > 0;
      card.append(element('div',stepInfo(job, job.progress)[0],'stage'),
        sectionActive ? meter('Body chunks saved', saved, chunks) : meter('Sections complete', completed, sections),
        element('div', sectionActive ? `Section ${section} of ${sections} · ${saved} of ${chunks} chunks saved` : `${completed} of ${sections} sections complete`, 'stage-note'));
    } else if (stuck || resumed) {
      card.append(element('div', stuck ? recoveryCopy(job) : note, 'stage-note'));
    } else {
      card.append(element('div', label, 'stage'), progress, element('div', `${note} · ${percent}% milestone`, 'stage-note'));
    }
    card.append(metadata, actions(job));
    $('active').append(card);
  }
  if (!active.length) $('active').append(element('div', snapshot.queue_error ? 'Queue status unavailable.' : 'All quiet on the workbench. Read a new book to add its audiobook to the queue.', 'empty'));
  $('recent').replaceChildren();
  for (const job of recent) {
    const row = element('div', undefined, 'history-row'); const title = element('div', undefined, 'history-title'); title.append(element('strong',job.title),element('small',`${job.author} · ${narrationLabel(job)}${job.error_code ? ' · '+job.error_code : ''}`));
    row.append(element('div',undefined,'book-icon'),title,element('span',job.state.toUpperCase(),`badge ${job.state}`),element('time',`${job.heartbeat_age} ago`),actions(job)); $('recent').append(row);
  }
  if (!recent.length) $('recent').append(element('div', snapshot.queue_error ? 'History unavailable.' : 'Your finished books will appear here.', 'empty'));
  $('log').textContent = snapshot.log;
  if ($('details').open) renderDetails();
  $('refresh').disabled = busy || closed || refreshing;
}
async function refresh(clearError = true) {
  if (refreshing || closed || busy) return;
  refreshing = true; $('refresh').disabled = true;
  try {
    const next = await api('/api/status');
    if (next.queue_error && snapshot) {
      next.active = snapshot.active;
      next.recent = snapshot.recent;
    }
    snapshot = next;
    render();
    if (next.queue_error) {
      $('updated').textContent = 'Queue status unavailable';
      if (clearError || $('error').hidden) { $('error').textContent = next.queue_error; $('error').hidden = false; }
    } else {
      $('updated').textContent = `Updated ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`;
      if (clearError) $('error').hidden = true;
    }
  }
  catch(error) { $('error').textContent = error.message; $('error').hidden = false; $('updated').textContent = 'Connection needs attention'; }
  finally {
    refreshing = false; $('refresh').disabled = busy || closed;
    $('detail-update').textContent = $('error').hidden ? `${$('updated').textContent} · Auto-refresh every 15s` : 'Refresh failed · Showing last known status';
  }
}
$('refresh').addEventListener('click', () => refresh());
$('consumer-action').addEventListener('click', async () => {
  const running = snapshot?.consumer.running;
  if (snapshot?.desktop) {
    if (running) {
      await mutate('/api/consumer/pause', {}, 'Local generation paused.', 'Pausing generation and releasing any active job…');
    } else {
      await mutate('/api/consumer/resume', {}, 'Local generation resumed.', 'Starting the local consumer…');
    }
    return;
  }
  if (running && !await confirm('Stop the idle consumer?', 'The idle consumer will stop picking up books until you start it again.', 'Stop consumer')) return;
  await mutate(`/api/consumer/${running ? 'stop' : 'start'}`, {}, running ? 'Consumer stopped.' : 'Consumer started. It will pick up the next queued book.');
});
$('close').addEventListener('click', async () => {
  if (busy || closed) return;
  const desktop = snapshot?.desktop;
  if (!await confirm(desktop ? 'Quit OpenShelf Studio?' : 'Close this monitor?', desktop ? 'Studio will pause local generation before quitting. Active jobs can continue from their saved work. Use the window’s X to minimize Studio and keep generation running.' : 'The local dashboard server will shut down. Your audiobook consumer will keep running.', desktop ? 'Quit Studio' : 'Close monitor')) return;
  busy = true;
  if (snapshot) render();
  try { await api('/api/close', {}); closed = true; $('notice').textContent = desktop ? 'Pausing local generation and quitting Studio…' : 'Monitor closed. Your consumer keeps running. You can close this tab.'; document.querySelectorAll('button').forEach(b => b.disabled = true); }
  catch(error) { $('error').textContent = error.message; $('error').hidden = false; }
  finally { busy = false; if (!closed && snapshot) render(); }
});
refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
