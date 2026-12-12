'use strict';
// The web page for a shared assembly-line server. Plain JavaScript, no build step.
// Everything is drawn with DOM calls (never innerHTML), so text from runs cannot inject markup.

const state = { token: localStorage.getItem('asm.token') || '', me: null, auth: 'tokens', timer: 0, drawn: '', ui: {} };
const main = document.getElementById('main');

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    // Set through the style object: the page's content security policy refuses style attributes.
    else if (k === 'style') for (const [prop, val] of Object.entries(v)) el.style.setProperty(prop, val);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false || kid === '') continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(method, route, body) {
  const res = await fetch(`/api${route}`, {
    method,
    headers: Object.assign({ 'X-Asm-Client': 'web' }, state.token ? { Authorization: `Bearer ${state.token}` } : {}, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error(data.error || `The server answered ${res.status}.`), { status: res.status });
  return data;
}

let toastTimer = 0;
function toast(message, bad) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = bad ? 'toast bad' : 'toast';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, bad ? 7000 : 3500);
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
const when = (iso) => h('time', { datetime: iso, title: new Date(iso).toLocaleString() }, ago(iso));
const money = (n) => (!n ? '' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));
const span = (ms) => (!ms ? '' : ms < 60000 ? `${Math.round(ms / 1000)} s` : ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`);
const firstLine = (text) => String(text || '').split('\n')[0];

function pill(run) {
  if (run.status === 'done') return h('span', { class: 'pill go' }, run.same_as ? 'Already covered' : run.children && run.children.length ? 'Handed on' : run.merged_into ? 'Merged' : 'Done');
  if (run.status === 'failed') return h('span', { class: 'pill stop' }, 'Failed');
  if (run.status === 'cancelled') return h('span', { class: 'pill' }, 'Cancelled');
  if (run.status === 'awaiting-approval') return h('span', { class: 'pill wait' }, run.asked && run.asked.length ? 'Needs an answer' : 'Needs sign-off');
  if (run.status === 'awaiting-host') return h('span', { class: 'pill wait' }, 'Waiting for its session');
  if (run.interrupted) return h('span', { class: 'pill stop' }, 'Interrupted');
  if (run.queued) return h('span', { class: 'pill' }, run.queue ? `Queued · ${run.queue.position} of ${run.queue.waiting}` : 'Queued');
  return h('span', { class: 'pill work' }, 'Working');
}

// ---------------------------------------------------------------- routing

function where() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const projects = (state.me && state.me.projects) || [];
  const project = projects.includes(parts[0]) ? parts[0] : (projects.includes(localStorage.getItem('asm.project')) ? localStorage.getItem('asm.project') : projects[0]);
  // "#/control" is the one page that covers every project.
  if (parts[0] === 'control' && parts.length === 1) return { project, section: 'control', rest: [] };
  return { project, section: parts[1] || 'board', rest: parts.slice(2) };
}
const link = (project, ...parts) => `#/${[project, ...parts].map(encodeURIComponent).join('/')}`;

function chrome(at) {
  const select = document.getElementById('project');
  select.replaceChildren(...state.me.projects.map((p) => h('option', { value: p, selected: p === at.project }, p)));
  select.onchange = () => { localStorage.setItem('asm.project', select.value); location.hash = link(select.value, 'board'); };
  const tab = (name, label) => h('a', { href: link(at.project, name), 'aria-current': (at.section === name || (name === 'board' && at.section === 'runs')) ? 'page' : undefined }, label);
  document.getElementById('nav').replaceChildren(
    tab('board', 'Runs'), tab('lines', 'Lines'), tab('stats', 'Stats'),
    h('a', { class: 'all', href: '#/control', 'aria-current': at.section === 'control' ? 'page' : undefined }, 'Control'));
  document.getElementById('who').replaceChildren(...[
    h('span', {}, `${state.me.user} · ${state.me.role}`),
    state.me.via === 'token' ? h('button', { class: 'link', onclick: signOut }, 'Sign out') : null,
  ].filter(Boolean));
}

function signOut() {
  localStorage.removeItem('asm.token');
  state.token = '';
  state.me = null;
  start();
}

function signIn(message) {
  clearTimeout(state.timer);
  document.getElementById('nav').replaceChildren();
  document.getElementById('who').replaceChildren();
  document.getElementById('project').replaceChildren();
  if (state.auth !== 'tokens') {
    main.replaceChildren(h('div', { class: 'panel signin' }, h('h1', {}, 'Not signed in'), h('p', {}, message || 'Your company sign-on did not let you in. Ask an admin of this server to add you.')));
    return;
  }
  const input = h('input', { type: 'password', id: 'token', autocomplete: 'off', required: true });
  const err = h('p', { class: 'err', role: 'alert' }, state.token ? 'That token was not accepted.' : '');
  main.replaceChildren(
    h('form', { class: 'panel signin', onsubmit: (e) => { e.preventDefault(); state.token = input.value.trim(); localStorage.setItem('asm.token', state.token); start(); } },
      h('h1', {}, 'Sign in'),
      h('p', { class: 'muted' }, 'Paste your API token. An admin creates one with "asm server token <you>".'),
      h('div', { class: 'field' }, h('label', { for: 'token' }, 'API token'), input),
      h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
      err,
    ),
  );
  input.focus();
}

/** Replace the page, keeping the cursor where it was when the same field is still there. */
function draw(snapshot, build) {
  if (snapshot === state.drawn) return;
  const active = document.activeElement;
  const keep = active && active.id && main.contains(active) ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
  const scroll = window.scrollY;
  main.replaceChildren(...[build()].flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
  state.drawn = snapshot;
  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) { el.focus(); try { el.setSelectionRange(keep.start, keep.end); } catch { /* not a text field */ } }
  }
  window.scrollTo(0, scroll);
}

function again(fn, ms) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => { if (document.hidden) again(fn, ms); else fn(); }, ms);
}

async function show() {
  clearTimeout(state.timer);
  const at = where();
  if (!at.project) { main.replaceChildren(h('p', { class: 'pad' }, 'This server has no projects.')); return; }
  chrome(at);
  const key = location.hash;
  if (state.ui.key !== key) { state.ui = { key }; state.drawn = ''; }
  try {
    if (at.section === 'control') await controlPage();
    else if (at.section === 'runs' && at.rest[0]) await runPage(at.project, at.rest[0]);
    else if (at.section === 'lines' && at.rest.length) await linePage(at.project, at.rest.join('/'));
    else if (at.section === 'lines') await linesPage(at.project);
    else if (at.section === 'stats') await statsPage(at.project);
    else await boardPage(at.project);
  } catch (e) {
    if (e.status === 401) return signIn();
    draw(`error:${e.message}`, () => h('div', { class: 'panel next stop' }, h('h2', {}, 'Something went wrong'), h('p', {}, e.message)));
    again(show, 6000);
  }
}

// ---------------------------------------------------------------- runs board

async function sendRequest(project) {
  const ui = state.ui;
  const text = (ui.ask || '').trim();
  if (!text) { toast('Say what you need first.', true); document.getElementById('ask').focus(); return; }
  if (ui.busy) return;
  ui.busy = true;
  try {
    const run = await api('POST', `/projects/${encodeURIComponent(project)}/requests`, { request: text });
    ui.ask = '';
    toast('Sent. It is being sorted to the right line.');
    location.hash = link(project, 'runs', run.id);
  } catch (e) {
    toast(e.message, true);
  } finally {
    ui.busy = false;
    state.drawn = '';
    show();
  }
}

async function boardPage(project) {
  const ui = state.ui;
  if (ui.mine === undefined) ui.mine = localStorage.getItem('asm.mine') === '1';
  const all = (await api('GET', `/projects/${encodeURIComponent(project)}/runs`)).runs;
  const runs = ui.mine ? all.filter((r) => r.mine) : all;
  const pick = (mine) => () => { ui.mine = mine; localStorage.setItem('asm.mine', mine ? '1' : '0'); state.drawn = ''; show(); };
  const groups = [
    { title: 'Needs a person', cls: 'col needs', empty: 'Nothing is waiting on anyone.', test: (r) => r.status.startsWith('awaiting') || r.interrupted },
    { title: 'In progress', cls: 'col', empty: 'No runs are being worked on.', test: (r) => r.status === 'running' && !r.interrupted },
    { title: 'Done', cls: 'col', empty: 'No finished runs yet.', test: (r) => r.status === 'done' },
    { title: 'Stopped', cls: 'col', empty: 'No failed or cancelled runs.', test: (r) => r.status === 'failed' || r.status === 'cancelled' },
  ];
  const minute = Math.floor(Date.now() / 60000);
  draw(JSON.stringify([runs, minute, ui.mine, state.me.may_request, state.me.may_start]), () => [
    h('div', { class: 'head' },
      h('div', {}, h('h1', {}, 'Runs'), h('p', { class: 'meta' }, `${runs.length} ${ui.mine ? 'of yours ' : ''}in ${project}`)),
      h('div', { class: 'actions tight' },
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Whose runs to show' },
          h('button', { 'aria-pressed': String(!ui.mine), onclick: pick(false) }, 'Everyone'),
          h('button', { 'aria-pressed': String(!!ui.mine), onclick: pick(true) }, 'Mine')),
        state.me.may_start ? h('a', { class: state.me.may_request ? 'btn' : 'btn primary', href: link(project, 'lines') }, 'Start a run on a line') : null,
      ),
    ),
    state.me.may_request ? h('section', { class: 'panel ask' },
      h('label', { for: 'ask' }, h('b', {}, 'What do you need?')),
      h('p', { class: 'muted' }, 'A feature, a bug, a document, anything. It is sorted to the line that handles it, and you are asked only if something is unclear.'),
      h('textarea', { id: 'ask', placeholder: 'For example: the export button on the reports page downloads an empty file.', value: ui.ask || '', oninput: (e) => { ui.ask = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendRequest(project); } }),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => sendRequest(project) }, 'Send request')),
    ) : null,
    h('div', { class: 'board' }, groups.map((g) => {
      const mine = runs.filter(g.test);
      return h('section', { class: g.cls },
        h('h2', {}, g.title, h('span', { class: 'count' }, mine.length)),
        mine.length ? mine.slice(0, 40).map((r) => h('a', { class: 'card', href: link(project, 'runs', r.id) },
          h('p', { class: 'title' }, firstLine(r.request)),
          h('p', { class: 'sub' }, h('span', {}, r.line), r.status !== 'done' && r.station ? h('span', {}, `at ${r.station}`) : null, h('span', {}, r.created_by), when(r.updated_at), r.cost_usd !== undefined ? h('span', {}, money(r.cost_usd)) : null),
          h('p', { class: 'at' }, pill(r), r.priority && r.priority !== 'normal' && !['done', 'failed', 'cancelled'].includes(r.status) ? h('span', { class: `pill ${r.priority === 'high' ? 'wait' : ''}` }, r.priority === 'high' ? 'High priority' : 'Low priority') : null),
        )) : h('p', { class: 'empty' }, g.empty),
      );
    })),
  ]);
  again(show, 4000);
}

// ---------------------------------------------------------------- one run

async function act(project, run, verb, body, done) {
  const ui = state.ui;
  if (ui.busy) return;
  ui.busy = true;
  try {
    await api('POST', `/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(run.id)}/${verb}`, body || {});
    if (verb === 'decision') ui.feedback = '';
    toast(done);
  } catch (e) {
    toast(e.message, true);
  } finally {
    ui.busy = false;
    state.drawn = '';
    show();
  }
}

function nextPanel(project, run) {
  const ui = state.ui;
  const g = run.gate;
  if (run.status === 'awaiting-approval' && g) {
    const fb = h('textarea', { id: 'feedback', placeholder: 'What should change? Needed to send the work back.', value: ui.feedback || '', oninput: (e) => { ui.feedback = e.target.value; } });
    const asked = run.asked && run.asked.length ? run.asked : null;
    if (asked) fb.placeholder = 'Your answer.';
    return h('section', { class: 'panel next' },
      h('h2', {}, asked ? 'Needs your answer' : g.required ? 'Required sign-off' : 'Sign-off'),
      asked
        ? [h('p', {}, 'The station ', h('b', { class: 'mono' }, g.station), ' could not decide by itself. It asks:'), h('ul', {}, asked.map((q) => h('li', {}, q)))]
        : h('p', {}, `The run is waiting for ${g.instructions ? 'a decision' : 'someone to check the work'} at `, h('b', { class: 'mono' }, g.station), '.'),
      g.instructions ? h('pre', { class: 'doc' }, g.instructions.trim()) : null,
      (g.review || []).map((name) => [h('h3', { class: 'docname' }, name), h('pre', { class: 'doc', tabindex: '0' }, ui.docs && ui.docs[name] !== undefined ? ui.docs[name] : 'Loading…')]),
      g.may_decide
        ? [
            h('div', { class: 'field gap' }, h('label', { for: 'feedback', class: 'sr' }, 'Feedback'), fb),
            h('div', { class: 'actions' },
              asked
                ? [
                    h('button', { class: 'primary', onclick: () => { if (!(ui.feedback || '').trim()) { toast('Write your answer first.', true); document.getElementById('feedback').focus(); return; } act(project, run, 'decision', { decision: 'reject', feedback: ui.feedback }, 'Answer sent. The station tries again with it.'); } }, 'Send answer'),
                    h('button', { onclick: () => act(project, run, 'decision', { decision: 'approve' }, 'The run carries on with what it has.') }, 'Carry on without an answer'),
                  ]
                : [
                    h('button', { class: 'primary', onclick: () => act(project, run, 'decision', { decision: 'approve', feedback: ui.feedback }, 'Approved. The run carries on.') }, 'Approve'),
                    h('button', { class: 'danger', onclick: () => { if (!(ui.feedback || '').trim()) { toast('Say what should change first.', true); document.getElementById('feedback').focus(); return; } act(project, run, 'decision', { decision: 'reject', feedback: ui.feedback }, 'Sent back with your feedback.'); } }, 'Send back'),
                  ],
            ),
          ]
        : h('p', { class: 'muted' }, `You cannot decide this one: ${g.why_not}.`),
    );
  }
  const retry = (label, body) => run.may_run ? h('button', { class: 'primary', onclick: () => act(project, run, 'retry', body, 'Picked back up.') }, label) : null;
  const stop = run.may_run || run.mine ? h('button', { class: 'danger', onclick: () => { if (confirm('Cancel this run? Work in flight is stopped.')) act(project, run, 'cancel', {}, 'Cancelled.'); } }, 'Cancel run') : null;
  if (run.status === 'failed') return h('section', { class: 'panel next stop' }, h('h2', {}, 'Failed'), h('p', {}, run.failure || 'See the activity below.'), h('div', { class: 'actions' }, retry('Retry from the failed station', {})));
  if (run.status === 'cancelled') return h('section', { class: 'panel next' }, h('h2', {}, 'Cancelled'), h('p', {}, 'Nothing more will happen unless someone picks it back up.'), h('div', { class: 'actions' }, retry('Pick it back up', {})));
  if (run.status === 'done') {
    const kids = run.children || [];
    const branch = run.checkout && run.checkout.branch;
    const same = run.same_as;
    return h('section', { class: 'panel next go' }, h('h2', {}, same ? 'Already being worked on' : kids.length ? 'Done: handed on' : 'Done'),
      same
        ? h('p', {}, 'An earlier request covers this one, so no new run was started. Follow ', h('a', { href: link(project, 'runs', same.run) }, `the run on ${same.line}`), '. It lists whoever sent this request under "Also asked for by", and where Slack is connected they are mentioned when it ends.')
        : kids.length
          ? h('p', {}, kids.length > 1 ? `The request was split into ${kids.length} pieces of work. They carry on in ` : 'The work carries on in ', kids.map((c, i) => [i ? ', ' : '', h('a', { href: link(project, 'runs', c.run) }, `the run on ${c.line}`)]), '.')
          : h('p', {}, 'Every station finished. What it produced is listed under Artifacts.'),
      run.merged_into
        ? h('p', {}, 'Its changes are merged into ', h('b', { class: 'mono' }, run.merged_into), '.')
        : branch ? h('p', {}, 'Its changes are on the branch ', h('b', { class: 'mono' }, branch), `${run.checkout.commits ? ` (${run.checkout.commits} commit${run.checkout.commits === 1 ? '' : 's'})` : ''}. ${run.not_merged ? `Not merged: ${run.not_merged}.` : 'Nothing was merged.'}`) : null);
  }
  if (run.status === 'awaiting-host') return h('section', { class: 'panel next' }, h('h2', {}, 'Waiting for its session'), h('p', {}, 'This run is driven from an agent session or chat app, which does the agent stations itself. It is waiting for that session at ', h('b', { class: 'mono' }, run.station), '.'), h('div', { class: 'actions' }, stop));
  if (run.interrupted) return h('section', { class: 'panel next stop' }, h('h2', {}, 'Interrupted'), h('p', {}, 'The server stopped while it was working on this run. Nothing is working on it now.'), h('div', { class: 'actions' }, retry('Resume', { force: true }), stop));
  return h('section', { class: 'panel next' }, h('h2', {}, run.queued ? 'Queued' : 'Working'),
    h('p', {}, run.queued ? `Waiting its turn${run.queue ? `: number ${run.queue.position} of ${run.queue.waiting} in the queue` : ''}. The project is working on as many runs as it is set to; higher priority goes first.` : ['The server is working at ', h('b', { class: 'mono' }, run.station || '…'), '. This page updates by itself.']),
    h('div', { class: 'actions' }, stop));
}

async function runPage(project, id) {
  const ui = state.ui;
  const base = `/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(id)}`;
  const run = await api('GET', base);
  if (ui.logAt !== run.updated_at) {
    ui.log = (await api('GET', `${base}/log`)).events;
    ui.logAt = run.updated_at;
  }
  ui.docs = ui.docs || {};
  ui.docAt = ui.docAt || {};
  const wanted = new Set([...(run.gate ? run.gate.review : []), ...(ui.open ? [ui.open] : [])]);
  await Promise.all([...wanted].map(async (name) => {
    const meta = run.artifacts.find((a) => a.name === name);
    const stamp = meta ? meta.modified : 'missing';
    if (ui.docAt[name] === stamp) return;
    try { ui.docs[name] = meta ? (await api('GET', `${base}/artifacts/${name.split('/').map(encodeURIComponent).join('/')}`)).content : 'Not produced yet.'; }
    catch (e) { ui.docs[name] = e.message; }
    ui.docAt[name] = stamp;
  }));

  const marks = { done: '✓', failed: '!', running: '›' };
  draw(JSON.stringify([run, ui.log.length, ui.open, ui.docs, Math.floor(Date.now() / 60000)]), () => [
    h('p', { class: 'crumb' }, h('a', { href: link(project, 'board') }, '← Runs')),
    h('div', { class: 'head' },
      h('div', {},
        h('h1', {}, firstLine(run.request)),
        h('p', { class: 'meta' }, pill(run), h('span', {}, `Line: ${run.line}`), h('span', {}, `Started by ${run.created_by}`), when(run.created_at),
          run.cost_usd !== undefined ? h('span', {}, `Cost so far ${money(run.cost_usd)}`) : null,
          run.parent ? h('a', { href: link(project, 'runs', run.parent.run) }, 'Sent here by intake') : null,
          run.also_requested_by && run.also_requested_by.length ? h('span', {}, `Also asked for by ${run.also_requested_by.join(', ')}`) : null,
          ['done', 'failed', 'cancelled'].includes(run.status) ? null : run.may_prioritise
            ? h('label', { class: 'inline' }, 'Priority ', h('select', { id: 'priority', onchange: (e) => act(project, run, 'priority', { priority: e.target.value }, `Priority set to ${e.target.value}.`) },
                ['high', 'normal', 'low'].map((p) => h('option', { value: p, selected: p === run.priority }, p))))
            : run.priority !== 'normal' ? h('span', {}, `Priority ${run.priority}`) : null,
          run.checkout && run.checkout.branch && run.status !== 'done' ? h('span', {}, 'Branch ', h('span', { class: 'mono' }, run.checkout.branch)) : null,
          run.ticket ? (run.ticket.url && /^https?:/.test(run.ticket.url) ? h('a', { href: run.ticket.url, rel: 'noreferrer' }, `Ticket ${run.ticket.ref}`) : h('span', {}, `Ticket ${run.ticket.ref}`)) : null),
      ),
    ),
    run.problem ? h('section', { class: 'panel next stop' }, h('h2', {}, 'The last action did not go through'), h('p', {}, run.problem)) : null,
    nextPanel(project, run),
    h('div', { class: 'cols' },
      h('section', { class: 'panel' }, h('h2', {}, 'Stations'),
        h('ol', { class: 'stations' }, run.stations.map((s) => {
          const current = s.id === run.station && run.status !== 'done';
          const by = [s.kind === 'agent' ? s.role : s.kind, s.harness ? `${s.harness}${s.model ? ` (${s.model})` : ''}` : '', s.attempts > 1 ? `${s.attempts} attempts` : '', s.independence || ''].filter(Boolean).join(' · ');
          return h('li', { class: `${s.status}${current ? ' current' : ''}` },
            h('span', { class: 'mark', 'aria-hidden': 'true' }, marks[s.status] || (current ? '›' : '·')),
            h('span', { class: 'sid' }, s.id),
            h('span', { class: 'muted' }, current && run.status === 'awaiting-approval' ? 'waiting for sign-off' : s.status === 'pending' ? (current ? 'now' : '') : s.status),
            h('span', { class: 'by' }, by));
        })),
        h('details', {}, h('summary', {}, 'Full request'), h('pre', { class: 'doc' }, run.request)),
      ),
      h('div', {},
        h('section', { class: 'panel' }, h('h2', {}, 'Artifacts'),
          run.artifacts.length
            ? h('ul', { class: 'files' }, run.artifacts.map((a) => h('li', {}, h('button', { 'aria-pressed': String(ui.open === a.name), onclick: () => { ui.open = ui.open === a.name ? undefined : a.name; state.drawn = ''; show(); } }, a.name))))
            : h('p', { class: 'empty' }, 'Nothing produced yet.'),
          ui.open ? h('pre', { class: 'doc', tabindex: '0' }, ui.docs[ui.open] !== undefined ? ui.docs[ui.open] : 'Loading…') : null,
        ),
        h('section', { class: 'panel' }, h('h2', {}, 'Activity'),
          h('div', { class: 'scroll' }, h('table', { class: 'log' }, h('tbody', {}, ui.log.slice().reverse().slice(0, 150).map((e) => h('tr', {},
            h('td', { class: 'when' }, new Date(e.ts).toLocaleTimeString()),
            h('td', {}, e.type),
            h('td', {}, e.station || ''),
            h('td', { class: 'data' }, [e.actor, e.data ? JSON.stringify(e.data).slice(0, 180) : ''].filter(Boolean).join('  ')),
          ))))),
        ),
      ),
    ),
  ]);
  again(show, run.status === 'running' ? 2500 : 5000);
}

// ---------------------------------------------------------------- lines

async function linesPage(project) {
  const { lines } = await api('GET', `/projects/${encodeURIComponent(project)}/lines`);
  draw(JSON.stringify(lines), () => [
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Lines'), h('p', { class: 'meta' }, 'What this project can run: its own lines, then templates shared through catalogs.'))),
    lines.length ? h('div', { class: 'lines' }, lines.map((l) => h('article', { class: 'linecard' },
      h('h3', {}, l.ref),
      h('p', { class: l.error ? 'broken' : '' }, l.error ? `Broken: ${l.error}` : (l.description || 'No description.')),
      h('div', { class: 'chips' }, h('span', { class: 'chip' }, l.source === 'local' ? 'this project' : l.source), l.version ? h('span', { class: 'chip' }, `v${l.version}`) : null, (l.audience || []).map((a) => h('span', { class: 'chip' }, a))),
      l.error ? null : h('div', { class: 'actions' }, h('a', { class: 'btn', href: link(project, 'lines', ...l.ref.split('/')) }, l.may_run ? 'Start a run' : 'See stations')),
    ))) : h('p', { class: 'empty' }, 'No lines yet. Add one with "asm template use <template>" in the project.'),
  ]);
}

async function linePage(project, ref) {
  const ui = state.ui;
  const line = await api('GET', `/projects/${encodeURIComponent(project)}/lines/${ref.split('/').map(encodeURIComponent).join('/')}`);
  ui.values = ui.values || {};
  const submit = async (e) => {
    e.preventDefault();
    if (ui.busy) return;
    ui.busy = true;
    ui.error = '';
    try {
      const params = {};
      for (const p of line.params) if ((ui.values[p.name] || '').trim()) params[p.name] = ui.values[p.name].trim();
      const run = await api('POST', `/projects/${encodeURIComponent(project)}/runs`, { line: line.ref, request: ui.request || '', ticket: ui.ticket || undefined, params, stations_by: 'server' });
      location.hash = link(project, 'runs', run.id);
    } catch (err) {
      ui.error = err.message;
      state.drawn = '';
      ui.busy = false;
      show();
    }
  };
  draw(JSON.stringify([line, ui.error]), () => [
    h('p', { class: 'crumb' }, h('a', { href: link(project, 'lines') }, '← Lines')),
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, line.name), h('p', { class: 'meta' }, h('span', { class: 'mono' }, line.ref), line.version ? h('span', {}, `v${line.version}`) : null, h('span', {}, line.description || '')))),
    h('div', { class: 'cols' },
      h('section', { class: 'panel' }, h('h2', {}, 'Stations'),
        h('ol', { class: 'stations' }, line.stations.map((s) => h('li', {},
          h('span', { class: 'mark', 'aria-hidden': 'true' }, '·'),
          h('span', { class: 'sid' }, s.id),
          h('span', { class: 'muted' }, s.gate ? (s.gate === 'required-approval' ? 'required sign-off' : 'sign-off') : ''),
          h('span', { class: 'by' }, [s.kind === 'agent' ? s.role : s.kind, s.workspace === 'write' ? 'changes files' : '', s.locked ? 'locked' : ''].filter(Boolean).join(' · ')),
        ))),
      ),
      line.may_run
        ? h('form', { class: 'panel start', onsubmit: submit },
            h('h2', {}, 'Start a run'),
            h('div', { class: 'field' }, h('label', { for: 'request' }, 'What should be done?'),
              h('textarea', { id: 'request', value: ui.request || '', oninput: (e) => { ui.request = e.target.value; } })),
            h('div', { class: 'field' }, h('label', { for: 'ticket' }, 'Or take it from a ticket'), h('p', { class: 'hint' }, 'github:owner/repo#12, jira:KEY-1 or linear:ENG-1. The run comments on the ticket when it needs sign-off and when it ends.'),
              h('input', { type: 'text', id: 'ticket', value: ui.ticket || '', oninput: (e) => { ui.ticket = e.target.value; } })),
            line.params.map((p) => h('div', { class: 'field' },
              h('label', { for: `p-${p.name}` }, p.name, p.required && p.default === undefined ? h('span', { class: 'req' }, ' (required)') : null),
              p.description ? h('p', { class: 'hint' }, p.description) : null,
              h('input', { type: 'text', id: `p-${p.name}`, placeholder: p.default !== undefined ? `Default: ${p.default}` : '', value: ui.values[p.name] || '', oninput: (e) => { ui.values[p.name] = e.target.value; } }))),
            h('button', { class: 'primary', type: 'submit' }, 'Start'),
            ui.error ? h('p', { class: 'err', role: 'alert' }, ui.error) : null,
          )
        : h('section', { class: 'panel' }, h('h2', {}, 'Start a run'), h('p', { class: 'muted' }, 'You can see this line, but your role or group may not start runs of it.')),
    ),
  ]);
}

// ---------------------------------------------------------------- stats

async function statsPage(project) {
  const { stats } = await api('GET', `/projects/${encodeURIComponent(project)}/stats`);
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '');
  draw(JSON.stringify(stats), () => [
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Stats'), h('p', { class: 'meta' }, 'From the audit trail of every run you can see. Cost is what the harnesses reported.'))),
    h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('b', {}, stats.runs), h('span', {}, 'runs')),
      h('div', { class: 'tile' }, h('b', {}, stats.done), h('span', {}, 'finished')),
      h('div', { class: 'tile' }, h('b', {}, stats.failed), h('span', {}, 'failed or cancelled')),
      h('div', { class: 'tile' }, h('b', {}, stats.open), h('span', {}, 'open')),
      h('div', { class: 'tile' }, h('b', {}, money(stats.costUsd) || '$0.00'), h('span', {}, 'reported cost')),
    ),
    h('section', { class: 'panel' }, h('h2', {}, 'By line'), h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Line'), h('th', { class: 'num' }, 'Runs'), h('th', { class: 'num' }, 'Finished'), h('th', { class: 'num' }, 'Failed'), h('th', { class: 'num' }, 'Open'), h('th', { class: 'num' }, 'Typical time'), h('th', { class: 'num' }, 'Sent back'), h('th', { class: 'num' }, 'Cost'))),
      h('tbody', {}, stats.lines.map((l) => h('tr', {}, h('td', { class: 'mono' }, l.line), h('td', { class: 'num' }, l.runs), h('td', { class: 'num' }, l.done), h('td', { class: 'num' }, l.failed), h('td', { class: 'num' }, l.open), h('td', { class: 'num' }, l.done ? span(l.doneMs / l.done) : ''), h('td', { class: 'num' }, l.reworks), h('td', { class: 'num' }, money(l.costUsd))))),
    ))),
    h('section', { class: 'panel' }, h('h2', {}, 'By model'), stats.models.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Harness'), h('th', {}, 'Model'), h('th', { class: 'num' }, 'Calls'), h('th', { class: 'num' }, 'Failed'), h('th', { class: 'num' }, 'Time per call'), h('th', { class: 'num' }, 'Work sent back'), h('th', { class: 'num' }, 'Tokens in / out'), h('th', { class: 'num' }, 'Cost'))),
      h('tbody', {}, stats.models.map((m) => h('tr', {}, h('td', { class: 'mono' }, m.harness), h('td', { class: 'mono' }, m.model || ''), h('td', { class: 'num' }, m.calls), h('td', { class: 'num' }, m.failed), h('td', { class: 'num' }, m.calls > m.failed ? span(m.totalMs / (m.calls - m.failed)) : ''), h('td', { class: 'num' }, m.built ? `${m.sentBack} of ${m.built} (${pct(m.sentBack, m.built)})` : ''), h('td', { class: 'num' }, m.inputTokens || m.outputTokens ? `${count(m.inputTokens)} / ${count(m.outputTokens)}` : ''), h('td', { class: 'num' }, m.costed ? money(m.costUsd) : '')))),
    )) : h('p', { class: 'empty' }, 'No agent calls recorded yet.')),
  ]);
  again(show, 15000);
}

// ---------------------------------------------------------------- control

const usd = (n) => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${(n || 0).toFixed(2)}`);
const lasted = (iso) => {
  const m = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  if (m < 2880) return `${Math.floor(m / 60)} h${m % 60 && m < 600 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(m / 1440)} days`;
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** One small readout that follows the pointer or the focused mark. Text only. */
function tip(target, strong, rest) {
  let el = document.getElementById('tip');
  if (!el) { el = h('div', { id: 'tip', class: 'tip', role: 'tooltip', hidden: true }); document.body.append(el); }
  if (!target) { el.hidden = true; return; }
  el.replaceChildren(h('b', {}, strong), h('span', {}, rest));
  el.hidden = false;
  const box = target.getBoundingClientRect();
  const left = Math.min(window.innerWidth - el.offsetWidth - 8, Math.max(8, box.left + box.width / 2 - el.offsetWidth / 2));
  el.style.left = `${left + window.scrollX}px`;
  el.style.top = `${box.top + window.scrollY - el.offsetHeight - 6}px`;
}

/** A ratio against a limit: name, track, figure. The state is also said in words. */
function meterRow(name, value, limit, opts = {}) {
  const share = limit > 0 ? Math.min(1, value / limit) : 0;
  const state = opts.state || (value >= limit ? 'full' : '');
  const figure = opts.figure || `${value} of ${limit}`;
  return h('div', { class: 'mrow' },
    h('span', { class: 'mname' }, name),
    h('div', { class: `meter ${state}`, role: 'meter', 'aria-label': name, 'aria-valuemin': '0', 'aria-valuemax': String(limit), 'aria-valuenow': String(value), 'aria-valuetext': `${figure}${opts.word ? `, ${opts.word}` : ''}` },
      h('i', { style: { width: `${(share * 100).toFixed(1)}%` } })),
    h('span', { class: 'mfig' }, figure, opts.word ? h('em', {}, ` ${opts.word}`) : state === 'full' ? h('em', {}, ' full') : null),
  );
}

/** A clean number at or above the largest value, for the top of the scale. */
function niceTop(max) {
  if (!(max > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(max)));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * pow >= max) return step * pow;
  return 10 * pow;
}

function spendChart(budget, ui, key) {
  const days = budget.days;
  const most = Math.max(...days.map((d) => d.usd));
  if (!budget.cost_reported || !(most > 0)) {
    return h('p', { class: 'empty' }, 'No cost has been reported in the last 14 days. Only harnesses that report what a call cost are counted; Claude Code does.');
  }
  const limit = budget.daily_budget_usd;
  // The budget line is drawn when it is near enough to the spending to share a scale with it.
  const withLine = limit && limit <= most * 4;
  const top = niceTop(withLine ? Math.max(most, limit) : most);
  const label = (d) => new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const tick = (v) => (top >= 10 ? `$${v.toFixed(0)}` : top >= 1 ? `$${v.toFixed(1)}` : `$${v.toFixed(2)}`);
  const open = ui[key];
  return h('figure', { class: 'chart' },
    h('figcaption', {}, 'Spending per day, last 14 days', limit && !withLine ? h('span', { class: 'muted' }, ` · the daily budget of ${usd(limit)} is far above this scale`) : null),
    h('div', { class: 'plot' },
      h('div', { class: 'yaxis', 'aria-hidden': 'true' }, [top, top / 2, 0].map((v) => h('span', {}, tick(v)))),
      h('div', { class: 'area' },
        [1, 0.5, 0].map((f) => h('div', { class: 'grid', style: { bottom: `${f * 100}%` } })),
        withLine ? h('div', { class: limit / top > 0.85 ? 'ref under' : 'ref', style: { bottom: `${(limit / top) * 100}%` } }, h('span', {}, `Daily budget ${usd(limit)}`)) : null,
        h('div', { class: 'bars' }, days.map((d, i) => {
          const last = i === days.length - 1;
          const text = `${label(d)}${last ? ' (today)' : ''}`;
          return h('button', {
            class: d.usd > 0 ? 'slot some' : 'slot', type: 'button', 'aria-label': `${text}: ${usd(d.usd)}`,
            onpointerenter: (e) => tip(e.currentTarget, usd(d.usd), text), onpointerleave: () => tip(null),
            onfocus: (e) => tip(e.currentTarget, usd(d.usd), text), onblur: () => tip(null),
          },
            last && d.usd > 0 ? h('span', { class: 'cap', style: { bottom: `${(d.usd / top) * 100}%` } }, usd(d.usd)) : null,
            h('i', { style: { height: `${(d.usd / top) * 100}%` } }));
        })),
      ),
      h('div', { class: 'xaxis', 'aria-hidden': 'true' }, h('span', {}, label(days[0])), h('span', {}, label(days[Math.floor(days.length / 2)])), h('span', {}, 'Today')),
    ),
    h('button', { class: 'link small', 'aria-expanded': String(!!open), onclick: () => { ui[key] = !open; state.drawn = ''; show(); } }, open ? 'Hide the table' : 'Show as a table'),
    open ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', { class: 'num' }, 'Reported cost'))),
      h('tbody', {}, days.slice().reverse().map((d) => h('tr', {}, h('td', {}, label(d)), h('td', { class: 'num' }, usd(d.usd)))))) ) : null,
  );
}

const ATTENTION = {
  interrupted: 'Interrupted', problem: 'Action failed', failed: 'Failed', waiting: 'Waiting long', quiet: 'Gone quiet', queued: 'Queued long',
  'sent-back': 'Sent back often', 'run-budget': 'Run budget', 'day-budget': 'Daily budget', 'not-merged': 'Not merged',
};
const NEEDS = { 'sign-off': 'Needs sign-off', answer: 'Needs an answer', session: 'Waiting for its session', interrupted: 'Interrupted' };

async function controlPage() {
  const ui = state.ui;
  const c = await api('GET', '/control');
  const many = c.projects.length > 1;
  const t = c.totals;
  const runLink = (r) => h('a', { class: 'title', href: link(r.project, 'runs', r.id) }, r.request || r.id);
  const inProject = (r) => (many ? h('span', {}, r.project) : null);
  const snapshot = JSON.stringify([c.totals, c.attention, c.projects, c.activity, ui, Math.floor(Date.now() / 60000)]);
  draw(snapshot, () => [
    h('div', { class: 'head' }, h('div', {},
      h('h1', {}, 'Control'),
      h('p', { class: 'meta' }, h('span', {}, many ? `${c.projects.length} projects on this server` : `Project ${c.projects[0] ? c.projects[0].name : ''}`), h('span', {}, 'Shows what you are allowed to see'), h('span', {}, 'Updates by itself')))),

    h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('b', {}, t.working), h('span', {}, 'being worked on')),
      h('div', { class: 'tile' }, h('b', {}, t.queued), h('span', {}, 'in the queue')),
      h('div', { class: 'tile' }, h('b', {}, t.needs_person), h('span', {}, 'waiting for a person')),
      h('div', { class: `tile ${t.attention ? 'flag' : ''}` }, h('b', {}, t.attention), h('span', {}, 'needing attention')),
      h('div', { class: 'tile' }, h('b', {}, t.cost_reported || t.daily_budget_usd ? usd(t.spent_today_usd) : '–'), h('span', {}, t.daily_budget_usd ? `spent today, of ${usd(t.daily_budget_usd)}` : 'spent today')),
    ),

    h('section', { class: `panel next ${c.attention.some((x) => x.severity === 'stop') ? 'stop' : c.attention.length ? '' : 'go'}` },
      h('h2', {}, 'Needs attention'),
      c.attention.length
        ? h('ul', { class: 'rows' }, c.attention.map((x) => h('li', {},
            h('div', { class: 'main' },
              x.run ? runLink(x.run) : h('b', { class: 'title' }, x.project),
              h('p', { class: 'why' }, x.text)),
            h('div', { class: 'side' }, h('span', { class: `pill ${x.severity}` }, ATTENTION[x.kind] || x.kind)),
            h('p', { class: 'sub' }, x.run ? [inProject(x.run), h('span', {}, x.run.line), h('span', {}, x.run.created_by)] : null, x.kind === 'day-budget' ? null : when(x.since)))))
        : h('p', { class: 'empty' }, 'Nothing needs attention. Runs that fail, stall, wait too long or near a budget are listed here.')),

    c.projects.map((p) => h('section', { class: 'project' },
      h('div', { class: 'phead' }, h('h2', {}, many ? `Project ${p.name}` : 'Capacity and work'), h('a', { href: link(p.name, 'board') }, 'Open its run board')),
      h('div', { class: 'cols' },
        h('div', {},
          h('section', { class: 'panel' }, h('h2', {}, 'Places in use'),
            h('div', { class: 'meters' },
              p.capacity.places.map((x) => meterRow(x.name, x.working, x.limit)),
              p.capacity.per_line.map((x) => meterRow(`Lines matching ${x.pattern}`, x.working, x.limit)),
              p.capacity.per_person ? (p.capacity.per_person.people.length ? p.capacity.per_person.people : [{ person: 'Each person', working: 0 }]).slice(0, 5).map((x) => meterRow(x.person, x.working, p.capacity.per_person.limit)) : null),
            h('p', { class: 'muted small' }, 'A run waits when its kind of place, its line or its person is full. Limits are set in the project\'s config.')),
          h('section', { class: 'panel' }, h('h2', {}, 'Budget'),
            p.budget.daily_budget_usd
              ? (() => {
                  const share = p.budget.today_usd / p.budget.daily_budget_usd;
                  const st = share >= 1 ? 'over' : share * 100 >= c.settings.budget_percent ? 'near' : '';
                  return [
                    h('div', { class: 'meters' }, meterRow('Today', p.budget.today_usd, p.budget.daily_budget_usd, {
                      state: st, figure: `${usd(p.budget.today_usd)} of ${usd(p.budget.daily_budget_usd)}`, word: st === 'over' ? 'reached' : `${Math.round(share * 100)}% used`,
                    })),
                    st === 'over' ? h('p', { class: 'small' }, h('b', {}, 'Today\'s budget is reached.'), ' No more agent work starts in this project today.') : null,
                  ];
                })()
              : h('p', {}, h('b', {}, p.budget.cost_reported ? usd(p.budget.today_usd) : 'Nothing'), ' reported today. No daily budget is set.'),
            p.budget.run_budget_usd ? h('p', { class: 'muted small' }, `Each run may cost up to ${usd(p.budget.run_budget_usd)}.`) : null,
            p.budget.partial ? h('p', { class: 'muted small' }, 'Runs you may not see are left out of these figures.') : null,
            spendChart(p.budget, ui, `table:${p.name}`)),
        ),
        h('div', {},
          h('section', { class: 'panel' }, h('h2', {}, 'Being worked on', h('span', { class: 'count' }, p.working.length + p.hidden.working)),
            p.working.length
              ? h('ul', { class: 'rows' }, p.working.map((r) => h('li', {},
                  h('div', { class: 'main' }, runLink(r)),
                  h('div', { class: 'side' }, h('span', { class: 'pill work' }, `${lasted(r.since)}`)),
                  h('p', { class: 'sub' },
                    h('span', {}, r.line, r.station ? ` at ${r.station}` : ''),
                    r.step ? h('span', {}, `step ${Math.min(r.step.done + 1, r.step.of)} of ${r.step.of}`) : null,
                    r.by ? h('span', {}, r.by) : null,
                    r.attempt > 1 ? h('span', {}, `attempt ${r.attempt}`) : null,
                    h('span', {}, r.created_by),
                    r.cost_usd ? h('span', {}, money(r.cost_usd)) : null),
                  r.last ? h('p', { class: 'sub latest' }, `Latest: ${r.last.text} · `, when(r.last.ts)) : null)))
              : h('p', { class: 'empty' }, 'Nothing is being worked on.'),
            p.hidden.working ? h('p', { class: 'muted small' }, `And ${plural(p.hidden.working, 'run', 'runs')} you may not see.`) : null),
          h('section', { class: 'panel' }, h('h2', {}, 'Queue', h('span', { class: 'count' }, p.queue.length + p.hidden.queued)),
            p.queue.length
              ? h('ol', { class: 'rows' }, p.queue.map((r) => h('li', {},
                  h('div', { class: 'main' }, h('span', { class: 'pos' }, `${r.position}.`), runLink(r)),
                  h('div', { class: 'side' }, r.may_prioritise
                    ? h('label', { class: 'inline' }, h('span', { class: 'sr' }, `Priority of ${r.request}`), h('select', { id: `prio-${r.id}`, onchange: (e) => act(r.project, r, 'priority', { priority: e.target.value }, `Priority set to ${e.target.value}.`) },
                        ['high', 'normal', 'low'].map((x) => h('option', { value: x, selected: x === r.priority }, x))))
                    : h('span', { class: `pill ${r.priority === 'high' ? 'wait' : ''}` }, `${r.priority} priority`)),
                  h('p', { class: 'sub' }, h('span', {}, r.line), h('span', {}, r.created_by), h('span', {}, `waiting ${lasted(r.since)}`)),
                  r.why ? h('p', { class: 'sub latest' }, `Waiting because ${r.why}.`) : null)))
              : h('p', { class: 'empty' }, 'No run is waiting its turn.'),
            p.hidden.queued ? h('p', { class: 'muted small' }, `And ${plural(p.hidden.queued, 'run', 'runs')} you may not see.`) : null),
          h('section', { class: 'panel' }, h('h2', {}, 'Waiting for a person', h('span', { class: 'count' }, p.needs.length)),
            p.needs.length
              ? h('ul', { class: 'rows' }, p.needs.map((r) => h('li', {},
                  h('div', { class: 'main' }, runLink(r)),
                  h('div', { class: 'side' }, h('span', { class: `pill ${r.kind === 'interrupted' ? 'stop' : 'wait'}` }, NEEDS[r.kind] || r.kind)),
                  h('p', { class: 'sub' }, h('span', {}, r.line, r.station ? ` at ${r.station}` : ''), h('span', {}, r.created_by), h('span', {}, `for ${lasted(r.since)}`),
                    r.may_decide ? h('span', { class: 'you' }, r.kind === 'answer' ? 'You can answer' : 'You can decide') : null))))
              : h('p', { class: 'empty' }, 'Nothing is waiting on anyone.')),
        ),
      ),
    )),

    h('section', { class: 'panel' }, h('h2', {}, 'Latest activity'),
      c.activity.length
        ? h('ul', { class: 'feed' }, c.activity.slice(0, 15).map((e) => h('li', {},
            h('time', { datetime: e.ts, title: new Date(e.ts).toLocaleString() }, new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
            h('div', {},
              h('span', {}, e.text),
              h('a', { class: 'of', href: link(e.project, 'runs', e.run) }, many ? `${e.project} · ` : '', e.request || e.run)))))
        : h('p', { class: 'empty' }, 'Nothing has happened yet.')),
  ]);
  again(show, 5000);
}

// ---------------------------------------------------------------- start

async function start() {
  try {
    state.auth = (await (await fetch('/api/hello')).json()).auth;
    if (state.auth === 'tokens' && !state.token) return signIn();
    state.me = await api('GET', '/me');
  } catch (e) {
    if (e.status === 401 || e.status === 403) return signIn(e.status === 403 ? e.message : undefined);
    main.replaceChildren(h('div', { class: 'panel next stop' }, h('h2', {}, 'Cannot reach the server'), h('p', {}, e.message)));
    return;
  }
  state.drawn = '';
  show();
}

window.addEventListener('hashchange', () => { tip(null); main.focus({ preventScroll: true }); window.scrollTo(0, 0); show(); });
start();
