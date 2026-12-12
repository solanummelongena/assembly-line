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
  return { project, section: parts[1] || 'board', rest: parts.slice(2) };
}
const link = (project, ...parts) => `#/${[project, ...parts].map(encodeURIComponent).join('/')}`;

function chrome(at) {
  const select = document.getElementById('project');
  select.replaceChildren(...state.me.projects.map((p) => h('option', { value: p, selected: p === at.project }, p)));
  select.onchange = () => { localStorage.setItem('asm.project', select.value); location.hash = link(select.value, 'board'); };
  const tab = (name, label) => h('a', { href: link(at.project, name), 'aria-current': (at.section === name || (name === 'board' && at.section === 'runs')) ? 'page' : undefined }, label);
  document.getElementById('nav').replaceChildren(tab('board', 'Runs'), tab('lines', 'Lines'), tab('stats', 'Stats'));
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
  main.replaceChildren(...[build()].flat().filter((n) => n !== null && n !== undefined && n !== false));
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
    if (at.section === 'runs' && at.rest[0]) await runPage(at.project, at.rest[0]);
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

window.addEventListener('hashchange', () => { main.focus({ preventScroll: true }); window.scrollTo(0, 0); show(); });
start();
