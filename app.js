// The Helm panel, bare-bones: sign in, then one chat with Helm. What you send goes to Helm;
// what Helm or a teammate sends you shows up in the same thread.
const sb = window.supabase.createClient(window.HELM.url, window.HELM.key);
const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

const state = {
  view: 'loading',          // loading | signin | code | noteam | main
  email: '', busy: false,
  me: null, team: null, people: new Map(), asks: [], items: [], reactions: [],
  drafts: {},               // text typed into any field, by key, so a refresh never loses it
  attached: [],             // files chosen for the next message: { path, name, type } once uploaded
  urls: new Map(),          // short-lived links for showing attachments, by storage path
  lastData: '',
  fresh: new Map(),         // messages that arrived while you were looking, and when: they animate in
};

// ---------------------------------------------------------------- small helpers

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'key') el.dataset.key = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

let toastTimer;
function toast(message, bad = false) {
  toastEl.textContent = message;
  toastEl.className = bad ? 'bad' : '';
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, bad ? 6000 : 2500);
}

// Runs a hub call; shows the hub's own words when it refuses.
async function call(promise) {
  const { data, error } = await promise;
  if (error) throw new Error(error.message || 'Helm could not do that');
  return data;
}

async function act(fn) {
  if (state.busy) return;
  state.busy = true; render();
  try { await fn(); } catch (err) { toast(err.message, true); }
  state.busy = false; render();
}

const draft = (key) => state.drafts[key] || '';
function field(tag, key, props = {}) {
  return h(tag, { key, value: draft(key), oninput: (e) => { state.drafts[key] = e.target.value; }, ...props });
}

// ---------------------------------------------------------------- loading

async function enter(session) {
  if (!session) { stopLive(); state.view = state.view === 'code' ? 'code' : 'signin'; return render(); }
  const uid = session.user.id;
  let me = (await call(sb.from('people').select('*').eq('id', uid)))[0];
  if (!me) {
    // Invited people land in their team the first time they sign in.
    const joined = await sb.rpc('join_team');
    if (!joined.error) me = (await call(sb.from('people').select('*').eq('id', uid)))[0];
  }
  if (!me) { state.view = 'noteam'; return render(); }
  state.me = me;
  state.view = 'main';
  await refresh(true);
  startLive();
}

async function refresh(force = false) {
  if (state.view !== 'main') return;
  const [asks, items, people, team, reactions] = await Promise.all([
    call(sb.from('asks').select('*').order('created_at', { ascending: false }).limit(100)),
    call(sb.from('items').select('*').order('created_at', { ascending: false }).limit(100)),
    call(sb.from('people').select('id,name,handle,role,avatar')),
    call(sb.from('teams').select('name,worker_seen_at')),
    call(sb.from('reactions').select('*').order('created_at')),
  ]);
  const data = JSON.stringify([asks, items, people, team, reactions]);
  if (!force && data === state.lastData) return;
  const grew = asks.length + items.length !== state.asks.length + state.items.length;
  if (state.lastData) {
    const had = new Set([...state.items, ...state.asks].map((i) => i.id));
    // Your own message already came in as its stand-in when you sent it; the real one replaces it quietly.
    const sending = state.asks.some((a) => String(a.id).startsWith('local-'));
    for (const i of [...items, ...(sending ? [] : asks)]) if (!had.has(i.id)) state.fresh.set(i.id, Date.now());
  }
  state.lastData = data;
  for (const r of reactions) r.kind = OLD_MARKS[r.kind] || r.kind;
  Object.assign(state, { asks, items, reactions, team: team[0] || null, people: new Map(people.map((p) => [p.id, p])) });
  state.me = state.people.get(state.me.id) ? { ...state.me, avatar: state.people.get(state.me.id).avatar } : state.me;
  render();
  if (grew || force) toBottom();
}

let channel, timer, queued;
const soon = () => { clearTimeout(queued); queued = setTimeout(() => refresh().catch(() => {}), 150); };
function startLive() {
  stopLive();
  channel = sb.channel('mine')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'items', filter: `to_person=eq.${state.me.id}` }, soon)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'asks', filter: `person=eq.${state.me.id}` }, soon)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'reactions' }, soon)
    .subscribe();
  // Covers a dropped connection, and keeps the worker's last-seen time fresh.
  timer = setInterval(() => refresh().catch(() => {}), 15000);
}
function stopLive() {
  if (channel) sb.removeChannel(channel);
  clearInterval(timer);
  channel = null;
}

// ---------------------------------------------------------------- screens

function signinView() {
  const send = () => act(async () => {
    const email = draft('email').trim();
    if (!email) throw new Error('Type your email first');
    await call(sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true } }));
    state.email = email; state.view = 'code';
  });
  const google = () => act(async () => {
    await call(sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname + location.search } }));
  });
  return [
    h('img', { class: 'logo big', src: 'brand/lockup.svg', alt: 'Helm' }),
    h('p', { class: 'quiet' }, 'Sign in once on this computer and you stay signed in.'),
    h('button', { class: 'primary', disabled: state.busy, onclick: google }, 'Continue with Google'),
    // The emailed code needs the hub to have its own email sender; only the test hub has one so far.
    window.HELM.local ? h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); live.send(); } },
      h('p', { class: 'quiet small' }, 'Or get a six-digit code by email.'),
      field('input', 'email', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', 'aria-label': 'Email' }),
      h('button', { disabled: state.busy }, state.busy ? 'Sending…' : 'Email me a code')) : null,
  ];
}

function codeView() {
  const check = () => act(async () => {
    const token = draft('code').replace(/\D/g, '');
    if (token.length < 6) throw new Error('Type the six-digit code from the email');
    await call(sb.auth.verifyOtp({ email: state.email, token, type: 'email' }));
    state.drafts.code = '';
  });
  return [
    h('h1', {}, 'Check your email'),
    h('p', { class: 'quiet' }, `We sent a code to ${state.email}.`),
    h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); check(); } },
      field('input', 'code', { type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '123456', 'aria-label': 'Sign-in code' }),
      h('button', { class: 'primary', disabled: state.busy }, state.busy ? 'Checking…' : 'Sign in')),
    h('button', { class: 'plain', onclick: () => { state.view = 'signin'; render(); } }, 'Use a different email'),
  ];
}

function noTeamView() {
  const create = () => act(async () => {
    await call(sb.rpc('create_team', { team_name: draft('team'), my_name: draft('name'), my_about: draft('about') }));
    await enter((await sb.auth.getSession()).data.session);
  });
  return [
    h('h1', {}, 'Start a team'),
    h('p', { class: 'quiet' }, 'This email has no invite waiting. If someone was going to invite you, ask them to do it and sign in again. Otherwise start your own team.'),
    h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); create(); } },
      h('label', {}, 'Team name', field('input', 'team', { type: 'text', placeholder: 'The De Santis family' })),
      h('label', {}, 'Your name', field('input', 'name', { type: 'text', placeholder: 'Emilio' })),
      h('label', {}, 'What you do, in a few words', field('input', 'about', { type: 'text', placeholder: 'builds the apps' })),
      h('button', { class: 'primary', disabled: state.busy }, 'Create team')),
    h('button', { class: 'plain', onclick: () => sb.auth.signOut() }, 'Sign out'),
  ];
}

// A short-lived link to an attachment. The first call starts fetching it and redraws when it arrives.
function linkFor(key) {
  if (state.urls.has(key)) return state.urls.get(key);
  state.urls.set(key, null);
  sb.storage.from('attachments').createSignedUrl(key, 3600).then(({ data }) => { if (data?.signedUrl) { state.urls.set(key, data.signedUrl); render(); } });
  return null;
}

function attachmentsOf(m) {
  if (!m.attachments?.length) return null;
  return h('div', { class: 'files' }, m.attachments.map((a) => {
    const url = linkFor(a.path);
    if (!url) return h('span', { class: 'file' }, a.name);
    return (a.type || '').startsWith('image/')
      ? h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { class: 'pic', src: url, alt: a.name, loading: 'lazy' }))
      : h('a', { class: 'file', href: url, target: '_blank', rel: 'noopener' }, a.name);
  }));
}

// Pictures of people are downloaded once and kept, so they never flicker back to a letter or stop
// working when a link runs out.
const faces = new Map();
function faceFor(key) {
  if (faces.has(key)) return faces.get(key);
  faces.set(key, null);
  const load = (triesLeft) => sb.storage.from('attachments').download(key).then(({ data }) => {
    if (data) { faces.set(key, URL.createObjectURL(data)); render(); }
    else if (triesLeft) setTimeout(() => load(triesLeft - 1), 3000);
    else faces.delete(key);   // try again the next time it is drawn
  });
  load(3);
  return null;
}

// A member's picture: the one they chose, or a coloured circle with their initial. Helm's is the wheel.
function face(person, size = 22) {
  const style = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.5)}px`;
  if (!person) return h('img', { class: 'avatar', src: 'brand/mark.svg', alt: 'Helm', style });
  const url = person.avatar ? faceFor(person.avatar) : null;
  if (url) return h('img', { class: 'avatar', src: url, alt: person.name, style });
  let hue = 0; for (const ch of person.name || '?') hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return h('span', { class: 'avatar initial', style: `${style};background:hsl(${hue} 45% 42%)`, 'aria-label': person.name }, (person.name || '?').slice(0, 1).toUpperCase());
}

// A picture of a member opens their profile.
function avatar(person, size = 22, opens = true) {
  const el = face(person, size);
  if (!person || !opens) return el;
  return h('button', { type: 'button', class: 'plain facebtn', 'aria-label': `${person.name}'s profile`, onclick: (e) => { e.stopPropagation(); openProfile(person.id); } }, el);
}

async function openProfile(id) {
  const person = state.people.get(id);
  if (!person) return;
  state.profile = { id, role: '', state: '', preferences: '' };
  render();
  const { data } = await sb.from('files').select('content').eq('path', `members/${person.handle}.md`);
  const text = data?.[0]?.content || '';
  const part = (title) => (text.split(`## ${title}\n`)[1] || '').split('\n## ')[0].trim();
  if (state.profile?.id === id) { state.profile = { id, role: part('Role'), state: part('State'), preferences: part('Preferences') }; render(); }
}

// One member: their picture, their role and their state, as Helm keeps them.
function profileView() {
  const person = state.people.get(state.profile.id);
  return [
    h('header', { class: 'profilebar' }, h('button', { class: 'plain back', 'aria-label': 'Back to the chat', onclick: () => { state.profile = null; render(); toBottom(); } }, '‹ Back')),
    h('section', { class: 'profile' },
      h('div', { class: 'profilehead' }, face(person, 132), h('h1', {}, person.name)),
      h('h2', {}, 'Role'), h('p', {}, state.profile.role || ' '),
      h('h2', {}, 'State'), h('p', {}, state.profile.state || ' '),
      h('h2', {}, 'Preferences'), h('p', {}, state.profile.preferences || ' ')),
  ];
}

// The marks a member can leave under Helm's messages, in the order the buttons show. Today just a thumbs up.
// To add one: an entry here, its icon in ICONS, the same in ios/App/Views.swift (MarkKind), and its kind in the
// database's react() and helm_react().
const MARKS = [{ kind: 'thumbs-up', label: 'Thumbs up' }];
const MARK_LABELS = { ...Object.fromEntries(MARKS.map((k) => [k.kind, k.label])), sent: 'Sent to' };
// Marks left before the thumbs up (seen, on it, heart) show as a thumbs up.
const OLD_MARKS = { seen: 'thumbs-up', 'on-it': 'thumbs-up', heart: 'thumbs-up' };
const ICONS = {
  'thumbs-up': '<path d="M7 10v11"/><path d="M15 5.9 14 10h5.8a2 2 0 0 1 1.9 2.5l-2.3 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.8a2 2 0 0 0 1.8-1.1L12 2a3.1 3.1 0 0 1 3 3.9Z"/>',
  sent: '<path d="M20 6 9 17l-5-5"/>',
};
function icon(kind, size = 16) {
  const el = h('span', { class: `icon ${kind}`, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[kind]}</svg>`;
  return el;
}

// Under something you sent: who gave it a thumbs up, and who Helm sent it on to.
function marksFor(ask) {
  const marks = state.reactions.filter((r) => r.ask === ask.id || r.about_ask === ask.id);
  if (!marks.length) return null;
  // One group per mark: the symbol, then the pictures of everyone who left it, each once.
  // Sent is Helm's own: a check mark, then the pictures of the people it went to.
  return h('div', { class: 'marks' }, ['sent', ...MARKS.map((k) => k.kind)].map((kind) => {
    const ids = [...new Set(marks.filter((r) => r.kind === kind).map((r) => (kind === 'sent' ? r.to_person : r.person)))];
    const who = ids.map((id) => state.people.get(id) || null);
    if (!who.length) return null;
    const label = `${MARK_LABELS[kind]}: ${who.map((p) => (p ? p.name : 'Helm')).join(', ')}`;
    return h('span', { class: `mark ${kind}`, title: label, role: 'img', 'aria-label': label }, icon(kind, 14), h('span', { class: 'faces' }, who.map((p) => avatar(p, 20))));
  }));
}

async function react(item_id, kind) {
  try { await call(sb.rpc('react', { item_id, kind })); } catch (e) {
    // Until the thumbs-up database change is applied, the hub only knows the old kinds; on-it shows as a thumbs up.
    if (kind === 'thumbs-up' && /kind must be/.test(e.message)) await call(sb.rpc('react', { item_id, kind: 'on-it' })); else throw e;
  }
}

// ---------------------------------------------------------------- Markdown in messages
// Messages are shown as Markdown: bold, italics, code, links, lists, headings, quotes, line breaks.
// It builds page elements and sets only their text, never HTML, so a message can not put HTML or
// script on the page. Links open in a new tab and only web and email links are made.

const MD_INLINE = new RegExp([
  /\\([\\`*_{}\[\]()#+\-.!~>|])/,                                  // 1 an escaped mark
  /(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/,                           // 2,3 code
  /\*\*(?=\S)([\s\S]*?\S)\*\*/,                                    // 4 bold
  /(?<![\w])__(?=\S)([\s\S]*?\S)__(?!\w)/,                         // 5 bold
  /~~(?=\S)([\s\S]*?\S)~~/,                                        // 6 struck out
  /\*(?=[^\s*])([^*]*?[^\s*])\*/,                                  // 7 italics
  /(?<![\w])_(?=[^\s_])([^_]*?[^\s_])_(?![\w])/,                   // 8 italics
  /\[([^\]\n]+)\]\(\s*<?([^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\s*\)/, // 9,10 a link
  /<((?:https?:\/\/|mailto:)[^\s<>]+)>/,                           // 11 a link in angle brackets
  /\b((?:https?:\/\/|www\.)[^\s<]*[^\s<.,:;!?'")\]*_~])/,          // 12 a bare web address
].map((r) => r.source).join('|'));

function mdLink(url, kids) {
  let href = url.startsWith('www.') ? `https://${url}` : url;
  if (!/^(https?:\/\/|mailto:)/i.test(href)) return null;
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, kids);
}

function mdInline(text) {
  const out = [];
  while (text) {
    const m = MD_INLINE.exec(text);
    if (!m) { out.push(text); break; }
    if (m.index) out.push(text.slice(0, m.index));
    const g = m.slice(1);
    let node;
    if (g[0] != null) node = g[0];
    else if (g[2] != null) node = h('code', {}, g[2].length > 2 && g[2].startsWith(' ') && g[2].endsWith(' ') ? g[2].slice(1, -1) : g[2]);
    else if (g[3] != null || g[4] != null) node = h('strong', {}, mdInline(g[3] ?? g[4]));
    else if (g[5] != null) node = h('s', {}, mdInline(g[5]));
    else if (g[6] != null || g[7] != null) node = h('em', {}, mdInline(g[6] ?? g[7]));
    else if (g[8] != null) node = mdLink(g[9], mdInline(g[8])) || m[0];
    else if (g[10] != null) node = mdLink(g[10], g[10]) || m[0];
    else node = mdLink(g[11], g[11]) || m[0];
    out.push(node);
    text = text.slice(m.index + m[0].length);
  }
  return out;
}

// Lines of text, with breaks kept as they were typed.
function mdLines(lines) {
  return lines.flatMap((line, i) => [i ? h('br') : null, ...mdInline(line.trim())]);
}

const MD_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])\s+(.*)$/;
const MD_BREAK = /^ {0,3}(```|~~~|#{1,6}\s|>|([-*_])(\s*\2){2,}\s*$)/;

function mdBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^ {0,3}(```+|~~~+)\s*([\w+#.-]*)/))) {           // a block of code
      const fence = m[1], code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) code.push(lines[i]);
      i++;
      out.push(h('pre', {}, h('code', {}, code.join('\n'))));
    } else if ((m = line.match(/^ {0,3}(#{1,6})\s+(.*?)(\s+#+)?\s*$/))) {  // a heading
      out.push(h(`h${Math.min(m[1].length + 2, 6)}`, { class: 'mdh' }, mdInline(m[2]))); i++;
    } else if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {              // a line across
      out.push(h('hr')); i++;
    } else if (/^ {0,3}>/.test(line)) {                                     // a quote
      const quoted = [];
      for (; i < lines.length && /^ {0,3}>/.test(lines[i]); i++) quoted.push(lines[i].replace(/^ {0,3}> ?/, ''));
      out.push(h('blockquote', {}, mdBlocks(quoted)));
    } else if ((m = line.match(MD_ITEM))) {                                  // a list
      const ordered = /\d/.test(m[2]);
      const list = h(ordered ? 'ol' : 'ul');
      if (ordered && parseInt(m[2], 10) !== 1) list.start = parseInt(m[2], 10);
      let loose = false;
      while (i < lines.length) {
        const im = lines[i].match(MD_ITEM);
        if (!im || /\d/.test(im[2]) !== ordered) break;
        const indent = im[1].length + im[2].length + 1;
        const body = [im[3]];
        for (i++; i < lines.length; i++) {
          const next = lines[i];
          if (!next.trim()) {
            const after = lines[i + 1];
            if (after != null && (/^\s{2,}\S/.test(after))) { body.push(''); continue; }
            const am = after?.match(MD_ITEM);
            if (am && /\d/.test(am[2]) === ordered) loose = true;
            break;
          }
          if (/^\s{2,}\S/.test(next)) { body.push(next.replace(new RegExp(`^ {0,${Math.max(indent, 2)}}`), '')); continue; }
          if (MD_ITEM.test(next) || MD_BREAK.test(next)) break;
          body.push(next.trim());                                            // a line carried on
        }
        const kids = mdBlocks(body);
        // A short item shows its text without paragraph spacing.
        if (kids[0]?.tagName === 'P') kids.splice(0, 1, ...kids[0].childNodes);
        list.append(h('li', {}, kids));
        while (i < lines.length && !lines[i].trim()) i++;
      }
      if (loose) list.classList.add('loose');
      out.push(list);
    } else {                                                                 // a paragraph
      const para = [];
      for (; i < lines.length && lines[i].trim() && !MD_ITEM.test(lines[i]) && !MD_BREAK.test(lines[i]); i++) para.push(lines[i]);
      if (!para.length) para.push(lines[i++]);
      out.push(h('p', {}, mdLines(para)));
    }
  }
  return out;
}

function markdown(text) {
  return h('div', { class: 'md' }, mdBlocks(String(text).replace(/\r\n?/g, '\n').split('\n')));
}

// A message that arrives while you are looking rises in from its own side, as in iMessage. Redraws
// keep it going from where it was, so it plays once; the history already on the page stays still.
const ARRIVE_MS = 280;
function arriving(m) {
  const age = state.fresh.has(m.id) ? Date.now() - state.fresh.get(m.id) : null;
  return age != null && age < ARRIVE_MS ? { class: ' arrive', style: `animation-delay:-${age}ms` } : { class: '', style: null };
}

function bubble(m) {
  const arrive = arriving(m);
  if (m.mine) {
    const seen = state.team?.worker_seen_at;
    const workerOn = seen && Date.now() - new Date(seen).getTime() < 60_000;
    const status = m.state === 'settled' ? null : workerOn ? 'Helm is on it…' : "Waiting for Helm's computer…";
    return h('div', { class: `msg mine${arrive.class}`, style: arrive.style }, attachmentsOf(m), m.text ? h('div', { class: 'bubble' }, markdown(m.text)) : null, marksFor(m), status ? h('div', { class: 'meta' }, h('span', { class: `dot${workerOn ? '' : ' off'}` }), status) : null);
  }
  const person = m.from_person ? state.people.get(m.from_person) : null;
  const who = person ? person.name : 'Helm';
  const forClaude = m.kind === 'open-in-claude';
  const prompt = m.context ? `${m.text}\n\n${m.context}` : m.text;
  return h('div', { class: `msg${person ? '' : ' helm'}${arrive.class}`, style: arrive.style },
    // Every message that comes in is its own thing: who it is from, and when.
    h('div', { class: 'who' }, avatar(person, 22), h('span', {}, forClaude ? 'Helm, for your own Claude' : who),
      h('span', { class: 'when' }, new Date(m.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))),
    attachmentsOf(m),
    m.text ? h('div', { class: 'bubble' }, markdown(m.text), m.context ? h('div', { class: 'context' }, m.context) : null) : null,
    h('div', { class: 'meta' },
      forClaude ? h('button', { class: 'plain', onclick: () => navigator.clipboard.writeText(prompt).then(() => toast('Copied. Paste it into Claude.'), () => toast('Could not copy', true)) }, 'Copy') : null,
      // One tap for a thumbs up.
      MARKS.map(({ kind, label }) => {
        const on = state.reactions.some((r) => r.item === m.id && r.person === state.me.id && r.kind === kind);
        return h('button', { class: `tap${on ? ' on' : ''}`, 'aria-pressed': String(on), 'aria-label': label, title: label, disabled: on,
          onclick: () => act(async () => { await react(m.id, kind); await refresh(true); }) }, icon(kind, 17));
      })));
}

const live = {};   // the newest send and attach, for the message box, which is kept across redraws

function mainView() {
  const { me } = state;
  if (state.profile && state.people.get(state.profile.id)) return profileView();
  const thread = [...state.asks.map((a) => ({ ...a, mine: true })), ...state.items]
    .sort((x, y) => new Date(x.created_at) - new Date(y.created_at));

  const uploading = state.attached.some((a) => !a.path);
  const send = () => act(async () => {
    const body = draft('say').trim();
    const attachments = state.attached.filter((a) => a.path).map(({ path, name, type }) => ({ path, name, type }));
    if (uploading) throw new Error('Still uploading. Try again in a moment.');
    if (!body && !attachments.length) return;
    // Show it in the chat at once, so sending feels instant. It is swapped for the real one when the hub has it.
    const local = { id: `local-${crypto.randomUUID()}`, person: me.id, text: body, attachments, state: 'routing', created_at: new Date().toISOString() };
    state.asks = [local, ...state.asks]; state.lastData = ''; state.fresh.set(local.id, Date.now());
    state.drafts.say = ''; state.attached = [];
    // On a phone, put the keyboard away so the answer is not hidden behind it.
    if (matchMedia('(pointer: coarse)').matches) document.activeElement?.blur();
    render(); toBottom();
    try {
      await call(sb.rpc('ask', { body, attachments }));
    } catch (err) {
      state.asks = state.asks.filter((a) => a.id !== local.id);
      state.drafts.say = body;   // give the words back so nothing typed is lost
      throw new Error(`That did not send. ${err.message}`);
    }
    await refresh(true);
  });

  const attach = async (picked) => {
    for (const file of picked) {
      if (file.size > 20 * 1024 * 1024) { toast(`${file.name} is over 20 MB`, true); continue; }
      const entry = { name: file.name, type: file.type || 'application/octet-stream', path: null };
      state.attached.push(entry); render();
      const key = `${me.team_id}/${crypto.randomUUID()}-${file.name.replace(/[^\w.\-]+/g, '_')}`;
      const { error } = await sb.storage.from('attachments').upload(key, file, { contentType: entry.type });
      if (error) { state.attached = state.attached.filter((a) => a !== entry); toast(`Could not upload ${file.name}`, true); }
      else entry.path = key;
      render();
    }
  };
  live.send = send; live.attach = attach;

  return [
    h('header', { class: 'bar' },
      h('details', { class: 'menu', open: state.menuOpen, ontoggle: (e) => { state.menuOpen = e.target.open; } },
        h('summary', { 'aria-label': `${me.name}, account` }, avatar(state.people.get(me.id) || me, 34, false)),
        h('div', { class: 'sheet stack' },
          h('div', { class: 'quiet small' }, `${me.name} · ${state.team?.name || ''}${window.HELM.local ? ' · test hub' : ''}`),
          me.role === 'owner' ? h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); act(async () => {
              await call(sb.rpc('invite', { their_email: draft('inv-email'), their_name: draft('inv-name'),
                their_role: state.inviteWorker ? 'worker' : 'member' }));
              toast(`${draft('inv-name')} can now sign in with ${draft('inv-email').trim()}`);
              state.drafts['inv-email'] = state.drafts['inv-name'] = ''; state.inviteWorker = false; }); } },
            field('input', 'inv-email', { type: 'email', placeholder: 'Email to invite', 'aria-label': 'Email to invite' }),
            field('input', 'inv-name', { type: 'text', placeholder: 'Their name', 'aria-label': 'Their name' }),
            h('label', { class: 'check' },
              h('input', { type: 'checkbox', checked: !!state.inviteWorker, onchange: (e) => { state.inviteWorker = e.target.checked; } }),
              h('span', {}, 'This is the computer that runs Helm, not a person.')),
            h('div', { class: 'row' }, h('button', { disabled: state.busy }, 'Invite'))) : null,
          h('div', { class: 'row' }, avatar(state.people.get(me.id) || me, 40),
            h('label', { class: 'pick' }, 'Change my picture',
              h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: (e) => { const file = e.target.files[0]; e.target.value = ''; if (!file) return; act(async () => {
                if (file.size > 5 * 1024 * 1024) throw new Error('That picture is over 5 MB');
                const key = `${me.team_id}/avatars/${me.id}-${crypto.randomUUID()}.${(file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
                const { error } = await sb.storage.from('attachments').upload(key, file, { contentType: file.type || 'image/jpeg' });
                if (error) throw new Error('Could not upload that picture');
                await call(sb.rpc('set_avatar', { path: key }));
                await refresh(true);
              }); } }))),
          h('div', { class: 'row' }, h('button', { onclick: () => sb.auth.signOut() }, 'Sign out'))))),

    h('section', { class: 'thread', id: 'thread' },
      thread.length ? thread.map(bubble) : h('div', { class: 'empty' }, h('img', { src: 'brand/mark.svg', alt: '', width: 54, height: 54 }), h('p', {}, 'What do you need?'))),

    h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); live.send(); } },
      state.attached.length ? h('div', { class: 'chips' }, state.attached.map((a) => h('span', { class: 'chip' }, a.path ? a.name : `Uploading ${a.name}…`,
        h('button', { type: 'button', class: 'plain', 'aria-label': `Remove ${a.name}`, onclick: () => { state.attached = state.attached.filter((x) => x !== a); render(); } }, '✕')))) : null,
      field('textarea', 'say', { rows: 1, placeholder: 'Message Helm', 'aria-label': 'Message',
        onpaste: (e) => { const picked = [...(e.clipboardData?.files || [])]; if (picked.length) { e.preventDefault(); live.attach(picked); } },
        oninput: (e) => { state.drafts.say = e.target.value; e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`; },
        onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); live.send(); } } }),
      h('div', { class: 'row spread' },
        addButton(),
        (() => { const b = h('button', { class: 'send', 'aria-label': 'Send', title: 'Send', disabled: state.busy || uploading });
          b.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>'; return b; })())),
  ];
}

// The + button. On a phone it opens a small menu: take a photo with the camera, or choose a file.
// On a computer, where there is no camera to open, it goes straight to choosing files, as before.
// The two file inputs live outside the page that is redrawn, so a message arriving while the camera
// or picker is open cannot lose what was chosen.
const pickers = {};
for (const [name, props] of [['camera', { accept: 'image/*', capture: 'environment' }], ['files', { multiple: true }]]) {
  const input = h('input', { type: 'file', hidden: true, id: `pick-${name}`, ...props,
    onchange: (e) => { const picked = [...e.target.files]; e.target.value = ''; if (picked.length && live.attach) live.attach(picked); } });
  document.body.append(input); pickers[name] = input;
}
const canCapture = () => matchMedia('(pointer: coarse)').matches;
function addButton() {
  if (!canCapture()) return h('label', { class: 'attach', for: 'pick-files', title: 'Attach images or files', 'aria-label': 'Attach images or files', tabindex: 0,
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickers.files.click(); } } }, '+');
  const close = () => setTimeout(() => { state.addOpen = false; render(); }, 0);
  return h('div', { class: 'addwrap' },
    h('button', { type: 'button', class: 'attach', 'aria-label': 'Take a photo or attach files', 'aria-expanded': String(!!state.addOpen), title: 'Take a photo or attach files',
      onclick: () => { state.addOpen = !state.addOpen; render(); } }, '+'),
    state.addOpen ? h('div', { class: 'addmenu', role: 'menu' },
      h('label', { for: 'pick-camera', role: 'menuitem', onclick: close }, 'Take photo'),
      h('label', { for: 'pick-files', role: 'menuitem', onclick: close }, 'Choose file')) : null);
}
// A tap anywhere else, or Escape, puts the menu away.
document.addEventListener('pointerdown', (e) => { if (state.addOpen && !e.target.closest?.('.addwrap')) { state.addOpen = false; render(); } });
document.addEventListener('keydown', (e) => { if (state.addOpen && e.key === 'Escape') { state.addOpen = false; render(); } });

// Files dragged onto the chat are attached, as if picked with the + button. Other drags are left alone.
{
  let depth = 0;
  const canDrop = (e) => state.view === 'main' && !state.profile && [...(e.dataTransfer?.types || [])].includes('Files');
  const show = (on) => { if (on) app.dataset.drop = ''; else delete app.dataset.drop; };
  window.addEventListener('dragenter', (e) => { if (!canDrop(e)) return; e.preventDefault(); depth++; show(true); });
  window.addEventListener('dragover', (e) => { if (!canDrop(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!canDrop(e)) return; depth = Math.max(0, depth - 1); if (!depth) show(false); });
  window.addEventListener('drop', (e) => {
    if (!canDrop(e)) return;
    e.preventDefault(); depth = 0; show(false);
    const picked = [...(e.dataTransfer.files || [])];
    if (picked.length && live.attach) live.attach(picked);
  });
}

// ---------------------------------------------------------------- drawing

function focusKey(key) { app.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus(); }
function toBottom() { const t = document.getElementById('thread'); if (t) t.scrollTop = t.scrollHeight; }

function render() {
  const active = document.activeElement?.dataset?.key;
  const caret = active ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const scroll = document.getElementById('thread')?.scrollTop;
  const views = { signin: signinView, code: codeView, noteam: noTeamView, main: mainView };
  const kids = views[state.view] ? views[state.view]() : [h('p', { class: 'quiet' }, 'Loading…')];
  app.className = state.view === 'main' ? 'chat' : '';
  // The box you are typing in is never taken off the page while you type: a message arriving
  // redraws everything around it. Swapping it out would drop the keyboard and words in progress.
  const box = app.querySelector('form.composer textarea');
  const form = kids.find((k) => k?.classList?.contains('composer'));
  const fresh = form?.querySelector('textarea');
  if (state.view === 'main' && box && fresh && document.activeElement === box) {
    const oldForm = box.closest('form');
    const place = (parent, keep, nodes, at) => {
      for (const c of [...parent.childNodes]) if (c !== keep) c.remove();
      nodes.forEach((n, i) => { if (i < at) parent.insertBefore(n, keep); else if (i > at) parent.append(n); });
    };
    const inner = [...form.childNodes];
    place(oldForm, box, inner, inner.indexOf(fresh));
    box.placeholder = fresh.placeholder;
    if (box.value !== draft('say')) { box.value = draft('say'); box.style.height = 'auto'; }
    const all = kids.filter(Boolean);
    place(app, oldForm, all, all.indexOf(form));
    const kept = document.getElementById('thread');
    if (kept && scroll != null) kept.scrollTop = scroll;
    return;
  }
  app.replaceChildren(...kids.filter(Boolean));
  const thread = document.getElementById('thread');
  if (thread && scroll != null) thread.scrollTop = scroll;
  if (active) {
    const el = app.querySelector(`[data-key="${CSS.escape(active)}"]`);
    if (el) { el.focus(); try { el.setSelectionRange(caret[0], caret[1]); } catch { /* not a text field */ } }
  }
}

sb.auth.onAuthStateChange((event, session) => {
  if (event === 'TOKEN_REFRESHED') return;
  // Hub calls made inside this callback would wait on the sign-in lock, so step out of it first.
  setTimeout(() => enter(session).catch((err) => { toast(err.message, true); state.view = 'signin'; render(); }), 0);
});

// The panel updates itself. When a newer version has been published it reloads, as long as you are
// not in the middle of typing something.
const loadedVersion = document.querySelector('meta[name="helm-version"]')?.content || '';
async function checkVersion() {
  try {
    const latest = (await (await fetch(`version.txt?${Date.now()}`, { cache: 'no-store' })).text()).trim();
    const typing = Object.values(state.drafts).some((v) => v && String(v).trim()) || state.attached.length;
    if (latest && loadedVersion && latest !== loadedVersion && !typing) location.reload();
  } catch { /* offline: try again later */ }
}
setInterval(checkVersion, 120000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
