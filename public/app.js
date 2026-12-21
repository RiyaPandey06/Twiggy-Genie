const $ = s => document.querySelector(s);
// Restaurant and model text is only ever set with textContent, never innerHTML.
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
const api = async (path, body, method = body ? 'POST' : 'GET') => {
  const r = await fetch(path, { method, headers: body && { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error);
  return data;
};
let signup = false, tracker, spoken = false;

$('#toggle').onclick = () => {
  signup = !signup;
  $('#profile').hidden = !signup;
  $('#auth button').textContent = signup ? 'Create account' : 'Log in';
  $('#toggle').textContent = signup ? 'Have an account? Log in' : 'New here? Create an account';
};
$('#auth').onsubmit = async e => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const body = { email: f.email, password: f.password };
  if (signup) body.profile = { city: f.city, diet: f.diet, budget: Number(f.budget), address: f.address || undefined,
    allergens: f.allergens.split(',').map(x => x.trim()).filter(Boolean) };
  try { await api(signup ? '/api/signup' : '/api/login', body); await start(); }
  catch (err) { $('#autherr').textContent = err.message; }
};
$('#logout').onclick = async () => { await api('/api/logout', {}); location.reload(); };

$('#reset').onclick = async () => { await api('/api/chat', {}, 'DELETE'); $('#log').replaceChildren(); await refresh(); };

async function start() {
  try {
    const me = await api('/api/me');
    $('#who').textContent = `${me.city} · ${me.diet} · no ${me.allergens.join(', ') || 'allergens'} · ₹${me.budget}`;
    $('#auth').hidden = true; $('#app').hidden = false; $('#logout').hidden = false; $('#reset').hidden = false;
    await refresh();
  } catch { $('#auth').hidden = false; }
}

function renderCart(c) {
  const box = $('#cart');
  box.replaceChildren();
  if (!c.items.length) return void box.append(el('div', 'Empty.'));
  box.append(el('div', `${c.restaurant_name} · about ${c.eta_min} min`));
  for (const i of c.items) { const row = el('div', null, 'row'); row.append(el('span', `${i.quantity} × ${i.name}`), el('span', `₹${i.line_total}`)); box.append(row); }
  const t = el('div', null, 'row total'); t.append(el('span', 'Total'), el('span', `₹${c.total}`)); box.append(t);
  for (const p of c.problems) box.append(el('div', p, 'warn'));
}

function watch(order) {
  tracker?.close();
  const show = o => { $('#order').textContent = `${o.restaurant_name} · ₹${o.total} · ${o.status.replaceAll('_', ' ')}`; };
  show(order);
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return;
  let last = order.status;
  tracker = new EventSource(`/api/orders/${order.order_id}/stream`);
  tracker.onmessage = e => {
    const o = JSON.parse(e.data);
    show(o);
    if (o.status !== last) bubble(`Order update: ${o.status.replaceAll('_', ' ').toLowerCase()}`);
    last = o.status;
    if (['DELIVERED', 'CANCELLED'].includes(o.status)) tracker.close();
  };
}

async function refresh() {
  renderCart(await api('/api/cart'));
  const [latest] = await api('/api/orders');
  if (latest) watch(latest);
}

function bubble(text, cls = 'bubble') { const b = el('div', text, cls); $('#log').append(b); b.scrollIntoView({ block: 'end' }); return b; }

$('#composer').onsubmit = async e => {
  e.preventDefault();
  const message = $('#msg').value.trim();
  if (!message) return;
  $('#msg').value = '';
  const send = $('#composer button:last-child');
  send.disabled = true;
  bubble(message, 'bubble me');
  let reply, said = '', trace;
  const handle = ev => {
    if (ev.type === 'text') { reply ??= bubble(''); reply.textContent += ev.text; said += ev.text; reply.scrollIntoView({ block: 'end' }); }
    if (ev.type === 'tool') { reply = null; trace = el('details'); trace.append(el('summary', `⚙ ${ev.name} …`), el('pre', JSON.stringify(ev.args, null, 2))); $('#log').append(trace); }
    if (ev.type === 'tool_result') { trace.firstChild.textContent = `${ev.ok ? '✓' : '✗'} ${ev.name}`; trace.append(el('pre', JSON.stringify(ev.result, null, 2))); }
    if (ev.type === 'error') bubble(ev.text);
  };
  try {
    const res = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
    if (!res.ok) throw new Error((await res.json()).error);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const p of parts) handle(JSON.parse(p.slice(6)));
    }
    if (spoken && said && window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(said));
    await refresh();
  } catch (err) { bubble(err.message); }
  spoken = false;
  send.disabled = false;
};

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Recognition) $('#mic').hidden = true;
else $('#mic').onclick = () => {
  const r = new Recognition();
  r.lang = 'en-IN';
  r.onresult = e => { $('#msg').value = e.results[0][0].transcript; spoken = true; $('#composer').requestSubmit(); };
  r.start();
};
start();
