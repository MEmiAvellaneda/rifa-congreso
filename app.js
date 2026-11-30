// Bono Contribución: números del 0000 al 9999, repartidos al azar entre alumnos.
// Los datos viven en Firebase (Firestore) y se comparten en tiempo real:
//   config/main      { goal, prizes: [{ id, name, desc, winner }], ad: { title, contact, draw, promo, about } }
//   students/{id}    { name, phone, numbers: ["0042", ...] }
//   sales/{número}   { buyer, phone, studentId|null, proofId, ts, price, saleTotal, saleCount, proofCheck, proofSeen, by }
//   proofs/{id}      { data: "data:image/jpeg;base64,..." }
//   prizeImages/{id} { data: "data:image/jpeg;base64,..." }   (id = el del premio)
// `state` es una copia local que se mantiene al día con onSnapshot.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, collection, doc, onSnapshot, setDoc, getDoc, getDocs, deleteDoc, runTransaction, writeBatch,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const TOTAL = 10000;
const PRICE = 4000; // precio fijo por número
const PROMO_QTY = 3; // promoción: cada 3 números...
const PROMO_PRICE = 10000; // ...cuestan $10.000
// Total a cobrar por n números: los grupos de 3 con la promoción y el resto a precio normal
const totalFor = (n) => Math.floor(n / PROMO_QTY) * PROMO_PRICE + (n % PROMO_QTY) * PRICE;
const BLOCK_SIZE = 100;
const SUGERIDOS_POR_ALUMNO = 15; // cantidad que se sugiere; se puede pedir cualquier cantidad desde 1
const MAX_ROWS = 300;
const DAY = 86400000;
const DIRECT = 'Venta directa (sin alumno)';

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(4, '0');
const money = (n) => '$' + Math.round(n).toLocaleString('es-AR');
// Las ventas con precio vacío o en 0 (de pruebas viejas) cuentan al precio fijo
const priceOf = (s) => s.price || PRICE;

const defaultPrizes = () => [
  { id: 'p' + Date.now(), name: 'Notebook', desc: '', winner: '' },
  { id: 'p' + (Date.now() + 1), name: 'Auriculares', desc: '', winner: '' },
  { id: 'p' + (Date.now() + 2), name: 'Mouse y teclado inalámbrico', desc: '', winner: '' },
  { id: 'p' + (Date.now() + 3), name: 'Smartwatch', desc: '', winner: '' },
];
// Textos de la imagen de publicidad (se editan desde la página)
const defaultAd = () => ({
  contact: '',
  alias: 'cevet2026',
  bank: 'Ualá Bank S.A.U.',
  drawDate: '19/02/2027',
  drawNote: 'Lotería vespertina de Tucumán (4 cifras)',
  promo: '3 números $10.000',
  about: 'A beneficio del Viaje Académico y de Inmersión Tecnológica 2027: Tech Show London e IBM Quantum Spain. ¡Tu colaboración nos acerca a nuestro sueño!',
});

const state = { goal: 0, prizes: defaultPrizes(), ad: defaultAd(), students: {}, sales: {}, reservations: {}, expenses: {}, tasks: {}, tickets: {}, ticketsTotal: 0, ticketsPrice: 5000, prizeImages: {} };
let currentBlock = 0;
const picked = new Set(); // números tocados en el formulario de venta

let auth;
let db;

/* ---------- Utilidades ---------- */

// "0042, 0100-0102, 7" -> ["0042","0100","0101","0102","0007"]
function parseNumbers(text) {
  const result = new Set();
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const m = token.match(/^(\d{1,4})(?:-(\d{1,4}))?$/);
    if (!m) return { error: `"${token}" no es un número válido (0000-9999).` };
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (to < from) return { error: `El rango "${token}" está al revés.` };
    if (to - from > 500) return { error: `El rango "${token}" es demasiado grande.` };
    for (let i = from; i <= to; i++) result.add(pad(i));
  }
  if (result.size === 0) return { error: 'Ingresá al menos un número.' };
  return { numbers: [...result].sort() };
}

function setMsg(node, text, kind) {
  node.textContent = text;
  node.className = 'msg' + (kind ? ' ' + kind : '');
}

function showError(err) {
  alert('No se pudo guardar: ' + (err && err.message ? err.message : err));
}

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function el(tag, props = {}, text) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  if (text !== undefined) node.textContent = text;
  return node;
}

const startOfDay = (t) => new Date(t).setHours(0, 0, 0, 0);
const fmtDate = (t) => (t ? new Date(t).toLocaleDateString('es-AR') : '—');
const sortedStudentIds = () => Object.keys(state.students).sort((a, b) =>
  state.students[a].name.localeCompare(state.students[b].name, 'es'));

// número -> id del alumno al que está asignado
function ownerMap() {
  const map = {};
  for (const [id, s] of Object.entries(state.students)) {
    for (const n of s.numbers) map[n] = id;
  }
  return map;
}

// Saca caracteres invisibles (los que vienen al copiar de WhatsApp) y espacios de más
const cleanName = (name) => String(name || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD]/g, '').replace(/\s+/g, ' ').trim();
const studentName = (id) => (id && state.students[id] ? state.students[id].name : 'Venta directa');

// Estadísticas de un alumno (o de las ventas directas si id es null)
function statsFor(id) {
  const numbers = id ? state.students[id].numbers : [];
  const sales = Object.values(state.sales).filter((s) => (s.studentId || null) === id);
  return {
    assigned: numbers.length,
    sold: sales.length,
    collected: sales.reduce((t, s) => t + priceOf(s), 0),
  };
}

// Varios cambios seguidos llegan juntos: se dibuja una sola vez por cuadro.
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}

// Al girar el celular cambia el ancho: se redibujan los gráficos a la medida nueva
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return; // el teclado del celular cambia solo el alto
  lastWidth = window.innerWidth;
  scheduleRender();
});

/* ---------- Comprobantes (Firestore) ---------- */

const putProof = (id, data) => setDoc(doc(db, 'proofs', id), { data });
const deleteProof = (id) => deleteDoc(doc(db, 'proofs', id));
async function getProof(id) {
  const snap = await getDoc(doc(db, 'proofs', id));
  return snap.exists() ? snap.data().data : null;
}
async function allProofs() {
  const snap = await getDocs(collection(db, 'proofs'));
  return Object.fromEntries(snap.docs.map((d) => [d.id, d.data().data]));
}

// Reduce la foto para que ocupe poco (un documento de Firestore admite hasta 1 MB).
// Con keepAlpha (fotos de premios) un PNG se guarda como PNG, para no perder el fondo transparente.
function compressImage(file, keepAlpha = false) {
  const attempts = [[1000, 0.7], [800, 0.5], [600, 0.4]];
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      for (const [maxSide, quality] of attempts) {
        const k = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * k);
        canvas.height = Math.round(img.height * k);
        const g = canvas.getContext('2d');
        g.drawImage(img, 0, 0, canvas.width, canvas.height);
        if (keepAlpha && file.type === 'image/png') {
          const png = canvas.toDataURL('image/png');
          if (png.length < 700000) return resolve(png);
        }
        // el JPEG no tiene transparencia: se pinta un fondo blanco detrás (si no, saldría negro)
        g.globalCompositeOperation = 'destination-over';
        g.fillStyle = '#fff';
        g.fillRect(0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', quality);
        if (data.length < 700000) return resolve(data);
      }
      reject(new Error('La imagen es demasiado pesada.'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo leer la imagen.')); };
    img.src = url;
  });
}

/* ---------- Asignación aleatoria ---------- */

// Elige `count` números al azar entre los que no están asignados ni vendidos.
function pickRandom(count) {
  const owner = ownerMap();
  const pool = [];
  for (let i = 0; i < TOTAL; i++) {
    const n = pad(i);
    if (!owner[n] && !state.sales[n]) pool.push(n);
  }
  if (count > pool.length) return { error: `Solo quedan ${pool.length} números sin asignar.` };
  // Fisher-Yates parcial: los primeros `count` quedan al azar
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(Math.random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return { numbers: pool.slice(0, count).sort() };
}

$('student-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('student-msg');
  const name = cleanName($('s-name').value);
  const count = Number($('s-count').value);
  const phone = $('s-phone').value.trim();
  if (!name) return setMsg(msg, 'Falta el nombre.', 'error');
  if (phone.replace(/\D/g, '').length < 8) return setMsg(msg, 'Cargá el teléfono del alumno (al menos 8 números).', 'error');
  if (!Number.isInteger(count) || count < 1) return setMsg(msg, 'Poné al menos 1 número.', 'error');
  if (name.toLowerCase() === DIRECT.toLowerCase()) return setMsg(msg, 'Ese nombre no está disponible.', 'error');
  const exists = Object.values(state.students).some((s) => s.name.toLowerCase() === name.toLowerCase());
  if (exists) return setMsg(msg, 'Ya hay un alumno con ese nombre.', 'error');

  const result = pickRandom(count);
  if (result.error) return setMsg(msg, result.error, 'error');
  try {
    await setDoc(doc(db, 'students', 's' + Date.now()), { name, phone, numbers: result.numbers });
  } catch (err) {
    return showError(err);
  }
  $('s-name').value = '';
  $('s-phone').value = '';
  setMsg(msg, `${name}: ${count} números asignados.`, 'ok');
  openShare(name, result.numbers, phone);
});

/* ---------- Render: resumen ---------- */

const TICKET_PRICE_DEFAULT = 5000; // entrada anticipada
const ticketPriceOf = (t) => Number(t.price) || TICKET_PRICE_DEFAULT;
const ticketsRevenue = () => Object.values(state.tickets).reduce((sum, t) => sum + (Number(t.qty) || 0) * ticketPriceOf(t), 0);
const totalSpent = () => Object.values(state.expenses).reduce((t, g) => t + (Number(g.amount) || 0), 0);

function renderStats() {
  const sales = Object.values(state.sales);
  const collected = sales.reduce((t, s) => t + priceOf(s), 0);
  const owner = ownerMap();
  const assignedUnsold = Object.keys(owner).filter((n) => !state.sales[n]).length;
  const used = new Set([...Object.keys(owner), ...Object.keys(state.sales)]);

  $('st-vendidos').textContent = sales.length;
  $('st-asignados').textContent = assignedUnsold;
  $('st-libres').textContent = TOTAL - used.size;
  $('st-cobrado').textContent = money(collected);
  // el neto suma el bono y las entradas de la peña, y descuenta los gastos
  const entradas = ticketsRevenue();
  const totalIn = collected + entradas;
  const spent = totalSpent();
  $('st-entradas').textContent = money(entradas);
  $('st-total').textContent = money(totalIn);
  $('st-gastos').textContent = money(spent);
  $('st-neta').textContent = (totalIn < spent ? '-' : '') + money(Math.abs(totalIn - spent));

  $('bar-sold').style.width = (sales.length / TOTAL * 100) + '%';
  $('lbl-sold').textContent = `${sales.length} de ${TOTAL}`;
  const goalPct = state.goal > 0 ? Math.min(100, totalIn / state.goal * 100) : 0;
  $('bar-goal').style.width = goalPct + '%';
  $('lbl-goal').textContent = state.goal > 0
    ? `${money(totalIn)} de ${money(state.goal)} (${Math.round(goalPct)}%)`
    : 'Definí una meta para ver el avance';
}

/* ---------- Render: gráficos (SVG sin librerías) ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

const COLOR_PAID = '#16a34a';
const COLOR_GOAL = '#dc2626';
const COLOR_AXIS = '#94a3b8';

function renderLineChart() {
  const box = $('chart-line');
  box.textContent = '';
  const sales = Object.values(state.sales).filter((s) => s.ts);
  if (!sales.length) return void (box.textContent = 'Todavía no hay ventas registradas.');

  const start = startOfDay(Math.min(...sales.map((s) => s.ts)));
  const days = Math.min(366, Math.round((startOfDay(Date.now()) - start) / DAY) + 1);
  const perDay = new Array(days).fill(0);
  const dayIndex = (t) => Math.max(0, Math.min(days - 1, Math.round((startOfDay(t) - start) / DAY)));
  for (const s of sales) perDay[dayIndex(s.ts)] += priceOf(s);
  const total = perDay.reduce((acc, v, i) => (acc.push((acc[i - 1] || 0) + v), acc), []);

  // El gráfico toma el ancho disponible (en el celular, menos que en la compu)
  const W = Math.max(300, Math.min(640, box.clientWidth || 640));
  const H = 260, L = W < 480 ? 76 : 84, R = 16, T = 34, B = 34;
  const yMax = Math.max(total[days - 1], state.goal, 1);
  const x = (i) => L + (days === 1 ? 0 : i / (days - 1) * (W - L - R));
  const y = (v) => T + (1 - v / yMax) * (H - T - B);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Evolución acumulada de la recaudación' });
  for (let i = 0; i <= 4; i++) {
    const v = yMax * i / 4;
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: '#e5e7eb' }));
    svg.append(svgEl('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end', 'font-size': 11, fill: COLOR_AXIS }, money(v)));
  }
  const labelAt = (i) => fmtDate(start + i * DAY);
  svg.append(svgEl('text', { x: L, y: H - 10, 'font-size': 11, fill: COLOR_AXIS }, labelAt(0)));
  if (days > 1) svg.append(svgEl('text', { x: W - R, y: H - 10, 'text-anchor': 'end', 'font-size': 11, fill: COLOR_AXIS }, labelAt(days - 1)));

  if (state.goal > 0) {
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: y(state.goal), y2: y(state.goal), stroke: COLOR_GOAL, 'stroke-dasharray': '6 4' }));
  }
  const drawSeries = (values, color) => {
    const points = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
    svg.append(svgEl('polyline', { points, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
    if (days <= 31) values.forEach((v, i) => svg.append(svgEl('circle', { cx: x(i), cy: y(v), r: 3, fill: color })));
  };
  drawSeries(total, COLOR_PAID);

  const legend = [['Recaudado', COLOR_PAID]];
  if (state.goal > 0) legend.push(['Meta', COLOR_GOAL]);
  legend.forEach(([label, color], i) => {
    svg.append(svgEl('rect', { x: L + i * 90, y: 8, width: 12, height: 12, rx: 3, fill: color }));
    svg.append(svgEl('text', { x: L + i * 90 + 18, y: 18, 'font-size': 12, fill: '#374151' }, label));
  });
  box.append(svg);
}

function renderBarChart() {
  const box = $('chart-bars');
  box.textContent = '';
  const rows = Object.keys(state.students).map((id) => ({ name: cleanName(state.students[id].name) || '(sin nombre)', ...statsFor(id) }));
  const direct = statsFor(null);
  if (direct.sold) rows.push({ name: 'Venta directa', ...direct });
  if (!rows.length) return void (box.textContent = 'Todavía no hay alumnos.');
  rows.sort((a, b) => b.collected - a.collected);

  const W = Math.max(300, Math.min(640, box.clientWidth || 640));
  // En el celular el nombre completo va arriba de la barra; en la compu, a la izquierda
  const narrow = W < 480;
  const L = narrow ? 0 : 150, R = 150, T = 8;
  const ROW = narrow ? 42 : 28, BAR_Y = narrow ? 20 : 3;
  const maxName = 22;
  const H = T + rows.length * ROW + 8;
  const max = Math.max(...rows.map((r) => r.collected), 1);
  const scale = (v) => v / max * (W - L - R);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Recaudación por alumno' });
  rows.forEach((r, i) => {
    const yy = T + i * ROW;
    const label = `${money(r.collected)} · ${r.sold}/${r.assigned || r.sold}`;
    if (narrow) {
      svg.append(svgEl('text', { x: 0, y: yy + 13, 'font-size': 13, 'font-weight': 600, fill: '#374151' }, r.name));
    } else {
      const name = r.name.length > maxName ? r.name.slice(0, maxName - 1) + '…' : r.name;
      const t = svgEl('text', { x: L - 8, y: yy + 16, 'text-anchor': 'end', 'font-size': 12, fill: '#374151' }, name);
      t.append(svgEl('title', {}, r.name));
      svg.append(t);
    }
    svg.append(svgEl('rect', { x: L, y: yy + BAR_Y, width: scale(r.collected), height: 18, fill: COLOR_PAID }));
    svg.append(svgEl('text', { x: L + scale(r.collected) + 6, y: yy + BAR_Y + 13, 'font-size': 12, fill: '#374151' }, label));
  });
  box.append(svg);
}

/* ---------- Render: alumnos (un cuadro por alumno) ---------- */

const cardMsg = {}; // id del alumno -> { text, kind }

function renderStudents() {
  const box = $('students-grid');
  // si alguien está escribiendo un teléfono, no se redibuja para no pisarle lo que tipea
  if (isEditing(box) && document.activeElement.tagName === 'INPUT') return;
  box.textContent = '';
  const ids = sortedStudentIds();
  if (!ids.length) return void (box.textContent = 'Todavía no hay alumnos.');

  for (const id of ids) {
    const s = state.students[id];
    const st = statsFor(id);
    const card = el('article', { className: 'student-card' });
    card.append(el('h3', {}, s.name));
    card.append(el('p', { className: 'hint' },
      `${st.sold} de ${st.assigned} vendidos · recaudado ${money(st.collected)}`));
    const bar = el('div', { className: 'progress' });
    const fill = el('div', { className: 'fill goal' });
    fill.style.width = (st.assigned ? st.sold / st.assigned * 100 : 0) + '%';
    bar.append(fill);
    card.append(bar);

    const phoneBox = el('label', { className: 'student-phone' }, 'Teléfono para reservar');
    const phoneInput = el('input', { type: 'tel', value: s.phone || '', placeholder: 'Falta cargar el teléfono' });
    phoneInput.dataset.phoneFor = id;
    if (!s.phone) phoneInput.classList.add('missing');
    phoneBox.append(phoneInput);
    card.append(phoneBox);

    const chips = el('div', { className: 'chips' });
    for (const n of s.numbers) {
      const sale = state.sales[n];
      const reserva = !sale && state.reservations[n];
      const chip = el('span', { className: 'chip ' + (sale ? 'sold' : reserva ? 'reserved' : '') }, n);
      chip.title = sale ? `Vendido a ${sale.buyer}` : reserva ? `Reservado para ${reserva.buyer} (tocá para liberar)` : 'Falta vender';
      if (reserva) chip.dataset.reserved = n;
      chips.append(chip);
    }
    card.append(chips);

    const msg = cardMsg[id];
    card.append(el('p', { className: 'msg' + (msg ? ' ' + msg.kind : '') }, msg ? msg.text : ''));

    const actions = el('div', { className: 'btn-row' });
    const more = el('button', { type: 'button', className: 'primary' }, 'Pedir más números');
    more.dataset.act = 'more';
    const image = el('button', { type: 'button' }, 'Imagen para compartir');
    image.dataset.act = 'image';
    const copy = el('button', { type: 'button' }, 'Copiar lista');
    copy.dataset.act = 'copy';
    const merge = el('button', { type: 'button' }, 'Unir con otro alumno');
    merge.dataset.act = 'merge';
    const del = el('button', { type: 'button', className: 'danger' }, 'Eliminar');
    del.dataset.act = 'delete';
    for (const b of [more, image, copy, merge, del]) { b.dataset.id = id; actions.append(b); }
    card.append(actions);
    box.append(card);
  }
}

// El teléfono se guarda al terminar de escribir (al salir del campo o con Enter)
$('students-grid').addEventListener('change', async (e) => {
  const input = e.target.closest('input[data-phone-for]');
  if (!input) return;
  const id = input.dataset.phoneFor;
  const phone = input.value.trim();
  input.blur();
  if (phone && phone.replace(/\D/g, '').length < 8) {
    cardMsg[id] = { text: 'Ese teléfono parece incompleto (al menos 8 números).', kind: 'error' };
    return renderStudents();
  }
  try {
    await setDoc(doc(db, 'students', id), { phone }, { merge: true });
    cardMsg[id] = { text: phone ? 'Teléfono guardado.' : 'Teléfono borrado.', kind: 'ok' };
  } catch (err) {
    showError(err);
  }
  renderStudents();
});

$('students-grid').addEventListener('click', async (e) => {
  const reserved = e.target.closest('.chip[data-reserved]');
  if (reserved) {
    const n = reserved.dataset.reserved;
    const r = state.reservations[n];
    if (r && confirm(`El ${n} está reservado para ${r.buyer}${r.phone ? ' (' + r.phone + ')' : ''}. ¿Liberar la reserva?`)) deleteDoc(doc(db, 'reservations', n)).catch(showError);
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  const s = state.students[id];
  const say = (text, kind) => { cardMsg[id] = { text, kind }; renderStudents(); };

  if (btn.dataset.act === 'more') {
    const input = prompt(`¿Cuántos números más para ${s.name}?`, String(SUGERIDOS_POR_ALUMNO));
    if (input === null) return;
    const count = Number(input);
    if (!Number.isInteger(count) || count < 1) return say('Cantidad inválida.', 'error');
    const result = pickRandom(count);
    if (result.error) return say(result.error, 'error');
    const all = [...s.numbers, ...result.numbers].sort();
    try {
      await setDoc(doc(db, 'students', id), { numbers: all }, { merge: true });
      cardMsg[id] = { text: `Se asignaron ${count} números nuevos.`, kind: 'ok' };
    } catch (err) {
      return showError(err);
    }
    openShare(s.name, all, s.phone); // la imagen se rehace con los números nuevos incluidos
  } else if (btn.dataset.act === 'image') {
    openShare(s.name, s.numbers, s.phone);
  } else if (btn.dataset.act === 'copy') {
    const free = s.numbers.filter((n) => !state.sales[n] && !state.reservations[n]);
    const text = `${s.name} - números para vender: ${free.join(', ')}`;
    try {
      await navigator.clipboard.writeText(text);
      say('Lista copiada (solo los que faltan vender).', 'ok');
    } catch (err) {
      prompt('Copiá la lista:', text);
    }
  } else if (btn.dataset.act === 'merge') {
    // Une a este alumno dentro de otro (por ejemplo, un nombre cargado dos veces): pasan sus números, ventas y reservas
    const typed = prompt(`¿Con qué alumno se une ${s.name}? Escribí el nombre tal cual figura (se mantiene ese alumno y ${s.name} desaparece):`);
    if (typed === null) return;
    const targetId = Object.keys(state.students).find((k) => k !== id && state.students[k].name.trim().toLowerCase() === typed.trim().toLowerCase());
    if (!targetId) return say('No encontré un alumno con ese nombre.', 'error');
    const t = state.students[targetId];
    if (!confirm(`Se pasan los ${s.numbers.length} números de ${s.name} (y sus ventas) a ${t.name}, y ${s.name} se elimina. ¿Confirmás?`)) return;
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'students', targetId), { numbers: [...new Set([...t.numbers, ...s.numbers])].sort(), phone: t.phone || s.phone || '' }, { merge: true });
      for (const [n, sale] of Object.entries(state.sales)) if (sale.studentId === id) batch.set(doc(db, 'sales', n), { studentId: targetId }, { merge: true });
      for (const [n, r] of Object.entries(state.reservations)) if (r.studentId === id) batch.set(doc(db, 'reservations', n), { studentId: targetId }, { merge: true });
      batch.delete(doc(db, 'students', id));
      await batch.commit();
      delete cardMsg[id];
      cardMsg[targetId] = { text: `Se unió ${s.name} con ${t.name}.`, kind: 'ok' };
    } catch (err) {
      return showError(err);
    }
  } else if (btn.dataset.act === 'delete') {
    if (s.numbers.some((n) => state.sales[n])) return say('No se puede eliminar: ya tiene ventas registradas.', 'error');
    if (s.numbers.some((n) => state.reservations[n])) return say('No se puede eliminar: tiene números reservados. Liberalos primero.', 'error');
    if (!confirm(`¿Eliminar a ${s.name}? Sus ${s.numbers.length} números quedarán sin asignar.`)) return;
    delete cardMsg[id];
    deleteDoc(doc(db, 'students', id)).catch(showError);
  }
});

/* ---------- Imagen para compartir ---------- */
// Se dibuja en un <canvas> con los números del alumno; solo salen los disponibles.

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

// Achica la letra hasta que el texto entre en el ancho disponible
function fitText(ctx, text, x, y, maxWidth, size, weight = 'bold') {
  let px = size;
  ctx.font = `${weight} ${px}px ${FONT}`;
  while (ctx.measureText(text).width > maxWidth && px > 20) {
    px -= 2;
    ctx.font = `${weight} ${px}px ${FONT}`;
  }
  ctx.fillText(text, x, y);
}

// El logo es opcional: si logo.png no está en la carpeta, la imagen se arma igual sin él.
let logoPromise;
function loadLogo() {
  logoPromise ||= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = 'logo.png';
  });
  return logoPromise;
}

// Prepara las fotos de los premios que tienen imagen cargada: { idDelPremio: imagen }
async function loadPrizePics() {
  const pics = {};
  for (const prize of state.prizes) {
    const data = state.prizeImages[prize.id];
    if (!data) continue;
    const img = await new Promise((resolve) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => resolve(null);
      i.src = data;
    });
    if (img) pics[prize.id] = img;
  }
  return pics;
}

// Fondo del diseño (ventanilla de avión con el título). Si no está en la carpeta, la cabecera se arma sin él.
let fondoPromise;
function loadFondo() {
  fondoPromise ||= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = 'fondo-bono.jpg';
  });
  return fondoPromise;
}

// Colores del diseño
const VERDE = '#395428';
const VERDE_OSCURO = '#1e3126';
const CREMA = '#faf9f5';
const GRIS_CAJA = '#edede7';
const GRIS_FILA = '#f5f4ef';
const INK = '#141716';
const TEXTO_SUAVE = '#686967';

// Parte un texto en renglones que entren en el ancho dado
function wrapLines(ctx, text, maxWidth, size, weight = 'normal') {
  ctx.font = `${weight} ${size}px ${FONT}`;
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const test = line ? line + ' ' + word : word;
      if (line && ctx.measureText(test).width > maxWidth) { lines.push(line); line = word; } else line = test;
    }
    lines.push(line);
  }
  return lines;
}

function card(ctx, x, y, w, h, radius, fill, stroke) {
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) { ctx.lineWidth = 2; ctx.strokeStyle = stroke; ctx.stroke(); }
}

// Texto con separación entre letras (como los rótulos del diseño)
function spaced(ctx, text, x, y, spacing) {
  if ('letterSpacing' in ctx) {
    ctx.letterSpacing = spacing + 'px';
    ctx.fillText(text, x, y);
    ctx.letterSpacing = '0px';
  } else {
    ctx.fillText(text, x, y);
  }
}

// Dibuja la imagen de publicidad siguiendo el diseño del volante. Se trabaja en un ancho de 1024 (el del diseño)
// y se escala a 1080. Los premios son tantos como haya cargados.
function drawShareImage(name, numbers, logo, pics = {}, phone = '', fondo = null) {
  const OUT_W = 1080, D = 1024, S = OUT_W / D;
  const COLS = 5, CELL_W = 172, CELL_H = 76, GAP = 14;
  const ad = state.ad;
  const prizes = state.prizes.filter((p) => p.name.trim());
  const promo = ad.promo.trim();
  const drawDate = ad.drawDate.trim();
  const drawNote = ad.drawNote.trim();
  const contact = (phone || '').trim() || ad.contact.trim();

  // render dibuja todo y devuelve el alto usado (en unidades del diseño); una vez para medir y otra para el lienzo final
  const render = (ctx, H) => {
    ctx.setTransform(S, 0, 0, S, 0, 0);
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = CREMA;
    ctx.fillRect(0, 0, D, H / S);

    /* Cabecera: el fondo del diseño (título + ventanilla) y el 2027 al lado de EUROTRIP */
    if (fondo) {
      ctx.drawImage(fondo, 0, 0, 1024, 548, 0, 0, 1024, 548);
      ctx.fillStyle = CREMA; // tapa la leyenda que viene dentro de la imagen, debajo del título
      ctx.fillRect(0, 428, 680, 120);
      ctx.textAlign = 'left';
      ctx.fillStyle = INK;
      ctx.font = `300 82px ${FONT}`;
      ctx.fillText('2027', 470, 406);
    } else {
      ctx.fillStyle = VERDE_OSCURO;
      ctx.fillRect(0, 0, D, 548);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      fitText(ctx, 'BONO CONTRIBUCIÓN', D / 2, 250, 900, 96);
      fitText(ctx, 'EUROTRIP 2027', D / 2, 350, 900, 70, 'normal');
    }
    let y = 548;

    /* Premios: contenedor con una fila por premio */
    if (prizes.length) {
      const rows = prizes.map((prize) => {
        const img = pics[prize.id];
        const textW = img ? 500 : 800;
        const desc = prize.desc && prize.desc.trim() ? wrapLines(ctx, prize.desc.trim(), textW, 20) : [];
        return { prize, img, textW, desc, h: Math.max(124, 34 + 36 + desc.length * 26 + 24) };
      });
      const boxTop = y;
      const boxH = 72 + rows.reduce((t, r) => t + r.h + 14, 0) + 6;
      card(ctx, 34, boxTop, 956, boxH, 30, GRIS_CAJA, null);
      card(ctx, 54, boxTop + 14, 190, 44, 22, VERDE, null);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      ctx.font = `500 24px ${FONT}`;
      spaced(ctx, prizes.length > 1 ? 'PREMIOS' : 'PREMIO', 54 + 95 + 2, boxTop + 14 + 31, 3);

      let ry = boxTop + 72;
      rows.forEach((row, i) => {
        card(ctx, 50, ry, 925, row.h, 24, GRIS_FILA, null);
        ctx.beginPath();
        ctx.arc(92, ry + row.h / 2, 31, 0, Math.PI * 2);
        ctx.fillStyle = VERDE;
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.fillStyle = '#fff';
        ctx.font = `bold 34px ${FONT}`;
        ctx.fillText(String(i + 1), 92, ry + row.h / 2 + 12);

        ctx.textAlign = 'left';
        ctx.fillStyle = INK;
        const nameY = row.desc.length ? ry + 28 + 28 : ry + row.h / 2 + 10;
        fitText(ctx, row.prize.name.trim(), 144, nameY, row.textW, 29);
        ctx.fillStyle = TEXTO_SUAVE;
        ctx.font = `normal 20px ${FONT}`;
        row.desc.forEach((line, k) => ctx.fillText(line, 144, nameY + 30 + k * 26));

        if (row.img) {
          const boxW = 290, boxH2 = row.h - 16;
          const k = Math.min(boxW / row.img.width, boxH2 / row.img.height);
          const w = row.img.width * k, h = row.img.height * k;
          ctx.drawImage(row.img, 975 - 18 - boxW + (boxW - w) / 2, ry + (row.h - h) / 2, w, h);
        }
        ry += row.h + 14;
      });
      y = boxTop + boxH + 14;
    }

    /* Precio y promoción */
    const BOX_H = 168;
    const wide = !promo;
    const priceW = wide ? 956 : 471;
    card(ctx, 34, y, priceW, BOX_H, 28, '#efefe6', null);
    if (fondo) ctx.drawImage(fondo, 52, 1038, 104, 94, 52, y + 37, 104, 94);
    ctx.textAlign = 'left';
    ctx.fillStyle = TEXTO_SUAVE;
    ctx.font = `500 22px ${FONT}`;
    spaced(ctx, wide ? 'PRECIO POR NÚMERO' : 'PRECIO', 172, y + 52, 3);
    ctx.fillStyle = INK;
    fitText(ctx, money(PRICE), 172, y + 128, priceW - 172 - 20, 64);
    if (!wide) {
      card(ctx, 519, y, 471, BOX_H, 28, '#dce9d3', null);
      if (fondo) ctx.drawImage(fondo, 534, 1038, 102, 94, 537, y + 37, 102, 94);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#3d5a2c';
      ctx.font = `500 22px ${FONT}`;
      spaced(ctx, 'PROMOCIÓN', 656, y + 52, 3);
      ctx.fillStyle = INK;
      const promoLines = wrapLines(ctx, promo, 310, 30, 'bold').slice(0, 3);
      const pFont = promoLines.length > 2 ? 24 : 30;
      ctx.font = `bold ${pFont}px ${FONT}`;
      promoLines.forEach((line, k) => ctx.fillText(line, 656, y + 96 + k * (pFont + 8)));
    }
    y += BOX_H + 14;

    /* Números del alumno */
    // Solo los disponibles: lo vendido o reservado no se ofrece
    const libres = numbers.filter((n) => !state.sales[n] && !state.reservations[n]);
    const numRows = Math.max(1, Math.ceil(libres.length / COLS));
    const numH = 14 + 44 + 22 + numRows * (CELL_H + GAP) + 10;
    card(ctx, 34, y, 956, numH, 30, GRIS_CAJA, null);
    const title = ('Números de ' + name).toUpperCase();
    ctx.font = `500 24px ${FONT}`;
    const titleW = Math.min(900, (ctx.measureText(title).width || 300) + 60 + title.length * 2.4);
    card(ctx, 54, y + 14, titleW, 44, 22, VERDE, null);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fff';
    spaced(ctx, title, 54 + 28, y + 14 + 31, 2.4);
    const gridTop = y + 14 + 44 + 22;
    const gx = 54 + (916 - (COLS * CELL_W + (COLS - 1) * GAP)) / 2;
    if (!libres.length) {
      ctx.textAlign = 'center';
      ctx.fillStyle = INK;
      fitText(ctx, 'Ya no quedan números disponibles', 512, gridTop + CELL_H / 2 + 12, 860, 34);
    }
    libres.forEach((n, i) => {
      const cx = gx + (i % COLS) * (CELL_W + GAP);
      const cy = gridTop + Math.floor(i / COLS) * (CELL_H + GAP);
      card(ctx, cx, cy, CELL_W, CELL_H, 18, '#fff', null);
      ctx.lineWidth = 3;
      ctx.strokeStyle = VERDE;
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = '#1c2a1f';
      ctx.font = `bold 40px ${FONT}`;
      ctx.fillText(n, cx + CELL_W / 2, cy + CELL_H / 2 + 14);
    });
    y += numH + 14;

    /* Franja verde: reservá tu número + sorteo */
    const splitX = drawDate ? 600 : 992;
    const leftCx = (32 + splitX) / 2;
    const PILL_X = 712, PILL_W = 260, PILL_CX = PILL_X + PILL_W / 2;
    const noteLines = drawDate && drawNote ? wrapLines(ctx, drawNote, 268, 19).slice(0, 3) : [];
    const BAND_H = Math.max(184, 152 + Math.max(0, noteLines.length - 1) * 24 + 36);
    card(ctx, 32, y, 960, BAND_H, 32, VERDE_OSCURO, null);
    ctx.textAlign = 'center';
    if (contact) {
      ctx.fillStyle = '#e5ebe6';
      ctx.font = `500 22px ${FONT}`;
      spaced(ctx, 'RESERVÁ TU NÚMERO CON', leftCx + 1, y + 50, 3);
      ctx.fillStyle = '#fff';
      fitText(ctx, contact, leftCx, y + 118, splitX - 32 - 50, 56);
      ctx.fillStyle = '#c9d3cb';
      fitText(ctx, name, leftCx, y + 156, splitX - 32 - 50, 24, 'normal');
    } else {
      ctx.fillStyle = '#fff';
      fitText(ctx, `Pedile tu número a ${name}`, leftCx, y + 108, splitX - 32 - 50, 38);
    }
    if (drawDate) {
      ctx.strokeStyle = '#6f8a74';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(splitX, y + 36);
      ctx.lineTo(splitX, y + BAND_H - 36);
      ctx.stroke();
      if (fondo) ctx.drawImage(fondo, 676, 1218, 60, 60, 638, y + 34, 60, 60);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#dfe7e0';
      ctx.font = `500 19px ${FONT}`;
      spaced(ctx, 'SE SORTEA EL DÍA:', PILL_X, y + 56, 2);
      card(ctx, PILL_X, y + 70, PILL_W, 52, 16, '#e1dfd8', null);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#19201e';
      fitText(ctx, drawDate, PILL_CX, y + 107, PILL_W - 24, 30);
      ctx.fillStyle = '#fff';
      ctx.font = `normal 19px ${FONT}`;
      noteLines.forEach((line, k) => ctx.fillText(line, PILL_CX, y + 152 + k * 24));
    }
    y += BAND_H + 14;

    /* Datos para transferir */
    const alias = (ad.alias || '').trim(), bank = (ad.bank || '').trim();
    if (alias) {
      card(ctx, 32, y, 960, 104, 28, '#f9f8f4', VERDE);
      ctx.textAlign = 'center';
      ctx.fillStyle = VERDE_OSCURO;
      ctx.font = `500 20px ${FONT}`;
      spaced(ctx, 'PAGÁ POR TRANSFERENCIA', D / 2 + 1, y + 34, 3);
      ctx.fillStyle = INK;
      fitText(ctx, bank ? `Alias: ${alias}  ·  ${bank}` : `Alias: ${alias}`, D / 2, y + 78, 900, 38);
      y += 104 + 14;
    }

    /* Mensaje final: globo, texto y avioncito */
    const about = ad.about.trim();
    const textW = 470;
    const aboutLines = about ? wrapLines(ctx, about, textW, 22, 'bold') : [];
    const endH = Math.max(112, 40 + aboutLines.length * 30);
    card(ctx, 34, y, 956, endH, 28, '#f9f8f4', '#9ca6a2');
    if (fondo) {
      ctx.drawImage(fondo, 62, 1398, 90, 90, 56, y + (endH - 90) / 2, 90, 90);
      ctx.drawImage(fondo, 645, 1396, 330, 94, 645, y + endH - 94 - 6, 330, 94);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = INK;
    ctx.font = `bold 22px ${FONT}`;
    const textTop = y + (endH - aboutLines.length * 30) / 2 + 22;
    aboutLines.forEach((line, k) => ctx.fillText(line, 168, textTop + k * 30));
    y += endH + 28;

    /* Logo de la facultad */
    if (logo) {
      const lh = 96, lw = lh * logo.width / logo.height;
      ctx.globalCompositeOperation = 'multiply'; // el blanco del logo se funde con el fondo crema
      ctx.drawImage(logo, (D - lw) / 2, y, lw, lh);
      ctx.globalCompositeOperation = 'source-over';
      y += lh + 20;
    }
    return y + 22;
  };

  const probe = document.createElement('canvas');
  probe.width = OUT_W;
  probe.height = 9000;
  const designH = render(probe.getContext('2d'), 9000);
  const canvas = document.createElement('canvas');
  canvas.width = OUT_W;
  canvas.height = Math.ceil(designH * S);
  render(canvas.getContext('2d'), canvas.height);
  return canvas;
}

let shareFile = null;
let shareUrl = null;

async function openShare(name, numbers, phone = '') {
  try {
    const canvas = drawShareImage(name, numbers, await loadLogo(), await loadPrizePics(), phone, await loadFondo());
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const slug = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    shareFile = new File([blob], `bono-${slug || 'alumno'}.png`, { type: 'image/png' });
    if (shareUrl) URL.revokeObjectURL(shareUrl);
    shareUrl = URL.createObjectURL(blob);
    $('share-img').src = shareUrl;
    $('share-title').textContent = 'Imagen de ' + name;

    // Avisa qué datos todavía no se cargaron, para que no pasen desapercibidos en la imagen
    const faltan = [];
    const named = state.prizes.filter((p) => p.name.trim());
    if (!state.ad.drawDate.trim()) faltan.push('la fecha del sorteo');
    if (!state.ad.promo.trim()) faltan.push('la promoción (si hay)');
    if (!(phone || '').trim() && !state.ad.contact.trim()) faltan.push('el teléfono del alumno');
    if (named.some((p) => !(p.desc || '').trim())) faltan.push('la descripción de los premios');
    const sinFoto = named.filter((p) => !state.prizeImages[p.id]).map((p) => p.name.trim());
    if (sinFoto.length) faltan.push('la foto de ' + sinFoto.join(', '));
    $('share-note').hidden = !faltan.length;
    $('share-note').textContent = faltan.length
      ? `Todavía falta cargar: ${faltan.join(', ')}. Se completa en "Datos para la publicidad" y en "Premios"; después volvé a abrir esta imagen.`
      : '';
    $('share-send').hidden = !(navigator.canShare && navigator.canShare({ files: [shareFile] }));
    if (!$('share').open) $('share').showModal();
  } catch (err) {
    showError(err);
  }
}

$('share-send').addEventListener('click', async () => {
  try {
    await navigator.share({ files: [shareFile], title: 'Bono Contribución' });
  } catch (err) {
    if (err.name !== 'AbortError') showError(err); // cancelar el menú de compartir no es un error
  }
});
$('share-download').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = shareUrl;
  a.download = shareFile.name;
  a.click();
});
$('share-close').addEventListener('click', () => $('share').close());

$('btn-assign-csv').addEventListener('click', () => {
  const lines = ['Alumno,Telefono,Numero,Estado'];
  for (const s of Object.values(state.students)) {
    for (const n of s.numbers) {
      const sale = state.sales[n];
      lines.push([s.name, s.phone || '', n, sale ? 'Vendido' : 'Sin vender']
        .map((v) => `"${v.replace(/"/g, '""')}"`).join(','));
    }
  }
  download('bono-asignaciones.csv', '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
});

/* ---------- Registrar venta ---------- */

// Lo que se escribió en "¿Quién vendió?": un alumno, venta directa o nada válido
function chosenSeller() {
  const text = $('f-student').value.trim().toLowerCase();
  if (text === DIRECT.toLowerCase()) return { mode: 'direct', id: null };
  const id = Object.keys(state.students).find((k) => state.students[k].name.toLowerCase() === text);
  return id ? { mode: 'student', id } : { mode: 'none', id: null };
}

// Llena una lista desplegable de vendedores sin perder lo que estaba elegido
function fillSellerSelect(select, names, extras = []) {
  const current = select.value;
  select.textContent = '';
  select.append(el('option', { value: '' }, 'Elegí quién vendió…'));
  names.forEach((n) => select.append(el('option', { value: n }, n)));
  extras.forEach(([value, label]) => select.append(el('option', { value }, label)));
  select.value = [...select.options].some((o) => o.value === current) ? current : '';
}

function renderSaleForm() {
  fillSellerSelect($('f-student'), sortedStudentIds().map((id) => state.students[id].name), [[DIRECT, DIRECT]]);
  renderChips();
}

function renderChips() {
  const { mode, id } = chosenSeller();
  const typed = $('f-student').value.trim();
  $('chips-wrap').hidden = mode !== 'student';
  $('direct-wrap').hidden = mode !== 'direct';
  $('seller-hint').textContent = mode !== 'none' ? ''
    : typed ? 'No hay ningún alumno con ese nombre.' : 'Elegí el alumno de la lista.';

  const chips = $('f-chips');
  chips.textContent = '';
  if (mode !== 'student') return;

  const free = state.students[id].numbers.filter((n) => !state.sales[n]);
  for (const n of [...picked]) if (!free.includes(n)) picked.delete(n);
  const q = $('f-filter').value.trim();
  const shown = q ? free.filter((n) => n.includes(q)) : free;
  const chosen = picked.size ? ` · elegidos: ${[...picked].sort().join(', ')}` : '';
  const reservados = free.filter((n) => state.reservations[n]).length;
  $('f-count').textContent = free.length
    ? `${free.length} disponibles${reservados ? ` (${reservados} reservados, en naranja)` : ''}${q ? ` · ${shown.length} coinciden con "${q}"` : ''}${chosen}`
    : 'A este alumno no le quedan números por vender.';
  for (const n of shown) {
    const reserva = state.reservations[n];
    const chip = el('button', { type: 'button', className: 'chip pick' + (picked.has(n) ? ' sel' : reserva ? ' reserved' : '') }, n);
    if (reserva) chip.title = `Reservado para ${reserva.buyer}`;
    chip.dataset.num = n;
    chips.append(chip);
  }
}

/* ---------- Monto de la venta y control del comprobante ---------- */

// Números elegidos en el formulario, sea de un alumno o venta directa
function selectedNumbers() {
  const { mode } = chosenSeller();
  if (mode === 'student') return [...picked].sort();
  if (mode === 'direct') return parseNumbers($('f-numbers').value).numbers || [];
  return [];
}

// El monto se muestra como $10.000 y su valor numérico queda en data-amount
function setAmount(value) {
  $('f-amount').dataset.amount = value || '';
  $('f-amount').value = value ? money(value) : '';
}

// El monto a cobrar se calcula solo (no se edita): la promoción rige por grupos de 3 números
function updateTotal() {
  const n = selectedNumbers().length;
  const expected = totalFor(n);
  const groups = Math.floor(n / PROMO_QTY);
  const detail = groups ? ` (${groups} promo${groups > 1 ? 's' : ''} de ${PROMO_QTY} por ${money(PROMO_PRICE)}${n % PROMO_QTY ? ` + ${n % PROMO_QTY} a ${money(PRICE)}` : ''})` : '';
  $('f-total').textContent = n
    ? `${n} número${n > 1 ? 's' : ''}${detail}. Se calcula solo: cada ${PROMO_QTY} números cuestan ${money(PROMO_PRICE)}.`
    : `Elegí los números: se calcula solo (cada ${PROMO_QTY} números cuestan ${money(PROMO_PRICE)}).`;
  setAmount(n ? expected : 0);
  showProofCheck();
}

// Lector de texto de imágenes (Tesseract.js): se baja recién cuando se adjunta un comprobante
let ocrLib;
function loadOcr() {
  ocrLib ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.0/tesseract.min.js';
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => { ocrLib = null; reject(new Error('sin conexión al lector')); };
    document.head.appendChild(s);
  });
  return ocrLib;
}

// Un solo lector reutilizado (crearlo cada vez tarda y gasta memoria); las lecturas se hacen de a una
let ocrWorker;
let ocrQueue = Promise.resolve();
function recognizeText(canvas, sparse = false) {
  const run = async () => {
    try {
      ocrWorker ||= loadOcr().then((T) => T.createWorker('eng'));
      const worker = await ocrWorker;
      await worker.setParameters({ tessedit_pageseg_mode: sparse ? '11' : '3' }); // 11: texto suelto, para montos grandes
      return (await worker.recognize(canvas)).data.text || '';
    } catch (err) {
      ocrWorker = null;
      throw err;
    }
  };
  const result = ocrQueue.then(run, run);
  ocrQueue = result.catch(() => {});
  return result;
}

// Busca montos en el texto: "$ 10.000,00", "ARS 10.000", "$4000", "10.000". Se ignoran fechas, teléfonos y números de operación.
function amountsIn(text) {
  const found = new Set();
  const withSeparators = '\\d{1,3}(?:[.\\s]\\d{3})+(?:,\\d{1,2})?'; // 10.000  10.000,00  10 000
  const dotted = '\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?'; // sin espacios: no confunde "4191375-1 089-6" con un monto
  const plain = '\\d+(?:,\\d{1,2})?'; // 10000  4000,50
  const re = new RegExp(`(?:\\$|ARS|AR\\$)\\s*(${withSeparators}|${plain})(?![\\d-])|(?:^|[^\\d.,-])(${dotted})(?![\\d.-])`, 'gim');
  // Las líneas con cuentas, CBU/CUIT o número de operación no tienen el monto
  const lines = text.split('\n').filter((l) => !/cuit|cuil|cbu|cvu|n[°º]|nro|operaci[oó]n|cuenta|\bca\b/i.test(l));
  for (const m of lines.join('\n').matchAll(re)) {
    const raw = (m[1] || m[2]).replace(/[.\s]/g, '').replace(',', '.');
    const value = parseFloat(raw);
    if (value >= 100 && value <= 10000000) found.add(value);
  }
  return [...found];
}

// ¿El monto esperado aparece en el texto, con o sin puntos ("10.000", "10000", "10 000")?
function textHasAmount(text, amount) {
  if (!amount) return false;
  const digits = String(Math.round(amount));
  const parts = [];
  for (let i = digits.length; i > 0; i -= 3) parts.unshift(digits.slice(Math.max(0, i - 3), i));
  const re = new RegExp(`(?:^|[^\\d])${parts.join('[.,\\s]?')}(?!\\d)`, 'm');
  return re.test(text);
}

// Comprobantes en PDF: se usa la primera hoja como imagen, así se lee, se guarda y se ve igual que una foto.
let pdfLib;
function loadPdfJs() {
  const base = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  pdfLib ||= new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = base + 'pdf.min.js';
    sc.onload = async () => {
      try {
        // el lector corre en un Worker: se baja el archivo y se arma localmente (un Worker no puede cargarse desde otro dominio)
        const code = await (await fetch(base + 'pdf.worker.min.js')).blob();
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(code);
        resolve(window.pdfjsLib);
      } catch (err) { pdfLib = null; reject(err); }
    };
    sc.onerror = () => { pdfLib = null; reject(new Error('sin conexión al lector de PDF')); };
    document.head.appendChild(sc);
  });
  return pdfLib;
}

const isPdf = (file) => file && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name));
const isProofFile = (file) => file && (file.type.startsWith('image/') || isPdf(file));
const asImageCache = new WeakMap();
// Devuelve el archivo tal cual si ya es una imagen; si es un PDF, una imagen JPG de su primera hoja
function asImage(file) {
  if (!isPdf(file)) return Promise.resolve(file);
  if (!asImageCache.has(file)) {
    asImageCache.set(file, (async () => {
      const lib = await loadPdfJs();
      const pdf = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
      const page = await pdf.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(3, 1800 / Math.max(base.width, base.height)) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const g = canvas.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: g, viewport }).promise;
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));
      return new File([blob], file.name.replace(/\.pdf$/i, '') + '.jpg', { type: 'image/jpeg' });
    })());
  }
  return asImageCache.get(file);
}

// El comprobante adjunto: { file, promise, amounts, failed }
let proofOcr = null;

function imageForOcr(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * k);
      canvas.height = Math.round(img.height * k);
      const g = canvas.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('imagen')); };
    img.src = url;
  });
}

function readProof(file) {
  const current = { file, amounts: null, text: '', failed: false };
  proofOcr = current;
  current.promise = (async () => {
    try {
      const canvas = await imageForOcr(await asImage(file));
      current.text = await recognizeText(canvas);
      current.amounts = amountsIn(current.text);
      if (!current.amounts.length) {
        // El monto suele ir arriba y en letra grande: se vuelve a leer solo esa parte, agrandada
        const top = document.createElement('canvas');
        const h = Math.round(canvas.height * 0.28);
        top.width = canvas.width * 2;
        top.height = h * 2;
        top.getContext('2d').drawImage(canvas, 0, 0, canvas.width, h, 0, 0, top.width, top.height);
        const more = await recognizeText(top, true);
        current.text += '\n' + more;
        current.amounts = amountsIn(current.text);
      }
    } catch (err) {
      current.failed = true;
    }
    if (proofOcr === current) showProofCheck();
  })();
  showProofCheck();
}

// Estado del control: 'leyendo' | 'ok' | 'distinto' | 'no_leido' | 'sin_comprobante'
function proofStatus() {
  if (!proofOcr) return { status: 'sin_comprobante' };
  if (!proofOcr.promise || (proofOcr.amounts === null && !proofOcr.failed)) return { status: 'leyendo' };
  const expected = Number($('f-amount').dataset.amount) || 0;
  if (proofOcr.failed) return { status: 'no_leido' };
  if (proofOcr.amounts.some((v) => Math.abs(v - expected) < 0.5) || textHasAmount(proofOcr.text, expected)) {
    return { status: 'ok', seen: expected };
  }
  if (!proofOcr.amounts.length) return { status: 'no_leido' };
  return { status: 'distinto', seen: proofOcr.amounts };
}

function showProofCheck() {
  const box = $('proof-check');
  const { status, seen } = proofStatus();
  const expected = Number($('f-amount').dataset.amount) || 0;
  const texts = {
    leyendo: ['info', 'Leyendo el comprobante…'],
    ok: ['ok', `✔ El comprobante muestra ${money(seen)}: coincide con el monto cobrado.`],
    distinto: ['warn', `⚠ El comprobante parece mostrar ${Array.isArray(seen) ? seen.slice(0, 3).map(money).join(' / ') : ''} y el monto cobrado es ${money(expected)}. Revisalo.`],
    no_leido: ['warn', 'No pude leer el monto del comprobante. Revisalo vos antes de guardar.'],
  };
  if (!texts[status]) { box.hidden = true; return; }
  box.hidden = false;
  box.className = 'proof-check ' + texts[status][0];
  box.textContent = texts[status][1];
}

$('f-numbers').addEventListener('input', () => updateTotal());
$('f-proof').addEventListener('change', () => {
  const file = $('f-proof').files[0];
  if (isProofFile(file)) readProof(file); else { proofOcr = null; showProofCheck(); }
});

$('f-student').addEventListener('input', () => { picked.clear(); $('f-filter').value = ''; renderChips(); updateTotal(); });
$('f-filter').addEventListener('input', () => {
  $('f-filter').value = $('f-filter').value.replace(/\D/g, '');
  renderChips();
});
$('f-chips').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip.pick');
  if (!chip) return;
  const n = chip.dataset.num;
  if (picked.has(n)) picked.delete(n); else picked.add(n);
  const reserva = state.reservations[n];
  if (reserva && picked.has(n)) { // reservado: se completan los datos de quien reservó
    if (!$('f-buyer').value.trim()) $('f-buyer').value = reserva.buyer || '';
    if (!$('f-phone').value.trim()) $('f-phone').value = reserva.phone || '';
  }
  renderChips();
  updateTotal();
});

$('sale-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('form-msg');
  const { mode, id } = chosenSeller();
  const owner = ownerMap();
  let numbers;

  if (mode === 'none') return setMsg(msg, 'Elegí quién vendió: escribí el nombre del alumno y elegilo de la lista.', 'error');
  if (mode === 'student') {
    numbers = [...picked].sort();
    if (!numbers.length) return setMsg(msg, 'Tocá al menos un número de la lista.', 'error');
  } else {
    const parsed = parseNumbers($('f-numbers').value);
    if (parsed.error) return setMsg(msg, parsed.error, 'error');
    numbers = parsed.numbers;
    const assigned = numbers.filter((n) => owner[n]);
    if (assigned.length) {
      return setMsg(msg, `Asignados a un alumno: ${assigned.join(', ')}. Elegí al alumno que lo vendió.`, 'error');
    }
  }
  const taken = numbers.filter((n) => state.sales[n]);
  if (taken.length) return setMsg(msg, `Ya vendidos: ${taken.join(', ')}. No se guardó nada.`, 'error');

  const buyer = $('f-buyer').value.trim();
  if (!buyer) return setMsg(msg, 'Falta el nombre de quien compró.', 'error');

  // Sin comprobante no hay venta
  const file = $('f-proof').files[0];
  if (!file) return setMsg(msg, 'Adjuntá el comprobante de pago: sin comprobante no se registra la venta.', 'error');
  if (!isProofFile(file)) return setMsg(msg, 'El comprobante tiene que ser una foto, una captura o un PDF.', 'error');

  // Monto de la venta: lo fija la promoción (grupos de 3) y se reparte entre los números
  const amount = totalFor(numbers.length);
  setAmount(amount);

  // Control del monto contra el comprobante (espera a que termine de leerlo)
  const submit = e.submitter;
  submit.disabled = true;
  setMsg(msg, 'Revisando el comprobante…');
  if (proofOcr && proofOcr.file === file && proofOcr.promise) await proofOcr.promise;
  const check = proofStatus();
  if (check.status === 'distinto' && !confirm(`El comprobante parece mostrar ${check.seen.slice(0, 3).map(money).join(' / ')} y el monto cobrado es ${money(amount)}. ¿Guardar igual?`)) {
    submit.disabled = false;
    return setMsg(msg, 'No se guardó: revisá el monto o el comprobante.', 'error');
  }
  const proofCheck = check.status === 'ok' || check.status === 'distinto' ? check.status : 'no_leido';

  setMsg(msg, 'Guardando…');
  const proofId = 'c' + Date.now();
  try {
    await putProof(proofId, await compressImage(await asImage(file)));
    const now = Date.now();
    // La transacción evita que dos personas vendan el mismo número a la vez
    await runTransaction(db, async (tx) => {
      const refs = numbers.map((n) => doc(db, 'sales', n));
      const snaps = await Promise.all(refs.map((r) => tx.get(r)));
      const already = numbers.filter((n, i) => snaps[i].exists());
      if (already.length) throw new Error(`Ya vendidos: ${already.join(', ')}.`);
      const base = Math.floor(amount / numbers.length);
      const extra = amount - base * numbers.length; // los pesos que sobran van de a uno a los primeros números
      numbers.forEach((n) => tx.delete(doc(db, 'reservations', n)));
      refs.forEach((ref, i) => tx.set(ref, {
        buyer,
        phone: $('f-phone').value.trim(),
        studentId: id,
        proofId,
        ts: now,
        price: base + (i < extra ? 1 : 0),
        saleTotal: amount,
        saleCount: numbers.length,
        proofCheck,
        proofSeen: proofOcr && Array.isArray(proofOcr.amounts) ? proofOcr.amounts.slice(0, 5) : [],
        by: auth.currentUser.email,
      }));
    });
  } catch (err) {
    deleteProof(proofId).catch(() => {});
    submit.disabled = false;
    return setMsg(msg, 'No se guardó la venta: ' + err.message, 'error');
  }
  submit.disabled = false;
  picked.clear();
  $('f-numbers').value = '';
  $('f-buyer').value = '';
  $('f-phone').value = '';
  $('f-proof').value = '';
  $('f-filter').value = '';
  proofOcr = null;
  updateTotal();
  setMsg(msg, `Venta guardada: ${numbers.join(', ')} (${money(amount)})`, 'ok');
});

// Reservar: aparta números para alguien sin comprobante todavía (no cuentan como vendidos)
$('btn-reserve').addEventListener('click', async () => {
  const msg = $('form-msg');
  const { mode, id } = chosenSeller();
  if (mode !== 'student') return setMsg(msg, 'Para reservar, elegí al alumno y tocá los números.', 'error');
  const numbers = [...picked].sort();
  if (!numbers.length) return setMsg(msg, 'Tocá al menos un número de la lista.', 'error');
  const buyer = $('f-buyer').value.trim();
  if (!buyer) return setMsg(msg, 'Para reservar, escribí el nombre de quien lo pide.', 'error');
  const ya = numbers.filter((n) => state.reservations[n] && state.reservations[n].buyer !== buyer);
  if (ya.length) return setMsg(msg, `Ya reservados para otra persona: ${ya.join(', ')}.`, 'error');
  try {
    await runTransaction(db, async (tx) => {
      const sales = await Promise.all(numbers.map((n) => tx.get(doc(db, 'sales', n))));
      const vendidos = numbers.filter((n, i) => sales[i].exists());
      if (vendidos.length) throw new Error(`Ya vendidos: ${vendidos.join(', ')}.`);
      numbers.forEach((n) => tx.set(doc(db, 'reservations', n), {
        studentId: id, buyer, phone: $('f-phone').value.trim(), ts: Date.now(), by: auth.currentUser.email,
      }));
    });
  } catch (err) {
    return setMsg(msg, 'No se reservó: ' + err.message, 'error');
  }
  picked.clear();
  $('f-buyer').value = '';
  $('f-phone').value = '';
  renderChips();
  updateTotal();
  setMsg(msg, `Reservado para ${buyer}: ${numbers.join(', ')}. Cuando pague, tocalo (naranja) y registrá la venta con el comprobante.`, 'ok');
});

/* ---------- Configuración (meta y premios) ---------- */

let configTimer;
function saveConfig() {
  clearTimeout(configTimer);
  configTimer = setTimeout(() => {
    setDoc(doc(db, 'config', 'main'), { goal: state.goal, prizes: state.prizes, ad: state.ad }).catch(showError);
  }, 500);
}

const isEditing = (node) => node.contains(document.activeElement);

// Campos de "Datos para la publicidad": clave en state.ad -> id del campo
const AD_FIELDS = { contact: 'ad-contact', alias: 'ad-alias', bank: 'ad-bank', drawDate: 'ad-date', drawNote: 'ad-note', promo: 'ad-promo', about: 'ad-about' };

function applyConfig(data) {
  state.goal = (data && data.goal) || 0;
  state.prizes = data && Array.isArray(data.prizes) ? data.prizes : defaultPrizes();
  state.ad = { ...defaultAd(), ...((data && data.ad) || {}) };
  if (document.activeElement !== $('goal')) $('goal').value = state.goal;
  for (const [key, id] of Object.entries(AD_FIELDS)) {
    if (document.activeElement !== $(id)) $(id).value = state.ad[key];
  }
  if (!isEditing($('prizes'))) renderPrizes();
}

for (const [key, id] of Object.entries(AD_FIELDS)) {
  $(id).addEventListener('input', () => { state.ad[key] = $(id).value; saveConfig(); });
}
$('goal').addEventListener('change', () => {
  state.goal = Math.max(0, Number($('goal').value) || 0);
  saveConfig();
  scheduleRender();
});

function renderPrizes() {
  const box = $('prizes');
  box.textContent = '';
  state.prizes.forEach((prize, i) => {
    const row = el('div', { className: 'prize-row' });
    const name = el('input', { type: 'text', className: 'prize-name', value: prize.name, placeholder: 'Nombre del premio' });
    const winner = el('input', { type: 'text', className: 'prize-winner', value: prize.winner, inputMode: 'numeric', maxLength: 4, placeholder: 'Ganador' });
    const result = el('span', { className: 'msg' });
    const remove = el('button', { type: 'button', className: 'danger' }, 'Quitar');

    // Foto del premio: se reduce y se guarda aparte, para no engordar el documento de configuración
    const media = el('div', { className: 'prize-media' });
    const pic = state.prizeImages[prize.id];
    if (pic) media.append(el('img', { className: 'prize-thumb', src: pic, alt: 'Foto de ' + (prize.name || 'premio') }));
    const pick = el('label', { className: 'file-btn' }, pic ? 'Cambiar foto' : 'Agregar foto');
    const file = el('input', { type: 'file', accept: 'image/*' });
    file.hidden = true;
    pick.append(file);
    media.append(pick);
    if (pic) {
      const drop = el('button', { type: 'button', className: 'danger' }, 'Quitar foto');
      drop.addEventListener('click', () => deleteDoc(doc(db, 'prizeImages', prize.id)).catch(showError));
      media.append(drop);
    }
    file.addEventListener('change', async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      if (!chosen.type.startsWith('image/')) return alert('Elegí una foto o una imagen.');
      try {
        await setDoc(doc(db, 'prizeImages', prize.id), { data: await compressImage(chosen, true) });
        saveConfig(); // asegura que el premio (y su id) queden guardados
      } catch (err) {
        showError(err);
      }
      if (document.activeElement) document.activeElement.blur();
      renderPrizes();
    });

    const showResult = () => {
      if (winner.value.length < 4) return setMsg(result, 'Sin sortear todavía');
      const sale = state.sales[winner.value];
      if (!sale) return setMsg(result, `El ${winner.value} no fue vendido: sin ganador.`, 'error');
      const who = sale.studentId ? ` (vendido por ${studentName(sale.studentId)})` : '';
      setMsg(result, `¡Ganó ${sale.buyer}!${sale.phone ? ' Tel: ' + sale.phone : ''}${who}`, 'ok');
    };
    // Cada guardado vuelve a llegar de Firebase como objetos nuevos: por eso se busca el premio
    // por su id en cada cambio, en vez de usar el objeto que había al dibujar la pantalla.
    const current = () => state.prizes.find((p) => p.id === prize.id);
    name.addEventListener('input', () => {
      const p = current();
      if (p) { p.name = name.value; saveConfig(); }
    });
    winner.addEventListener('input', () => {
      winner.value = winner.value.replace(/\D/g, '');
      const p = current();
      if (p) { p.winner = winner.value; saveConfig(); }
      showResult();
    });
    remove.addEventListener('click', () => {
      deleteDoc(doc(db, 'prizeImages', prize.id)).catch(() => {});
      state.prizes = state.prizes.filter((p) => p.id !== prize.id);
      saveConfig();
      renderPrizes();
    });
    const desc = el('input', { type: 'text', className: 'prize-desc', value: prize.desc || '',
      placeholder: 'Descripción (ej: Asus Vivobook 15.6", Core i3, 8 GB RAM, 128 GB SSD)' });
    desc.addEventListener('input', () => {
      const p = current();
      if (p) { p.desc = desc.value; saveConfig(); }
    });
    row.append(el('span', { className: 'prize-n' }, String(i + 1) + '°'), name, winner, remove, desc, media, result);
    box.append(row);
    showResult();
  });
}

$('btn-add-prize').addEventListener('click', () => {
  state.prizes.push({ id: 'p' + Date.now(), name: '', winner: '' });
  saveConfig();
  renderPrizes();
});

/* ---------- Grilla ---------- */

function renderGrid() {
  const grid = $('grid');
  grid.textContent = '';
  const owner = ownerMap();
  const start = currentBlock * BLOCK_SIZE;
  for (let i = start; i < start + BLOCK_SIZE; i++) {
    const num = pad(i);
    const sale = state.sales[num];
    const btn = el('button', { type: 'button', className: 'cell' }, num);
    btn.dataset.num = num;
    const reserva = !sale && state.reservations[num];
    if (sale) btn.classList.add('sold');
    else if (reserva) btn.classList.add('reserved');
    else if (owner[num]) btn.classList.add('assigned');
    btn.title = sale ? sale.buyer + ' · ' + studentName(sale.studentId)
      : reserva ? 'Reservado para ' + reserva.buyer + ' · ' + studentName(reserva.studentId)
      : owner[num] ? 'Asignado a ' + studentName(owner[num]) : 'Sin asignar';
    grid.append(btn);
  }
  $('blk-select').value = currentBlock;
}

$('grid').addEventListener('click', (e) => {
  const btn = e.target.closest('.cell');
  if (btn && state.sales[btn.dataset.num]) openDetail(btn.dataset.num);
});

for (let b = 0; b < TOTAL / BLOCK_SIZE; b++) {
  $('blk-select').append(el('option', { value: b }, `${pad(b * BLOCK_SIZE)} – ${pad(b * BLOCK_SIZE + BLOCK_SIZE - 1)}`));
}
$('blk-select').addEventListener('change', () => { currentBlock = Number($('blk-select').value); renderGrid(); });
$('blk-prev').addEventListener('click', () => { currentBlock = Math.max(0, currentBlock - 1); renderGrid(); });
$('blk-next').addEventListener('click', () => { currentBlock = Math.min(TOTAL / BLOCK_SIZE - 1, currentBlock + 1); renderGrid(); });

$('q-number').addEventListener('input', () => {
  const v = $('q-number').value.replace(/\D/g, '');
  $('q-number').value = v;
  if (v.length < 4) return setMsg($('q-result'), '');
  const sale = state.sales[v];
  const owner = ownerMap()[v];
  if (sale) setMsg($('q-result'), `Vendido a ${sale.buyer} (${studentName(sale.studentId)})`, 'error');
  else if (owner) setMsg($('q-result'), `Asignado a ${studentName(owner)}, sin vender.`, '');
  else setMsg($('q-result'), 'Sin asignar.', 'ok');
  currentBlock = Math.floor(Number(v) / BLOCK_SIZE);
  renderGrid();
});

/* ---------- Lista de ventas ---------- */

// Texto y color del control del monto de una venta
function checkLabel(s) {
  if (!s.proofId) return { kind: 'pending', text: 'Sin comprobante' };
  if (s.proofCheck === 'ok') return { kind: 'paid', text: 'Monto verificado' };
  if (s.proofCheck === 'distinto') return { kind: 'pending', text: 'Revisar monto' };
  if (s.proofCheck === 'no_leido') return { kind: 'pending', text: 'Monto sin verificar' };
  return { kind: 'paid', text: 'Con comprobante' };
}

function renderTable() {
  const text = $('filter').value.trim().toLowerCase();
  const rows = Object.keys(state.sales).sort().filter((num) => {
    const s = state.sales[num];
    return !text || [num, s.buyer, s.phone || '', studentName(s.studentId)].join(' ').toLowerCase().includes(text);
  });

  const body = $('sales-body');
  body.textContent = '';
  for (const num of rows.slice(0, MAX_ROWS)) {
    const s = state.sales[num];
    const tr = el('tr');
    // data-label: en el celular cada fila se muestra como una tarjeta con su título
    [num, s.buyer, s.phone || '', studentName(s.studentId), fmtDate(s.ts)].forEach((v, i) => {
      const td = el('td', {}, i === 2 && v.replace(/D/g, '').length >= 8 ? '' : v);
      if (i === 2 && !td.textContent && v) { // celular: se toca para llamar
        const a = el('a', { href: 'tel:' + v.replace(/[^d+]/g, '') }, v);
        td.append(a);
      }
      td.dataset.label = ['Número', 'Comprador/a', 'Celular del comprador', 'Vendedor/a', 'Fecha'][i];
      tr.append(td);
    });
    const tdState = el('td');
    tdState.dataset.label = 'Comprobante';
    const control = checkLabel(s);
    tdState.append(el('span', { className: 'badge ' + control.kind }, control.text));
    const tdAct = el('td');
    const view = el('button', { type: 'button' }, 'Ver');
    view.dataset.num = num;
    tdAct.append(view);
    tr.append(tdState, tdAct);
    body.append(tr);
  }
  $('list-note').textContent = rows.length > MAX_ROWS
    ? `Mostrando ${MAX_ROWS} de ${rows.length}. Usá el filtro para acotar.`
    : rows.length === 0 ? 'No hay ventas para mostrar.' : '';
}

$('filter').addEventListener('input', renderTable);
$('sales-body').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-num]');
  if (btn) openDetail(btn.dataset.num);
});

/* ---------- Detalle de venta ---------- */

let detailNum = null;

function openDetail(num) {
  const s = state.sales[num];
  if (!s) return;
  detailNum = num;
  $('d-title').textContent = 'Número ' + num;
  const info = $('d-info');
  info.textContent = '';
  const rows = [
    ['Comprador/a', s.buyer],
    ['Contacto', s.phone || '—'],
    ['Vendedor/a', studentName(s.studentId)],
    ['Fecha de venta', fmtDate(s.ts)],
    ['Monto de este número', money(priceOf(s))],
    ['Registrada por', s.by || '—'],
    ['Venta', s.saleCount ? `${money(s.saleTotal)} por ${s.saleCount} número${s.saleCount > 1 ? 's' : ''}` : money(priceOf(s))],
    ['Control del monto', checkLabel(s).text + (s.proofCheck === 'distinto' && s.proofSeen && s.proofSeen.length ? ` (el comprobante muestra ${s.proofSeen.slice(0, 3).map(money).join(' / ')})` : '')],
    ['Comprobante', s.proofId ? 'Adjunto' : 'Sin comprobante'],
  ];
  for (const [label, value] of rows) info.append(el('dt', {}, label), el('dd', {}, value));

  const img = $('d-proof');
  img.hidden = true;
  img.removeAttribute('src');
  if (s.proofId) {
    getProof(s.proofId).then((url) => {
      if (url && detailNum === num) { img.src = url; img.hidden = false; }
    }).catch(() => {});
  }
  $('detail').showModal();
}

$('d-delete').addEventListener('click', async () => {
  if (!confirm(`¿Eliminar la venta del ${detailNum}? El número volverá a quedar disponible.`)) return;
  const num = detailNum;
  const { proofId } = state.sales[num];
  try {
    await deleteDoc(doc(db, 'sales', num));
    // el mismo comprobante puede respaldar varios números de una misma compra
    const stillUsed = Object.entries(state.sales).some(([n, s]) => n !== num && s.proofId === proofId);
    if (proofId && !stillUsed) await deleteProof(proofId);
  } catch (err) {
    showError(err);
  }
  $('detail').close();
});

// Corregir el nombre o el celular del comprador (si tiene otras compras con los mismos datos, se ofrece cambiarlas juntas)
$('d-edit').addEventListener('click', async () => {
  const num = detailNum;
  const s = state.sales[num];
  if (!s) return;
  const buyer = prompt('Nombre de quien compró:', s.buyer || '');
  if (buyer === null) return;
  const phone = prompt('Celular o contacto:', s.phone || '');
  if (phone === null) return;
  const name = buyer.trim(), tel = phone.trim();
  if (!name) return alert('Falta el nombre de quien compró.');
  if (tel && tel.replace(/D/g, '').length < 8) return alert('Ese celular parece incompleto (al menos 8 números).');
  let targets = [num];
  const same = Object.keys(state.sales).filter((n) => n !== num && state.sales[n].buyer === s.buyer && (state.sales[n].phone || '') === (s.phone || ''));
  if (same.length && confirm(`${name} tiene otras ${same.length} compra${same.length > 1 ? 's' : ''} con los datos anteriores. ¿Cambiarlas también?`)) targets = [num, ...same];
  try {
    await Promise.all(targets.map((n) => setDoc(doc(db, 'sales', n), { buyer: name, phone: tel }, { merge: true })));
  } catch (err) {
    return showError(err);
  }
  $('detail').close();
  openDetail(num);
});

$('d-close').addEventListener('click', () => $('detail').close());

/* ---------- Gastos ---------- */

// La fecha se guarda como AAAA-MM-DD y se muestra como DD/MM/AAAA
const fmtDay = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');
const today = () => new Date().toLocaleDateString('sv-SE');
$('g-date').value = today();

function renderExpenses() {
  const body = $('expenses-body');
  body.textContent = '';
  const ids = Object.keys(state.expenses).sort((a, b) =>
    (state.expenses[b].date || '').localeCompare(state.expenses[a].date || '') || (state.expenses[b].ts || 0) - (state.expenses[a].ts || 0));
  for (const id of ids) {
    const g = state.expenses[id];
    const tr = el('tr');
    [fmtDay(g.date), g.concept, money(g.amount), g.paidBy || '—'].forEach((v, i) => {
      const td = el('td', {}, v);
      td.dataset.label = ['Fecha', 'Concepto', 'Monto', 'Pagó'][i];
      tr.append(td);
    });
    const tdAct = el('td');
    const view = el('button', { type: 'button' }, 'Ver');
    view.dataset.id = id;
    tdAct.append(view);
    tr.append(tdAct);
    body.append(tr);
  }
  $('g-total').textContent = ids.length
    ? `${ids.length} gasto${ids.length > 1 ? 's' : ''} · Total gastado: ${money(totalSpent())}`
    : 'Todavía no hay gastos cargados.';
}

$('expense-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('g-msg');
  const concept = $('g-concept').value.trim();
  const amount = Math.round(Number($('g-amount').value));
  const date = $('g-date').value;
  if (!concept) return setMsg(msg, 'Falta el concepto.', 'error');
  if (!Number.isFinite(amount) || amount < 1) return setMsg(msg, 'Poné un monto mayor a 0.', 'error');
  if (!date) return setMsg(msg, 'Falta la fecha.', 'error');
  const file = $('g-proof').files[0];
  if (file && !isProofFile(file)) return setMsg(msg, 'El comprobante tiene que ser una foto, una captura o un PDF.', 'error');

  const submit = e.submitter || e.target.querySelector('button[type=submit]');
  submit.disabled = true;
  setMsg(msg, 'Guardando…');
  const id = 'g' + Date.now();
  const proofId = file ? 'g' + id : '';
  try {
    if (file) await putProof(proofId, await compressImage(await asImage(file)));
    await setDoc(doc(db, 'expenses', id), {
      concept, amount, date, paidBy: $('g-by').value.trim(), proofId, ts: Date.now(), by: auth.currentUser.email,
    });
  } catch (err) {
    if (proofId) deleteProof(proofId).catch(() => {});
    submit.disabled = false;
    return setMsg(msg, 'No se guardó el gasto: ' + err.message, 'error');
  }
  submit.disabled = false;
  $('g-concept').value = '';
  $('g-amount').value = '';
  $('g-by').value = '';
  $('g-proof').value = '';
  setMsg(msg, `Gasto guardado: ${concept} (${money(amount)})`, 'ok');
});

let expenseNum = null;
function openExpense(id) {
  const g = state.expenses[id];
  if (!g) return;
  expenseNum = id;
  $('g-title').textContent = g.concept;
  const info = $('g-info');
  info.textContent = '';
  [['Monto', money(g.amount)], ['Fecha', fmtDay(g.date)], ['Pagó', g.paidBy || '—'], ['Registrado por', g.by || '—'],
    ['Comprobante', g.proofId ? 'Adjunto' : 'Sin comprobante']].forEach(([label, value]) => info.append(el('dt', {}, label), el('dd', {}, value)));
  const img = $('g-img');
  img.hidden = true;
  img.removeAttribute('src');
  if (g.proofId) {
    getProof(g.proofId).then((url) => { if (url && expenseNum === id) { img.src = url; img.hidden = false; } }).catch(() => {});
  }
  if (!$('expense-detail').open) $('expense-detail').showModal();
}

$('expenses-body').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-id]');
  if (btn) openExpense(btn.dataset.id);
});

$('g-edit').addEventListener('click', async () => {
  const id = expenseNum;
  const g = state.expenses[id];
  if (!g) return;
  const concept = prompt('Concepto:', g.concept);
  if (concept === null) return;
  const amountText = prompt('Monto ($):', String(g.amount));
  if (amountText === null) return;
  const amount = Math.round(Number(amountText.replace(/[^\d.]/g, '')));
  if (!concept.trim()) return alert('Falta el concepto.');
  if (!Number.isFinite(amount) || amount < 1) return alert('Poné un monto mayor a 0.');
  try {
    await setDoc(doc(db, 'expenses', id), { concept: concept.trim(), amount }, { merge: true });
  } catch (err) {
    return showError(err);
  }
  openExpense(id);
});

$('g-delete').addEventListener('click', async () => {
  const id = expenseNum;
  const g = state.expenses[id];
  if (!g || !confirm(`¿Eliminar el gasto "${g.concept}" (${money(g.amount)})?`)) return;
  try {
    await deleteDoc(doc(db, 'expenses', id));
    if (g.proofId) await deleteProof(g.proofId);
  } catch (err) {
    showError(err);
  }
  $('expense-detail').close();
});

$('g-close').addEventListener('click', () => $('expense-detail').close());

/* ---------- Entradas (pulseras de la peña) ---------- */

const sellerKey = (name) => name.trim().toLowerCase();
const DELIVERY = { pulsera: '✅ Pulsera entregada', puerta: '🚪 Entra en puerta' };
const deliveryLabel = (t) => DELIVERY[t.delivery] || '—';
const OTHER_SELLER = '__otra__';

// Total por vendedor (sin distinguir mayúsculas), del que más vendió al que menos
function ticketTotals() {
  const map = new Map();
  for (const t of Object.values(state.tickets)) {
    const key = sellerKey(t.seller || '');
    if (!key) continue;
    const row = map.get(key) || { name: t.seller.trim(), qty: 0, amount: 0 };
    row.qty += Number(t.qty) || 0;
    row.amount += (Number(t.qty) || 0) * ticketPriceOf(t);
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'es'));
}

function renderTickets() {
  const totals = ticketTotals();
  const sold = totals.reduce((t, r) => t + r.qty, 0);
  const total = state.ticketsTotal;
  $('e-vendidas').textContent = sold;
  $('e-vendedores').textContent = totals.length;
  $('e-recaudado').textContent = money(ticketsRevenue());
  $('e-quedan-box').hidden = !(total > 0);
  $('e-quedan').textContent = Math.max(0, total - sold);
  $('e-bar-box').hidden = !(total > 0);
  if (total > 0) {
    $('e-bar').style.width = Math.min(100, sold / total * 100) + '%';
    $('e-lbl').textContent = `${sold} de ${total}${sold > total ? ' (se pasó del total)' : ''}`;
  }
  if (document.activeElement !== $('e-total')) $('e-total').value = total || '';
  if (document.activeElement !== $('e-price')) $('e-price').value = state.ticketsPrice;
  const byDelivery = (kind) => Object.values(state.tickets).filter((t) => t.delivery === kind).reduce((n, t) => n + (Number(t.qty) || 0), 0);
  $('e-pulseras').textContent = byDelivery('pulsera');
  $('e-puerta').textContent = byDelivery('puerta');

  // lista de vendedores: los mismos alumnos que en las rifas, más quienes ya vendieron entradas
  const seen = new Set();
  const names = [...sortedStudentIds().map((id) => state.students[id].name), ...totals.map((r) => r.name)]
    .filter((n) => { const k = sellerKey(n); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.localeCompare(b, 'es'));
  fillSellerSelect($('e-seller'), names, [[OTHER_SELLER, '➕ Otra persona (escribir nombre)']]);
  $('e-seller-other').hidden = $('e-seller').value !== OTHER_SELLER;

  // por vendedor, con barra relativa al que más vendió
  const ul = $('e-totals');
  ul.textContent = '';
  const max = Math.max(1, ...totals.map((r) => r.qty));
  for (const r of totals) {
    const li = el('li', { className: 'e-total' });
    const right = el('div', { className: 'e-right' });
    right.append(el('b', { className: 'e-qty' }, String(r.qty)), el('small', { className: 'e-amount' }, money(r.amount)));
    li.append(el('span', { className: 'e-name' }, r.name), right);
    const bar = el('div', { className: 'e-minibar' });
    bar.append(el('div', { className: 'e-minifill' }));
    bar.firstChild.style.width = Math.round(r.qty / max * 100) + '%';
    li.append(bar);
    ul.append(li);
  }
  if (!totals.length) ul.append(el('li', { className: 'hint' }, 'Todavía no se vendió ninguna entrada.'));

  // entradas vendidas, de la más nueva a la más vieja (con búsqueda y filtro)
  const body = $('tickets-body');
  body.textContent = '';
  const query = $('e-search').value.trim().toLowerCase();
  const filter = $('e-filter').value;
  const all = Object.keys(state.tickets).sort((a, b) => (state.tickets[b].ts || 0) - (state.tickets[a].ts || 0));
  const ids = all.filter((id) => {
    const t = state.tickets[id];
    if (filter && t.delivery !== filter) return false;
    return !query || `${t.buyer || ''} ${t.seller || ''}`.toLowerCase().includes(query);
  });
  for (const id of ids) {
    const t = state.tickets[id];
    const tr = el('tr');
    [fmtDate(t.ts), t.seller, t.buyer || '—', String(t.qty), deliveryLabel(t), money((Number(t.qty) || 0) * ticketPriceOf(t))].forEach((v, i) => {
      const td = el('td', {}, v);
      td.dataset.label = ['Fecha', 'Vendedor/a', 'Comprador/a', 'Cantidad', 'Entrega', 'Importe'][i];
      if (i === 4 && t.delivery) td.className = 'e-tag ' + t.delivery;
      tr.append(td);
    });
    const tdAct = el('td');
    if (t.delivery === 'puerta') {
      const give = el('button', { type: 'button', className: 'primary' }, 'Dar pulsera');
      give.dataset.id = id; give.dataset.act = 'give';
      tdAct.append(give, ' ');
    }
    const edit = el('button', { type: 'button' }, 'Editar');
    edit.dataset.id = id; edit.dataset.act = 'edit';
    const del = el('button', { type: 'button', className: 'danger' }, 'Borrar');
    del.dataset.id = id; del.dataset.act = 'del';
    tdAct.append(edit, ' ', del);
    tr.append(tdAct);
    body.append(tr);
  }
  if (!ids.length && all.length) {
    const tr = el('tr');
    tr.append(el('td', { colSpan: 7, className: 'hint' }, 'No hay entradas que coincidan.'));
    body.append(tr);
  }
  $('e-count').textContent = all.length ? `Mostrando ${ids.length} de ${all.length} venta${all.length > 1 ? 's' : ''}` : '';
}

$('ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('e-msg');
  const seller = ($('e-seller').value === OTHER_SELLER ? $('e-seller-other').value : $('e-seller').value).trim();
  const buyer = $('e-buyer').value.trim();
  const qty = Math.round(Number($('e-qty').value));
  const delivery = document.querySelector('input[name="e-delivery"]:checked')?.value;
  if (!seller) return setMsg(msg, 'Falta el nombre de quien vendió.', 'error');
  if (!buyer) return setMsg(msg, 'Falta el nombre de quien compró.', 'error');
  if (!Number.isFinite(qty) || qty < 1) return setMsg(msg, 'Poné una cantidad de 1 o más.', 'error');
  if (!delivery) return setMsg(msg, 'Elegí si se le dio la pulsera o entra en puerta.', 'error');
  // si ya existe con otras mayúsculas, se usa el nombre ya cargado
  const known = ticketTotals().find((r) => sellerKey(r.name) === sellerKey(seller));
  try {
    await setDoc(doc(db, 'tickets', 'e' + Date.now()), { seller: known ? known.name : seller, buyer, delivery, qty, price: state.ticketsPrice || TICKET_PRICE_DEFAULT, ts: Date.now(), by: auth.currentUser.email });
  } catch (err) {
    return showError(err);
  }
  $('e-buyer').value = '';
  $('e-seller-other').value = '';
  $('e-qty').value = '1';
  document.querySelectorAll('input[name="e-delivery"]').forEach((r) => { r.checked = false; });
  setMsg(msg, `Guardada: ${qty} entrada${qty > 1 ? 's' : ''} para ${buyer}, vendida${qty > 1 ? 's' : ''} por ${known ? known.name : seller} (${money(qty * (state.ticketsPrice || TICKET_PRICE_DEFAULT))}) · ${DELIVERY[delivery]}.`, 'ok');
  $('e-buyer').focus();
});

$('e-price').addEventListener('change', async () => {
  const price = Math.round(Number($('e-price').value) || 0);
  if (price < 1) { $('e-price').value = state.ticketsPrice; return; }
  try {
    await setDoc(doc(db, 'config', 'entradas'), { price }, { merge: true });
  } catch (err) {
    showError(err);
  }
});

$('e-search').addEventListener('input', renderTickets);
$('e-seller').addEventListener('change', () => {
  const other = $('e-seller').value === OTHER_SELLER;
  $('e-seller-other').hidden = !other;
  $('e-seller-other').required = other;
  if (other) $('e-seller-other').focus();
});
$('e-filter').addEventListener('change', renderTickets);

$('e-total').addEventListener('change', async () => {
  const total = Math.max(0, Math.round(Number($('e-total').value) || 0));
  try {
    await setDoc(doc(db, 'config', 'entradas'), { total }, { merge: true });
  } catch (err) {
    showError(err);
  }
});

$('tickets-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  const t = state.tickets[id];
  if (!t) return;
  if (btn.dataset.act === 'del') {
    if (!confirm(`¿Borrar esta venta? (${t.buyer ? t.buyer + ', ' : ''}vendida por ${t.seller}: ${t.qty})`)) return;
    return deleteDoc(doc(db, 'tickets', id)).catch(showError);
  }
  if (btn.dataset.act === 'give') {
    if (!confirm(`¿Confirmás que ${t.buyer || 'esta persona'} ya recibió ${t.qty > 1 ? 'las pulseras' : 'la pulsera'}?`)) return;
    return setDoc(doc(db, 'tickets', id), { delivery: 'pulsera' }, { merge: true }).catch(showError);
  }
  const buyer = prompt('Nombre de quien compró:', t.buyer || '');
  if (buyer === null) return;
  const text = prompt(`Cantidad de entradas:`, String(t.qty));
  if (text === null) return;
  const qty = Math.round(Number(text));
  if (!Number.isFinite(qty) || qty < 1) return alert('Poné una cantidad de 1 o más.');
  const giveText = prompt('Entrega: escribí 1 si se le dio la pulsera, o 2 si entra en puerta.', t.delivery === 'puerta' ? '2' : t.delivery === 'pulsera' ? '1' : '');
  if (giveText === null) return;
  const delivery = { 1: 'pulsera', 2: 'puerta' }[giveText.trim()] || t.delivery || null;
  setDoc(doc(db, 'tickets', id), { buyer: buyer.trim(), qty, delivery }, { merge: true }).catch(showError);
});

/* ---------- Tareas ---------- */

const TASK_STATES = [
  ['pendiente', 'Pendiente', 'pending'],
  ['señada', 'Señada', 'seña'],
  ['hecha', 'Hecha', 'paid'],
  ['cancelada', 'Cancelada', 'cancel'],
];
const taskLabel = (st) => (TASK_STATES.find((t) => t[0] === st) || TASK_STATES[0])[1];
let taskTab = 'todas'; // pestaña elegida: todas o un estado
let taskList = '';     // lista elegida ('' = todas)
const openTasks = new Set(); // tareas con el checklist desplegado
const subDrafts = {};        // texto a medio escribir en "agregar ítem", por tarea
const subsOf = (t) => (Array.isArray(t.subtasks) ? t.subtasks : []);
const saveSubs = (id, subs) => setDoc(doc(db, 'tasks', id), { subtasks: subs }, { merge: true }).catch(showError);

const taskLists = () => [...new Set(Object.values(state.tasks).map((t) => t.list).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));

function renderTasks() {
  // listas conocidas: sugerencias del formulario y filtro
  const lists = taskLists();
  const datalist = $('k-lists');
  datalist.textContent = '';
  lists.forEach((l) => datalist.append(el('option', { value: l })));
  const sel = $('k-filter-list');
  if (taskList && !lists.includes(taskList)) taskList = '';
  sel.textContent = '';
  sel.append(el('option', { value: '' }, 'Todas las listas'));
  lists.forEach((l) => sel.append(el('option', { value: l }, l)));
  sel.value = taskList;

  const inList = Object.entries(state.tasks).filter(([, t]) => !taskList || t.list === taskList);
  const count = (st) => inList.filter(([, t]) => (t.status || 'pendiente') === st).length;

  // pestañas por estado, con su cantidad
  const tabs = $('k-tabs');
  tabs.textContent = '';
  [['todas', 'Todas', inList.length], ...TASK_STATES.map(([v, label]) => [v, label + 's', count(v)])].forEach(([v, label, n]) => {
    const b = el('button', { type: 'button', className: 'tab' + (taskTab === v ? ' active' : '') }, `${label} (${n})`);
    b.dataset.tab = v;
    tabs.append(b);
  });

  const order = Object.fromEntries(TASK_STATES.map(([v], i) => [v, i]));
  const shown = inList
    .filter(([, t]) => taskTab === 'todas' || (t.status || 'pendiente') === taskTab)
    .sort((a, b) => (order[a[1].status || 'pendiente'] - order[b[1].status || 'pendiente']) || (a[1].ts || 0) - (b[1].ts || 0));

  const ul = $('tasks');
  ul.textContent = '';
  for (const [id, t] of shown) {
    const st = t.status || 'pendiente';
    const li = el('li', { className: 'task ' + st });
    const head = el('div', { className: 'task-head' });
    head.append(el('span', { className: 'task-title' }, t.title));
    const select = el('select', { className: 'task-state' });
    select.dataset.id = id;
    TASK_STATES.forEach(([v, label]) => select.append(el('option', { value: v }, label)));
    select.value = st;
    head.append(select);
    li.append(head);
    const meta = [t.list, t.owner ? 'Responsable: ' + t.owner : ''].filter(Boolean).join(' · ');
    if (meta) li.append(el('div', { className: 'task-meta' }, meta));
    if (t.note) li.append(el('div', { className: 'task-note' }, t.note));

    const subs = subsOf(t);
    const doneCount = subs.filter((x) => x.d).length;
    const toggle = el('button', { type: 'button', className: 'sub-toggle' },
      (openTasks.has(id) ? '▾ ' : '▸ ') + 'Checklist' + (subs.length ? ` (${doneCount}/${subs.length})` : ''));
    toggle.dataset.id = id; toggle.dataset.act = 'toggle';
    li.append(toggle);
    if (subs.length) {
      const bar = el('div', { className: 'sub-bar' });
      bar.append(el('div', { className: 'sub-fill' }));
      bar.firstChild.style.width = Math.round(doneCount / subs.length * 100) + '%';
      li.append(bar);
    }
    if (openTasks.has(id)) {
      const box = el('div', { className: 'subtasks' });
      subs.forEach((x, i) => {
        const row = el('label', { className: 'sub' + (x.d ? ' done' : '') });
        const cb = el('input', { type: 'checkbox', checked: Boolean(x.d), className: 'sub-check' });
        cb.dataset.id = id; cb.dataset.i = i;
        const del = el('button', { type: 'button', className: 'sub-del', title: 'Quitar ítem' }, '✕');
        del.dataset.id = id; del.dataset.i = i; del.dataset.act = 'sub-del';
        row.append(cb, el('span', {}, x.t), del);
        box.append(row);
      });
      const add = el('div', { className: 'sub-add' });
      const input = el('input', { type: 'text', className: 'sub-input', placeholder: 'Agregar ítem…', maxLength: 120, value: subDrafts[id] || '' });
      input.dataset.id = id;
      const btn = el('button', { type: 'button' }, 'Agregar');
      btn.dataset.id = id; btn.dataset.act = 'sub-add';
      add.append(input, btn);
      box.append(add);
      li.append(box);
    }
    const actions = el('div', { className: 'task-actions' });
    const edit = el('button', { type: 'button' }, 'Editar');
    edit.dataset.id = id; edit.dataset.act = 'edit';
    const del = el('button', { type: 'button', className: 'danger' }, 'Borrar');
    del.dataset.id = id; del.dataset.act = 'del';
    actions.append(edit, del);
    li.append(actions);
    ul.append(li);
  }
  const total = Object.keys(state.tasks).length;
  $('k-count').textContent = total
    ? `${shown.length} de ${inList.length} tarea${inList.length === 1 ? '' : 's'}`
    : 'Todavía no hay tareas. Agregá la primera arriba, o importá una lista pegada.';
}

$('task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('k-title').value.trim();
  if (!title) return;
  try {
    await setDoc(doc(db, 'tasks', 'k' + Date.now()), {
      title, list: $('k-list').value.trim(), owner: $('k-owner').value.trim(), note: $('k-note').value.trim(),
      subtasks: $('k-subs').value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((t) => ({ t: t.slice(0, 120), d: false })),
      status: 'pendiente', ts: Date.now(), by: auth.currentUser.email,
    });
  } catch (err) {
    return showError(err);
  }
  $('k-subs').value = '';
  $('k-title').value = '';
  $('k-owner').value = '';
  $('k-note').value = '';
  $('k-title').focus();
});

$('k-filter-list').addEventListener('change', () => { taskList = $('k-filter-list').value; renderTasks(); });
$('k-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  taskTab = b.dataset.tab;
  renderTasks();
});

$('tasks').addEventListener('change', async (e) => {
  const cb = e.target.closest('input.sub-check');
  if (cb) {
    const subs = subsOf(state.tasks[cb.dataset.id] || {}).map((x) => ({ ...x }));
    if (subs[cb.dataset.i]) subs[cb.dataset.i].d = cb.checked;
    return saveSubs(cb.dataset.id, subs);
  }
  const sel = e.target.closest('select.task-state');
  if (!sel) return;
  try {
    await setDoc(doc(db, 'tasks', sel.dataset.id), { status: sel.value }, { merge: true });
  } catch (err) {
    showError(err);
  }
});

$('tasks').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  const t = state.tasks[id];
  if (!t) return;
  if (btn.dataset.act === 'toggle') {
    if (openTasks.has(id)) openTasks.delete(id); else openTasks.add(id);
    return renderTasks();
  }
  if (btn.dataset.act === 'sub-add') return addSubtask(id);
  if (btn.dataset.act === 'sub-del') {
    const subs = subsOf(t).filter((_, i) => i !== Number(btn.dataset.i));
    return saveSubs(id, subs);
  }
  if (btn.dataset.act === 'del') {
    if (!confirm(`¿Borrar la tarea "${t.title}"?`)) return;
    return deleteDoc(doc(db, 'tasks', id)).catch(showError);
  }
  const title = prompt('Tarea:', t.title);
  if (title === null) return;
  const note = prompt('Nota (podés dejarla vacía):', t.note || '');
  if (note === null) return;
  const owner = prompt('Responsable (podés dejarlo vacío):', t.owner || '');
  if (owner === null) return;
  if (!title.trim()) return alert('La tarea no puede quedar sin texto.');
  setDoc(doc(db, 'tasks', id), { title: title.trim(), note: note.trim(), owner: owner.trim() }, { merge: true }).catch(showError);
});

function addSubtask(id) {
  const input = document.querySelector(`#tasks input.sub-input[data-id="${id}"]`);
  const text = input ? input.value.trim() : '';
  if (!text) return;
  const subs = subsOf(state.tasks[id] || {}).map((x) => ({ ...x }));
  subs.push({ t: text.slice(0, 120), d: false });
  subDrafts[id] = '';
  saveSubs(id, subs);
}
$('tasks').addEventListener('input', (e) => {
  if (e.target.matches('input.sub-input')) subDrafts[e.target.dataset.id] = e.target.value;
});
$('tasks').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input.sub-input')) { e.preventDefault(); addSubtask(e.target.dataset.id); }
});

// Importar: una tarea por renglón numerado ("1- Fecha", "2) Sonido", "3. Parrilla")
$('k-import').addEventListener('click', async () => {
  const msg = $('k-import-msg');
  const items = [];
  for (const raw of $('k-import-text').value.split(/\r?\n/)) {
    const line = raw.trim();
    const numbered = line.match(/^\d+\s*[-.)–]\s*(.+)$/);
    const bullet = line.match(/^[-•*·]\s+(.+)$/);
    if (numbered) items.push({ title: numbered[1].trim(), subs: [] });
    else if (bullet && items.length) items[items.length - 1].subs.push({ t: bullet[1].trim().slice(0, 120), d: false });
  }
  const lines = items.map((it) => it.title);
  if (!lines.length) return setMsg(msg, 'No encontré renglones numerados (ej: "1- Fecha").', 'error');
  const list = $('k-import-list').value.trim();
  const base = Date.now();
  try {
    await runBatched(lines.map((title, i) => (b) => b.set(doc(db, 'tasks', 'k' + (base + i)), {
      title: title.slice(0, 120), list, owner: '', note: title.length > 120 ? title : '', subtasks: items[i].subs, status: 'pendiente', ts: base + i, by: auth.currentUser.email,
    })));
  } catch (err) {
    return setMsg(msg, 'No se importó: ' + err.message, 'error');
  }
  $('k-import-text').value = '';
  setMsg(msg, `Se importaron ${lines.length} tareas${list ? ' a la lista "' + list + '"' : ''}.`, 'ok');
});

/* ---------- Exportar / respaldo ---------- */

$('btn-csv').addEventListener('click', () => {
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['Numero,Comprador,Contacto,Vendedor,Fecha venta,Precio,Comprobante,Registrada por'];
  for (const num of Object.keys(state.sales).sort()) {
    const s = state.sales[num];
    lines.push([num, s.buyer, s.phone, studentName(s.studentId), fmtDate(s.ts), priceOf(s), s.proofId ? 'Si' : 'No', s.by]
      .map(quote).join(','));
  }
  download('bono-ventas.csv', '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
});

$('btn-csv-entradas').addEventListener('click', () => {
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['Fecha,Vendedor/a,Comprador/a,Cantidad,Entrega,Importe'];
  const rows = Object.values(state.tickets).sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const t of rows) lines.push([fmtDate(t.ts), t.seller, t.buyer || '', t.qty, { pulsera: 'Pulsera entregada', puerta: 'Entra en puerta' }[t.delivery] || '', (Number(t.qty) || 0) * ticketPriceOf(t)].map(quote).join(','));
  download('bono-entradas.csv', '\ufeff' + lines.join('\r\n'), 'text/csv;charset=utf-8');
});

$('btn-csv-gastos').addEventListener('click', () => {
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['Fecha,Concepto,Monto,Pago,Comprobante,Registrado por'];
  for (const g of Object.values(state.expenses).sort((a, b) => (a.date || '').localeCompare(b.date || ''))) {
    lines.push([fmtDay(g.date), g.concept, g.amount, g.paidBy, g.proofId ? 'Si' : 'No', g.by].map(quote).join(','));
  }
  download('bono-gastos.csv', '\ufeff' + lines.join('\r\n'), 'text/csv;charset=utf-8');
});

$('btn-backup').addEventListener('click', async () => {
  try {
    const data = {
      goal: state.goal, prizes: state.prizes, ad: state.ad,
      students: state.students, sales: state.sales, expenses: state.expenses, tasks: state.tasks, tickets: state.tickets, ticketsTotal: state.ticketsTotal, ticketsPrice: state.ticketsPrice, proofs: await allProofs(),
    };
    download('bono-respaldo.json', JSON.stringify(data), 'application/json');
  } catch (e) {
    alert('No se pudo armar el respaldo: ' + e.message);
  }
});

// Firestore admite 500 operaciones por lote
async function runBatched(ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach((op) => op(batch));
    await batch.commit();
  }
}

$('btn-restore').addEventListener('click', () => $('file-restore').click());
$('file-restore').addEventListener('change', async () => {
  const file = $('file-restore').files[0];
  $('file-restore').value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data.sales !== 'object' || typeof data.students !== 'object') throw new Error('formato');
    if (!confirm('Esto reemplaza los datos de TODOS con los del respaldo. ¿Continuar?')) return;
    const oldProofs = (await getDocs(collection(db, 'proofs'))).docs.map((d) => d.id);
    const ops = [];
    for (const n of Object.keys(state.sales)) ops.push((b) => b.delete(doc(db, 'sales', n)));
    for (const id of Object.keys(state.students)) ops.push((b) => b.delete(doc(db, 'students', id)));
    for (const id of Object.keys(state.expenses)) ops.push((b) => b.delete(doc(db, 'expenses', id)));
    for (const id of Object.keys(state.tasks)) ops.push((b) => b.delete(doc(db, 'tasks', id)));
    for (const id of Object.keys(state.tickets)) ops.push((b) => b.delete(doc(db, 'tickets', id)));
    for (const id of oldProofs) ops.push((b) => b.delete(doc(db, 'proofs', id)));
    for (const [n, s] of Object.entries(data.sales)) ops.push((b) => b.set(doc(db, 'sales', n), s));
    for (const [id, s] of Object.entries(data.students)) ops.push((b) => b.set(doc(db, 'students', id), s));
    for (const [id, g] of Object.entries(data.expenses || {})) ops.push((b) => b.set(doc(db, 'expenses', id), g));
    for (const [id, t] of Object.entries(data.tasks || {})) ops.push((b) => b.set(doc(db, 'tasks', id), t));
    for (const [id, t] of Object.entries(data.tickets || {})) ops.push((b) => b.set(doc(db, 'tickets', id), t));
    if (data.ticketsTotal || data.ticketsPrice) ops.push((b) => b.set(doc(db, 'config', 'entradas'), { total: data.ticketsTotal || 0, price: data.ticketsPrice || TICKET_PRICE_DEFAULT }));
    for (const [id, url] of Object.entries(data.proofs || {})) ops.push((b) => b.set(doc(db, 'proofs', id), { data: url }));
    ops.push((b) => b.set(doc(db, 'config', 'main'), {
      goal: data.goal || 0, prizes: data.prizes || defaultPrizes(), ad: { ...defaultAd(), ...(data.ad || {}) },
    }));
    await runBatched(ops);
    alert('Respaldo restaurado.');
  } catch (e) {
    alert('No se pudo restaurar: el archivo no es un respaldo válido o hubo un error de conexión.');
  }
});

/* ---------- Render general ---------- */

function renderAll() {
  renderStats();
  renderLineChart();
  renderBarChart();
  renderStudents();
  renderSaleForm();
  renderGrid();
  renderTable();
  renderExpenses();
  renderTasks();
  renderTickets();
  if (!isEditing($('prizes'))) renderPrizes();
}

/* ---------- Ingreso y datos en tiempo real ---------- */

let unsubscribers = [];

function showGate(text, canLogin = true) {
  document.body.classList.add('locked');
  $('gate').hidden = false;
  $('gate-msg').textContent = text;
  $('btn-login').hidden = !canLogin;
}

function hideGate() {
  document.body.classList.remove('locked');
  $('gate').hidden = true;
}

function stopListening() {
  unsubscribers.forEach((u) => u());
  unsubscribers = [];
}

function startListening() {
  stopListening();
  const fail = (err) => {
    stopListening();
    showGate(err.code === 'permission-denied'
      ? 'Tu cuenta de Google no tiene permiso para entrar. Pedí que agreguen tu email.'
      : 'Error de conexión: ' + err.message);
    $('btn-login').hidden = true;
    $('btn-gate-logout').hidden = false;
  };
  const watch = (name, apply) => onSnapshot(collection(db, name), (snap) => {
    apply(Object.fromEntries(snap.docs.map((d) => [d.id, d.data()])));
    scheduleRender();
  }, fail);

  unsubscribers.push(
    onSnapshot(doc(db, 'config', 'main'), (snap) => { applyConfig(snap.data()); scheduleRender(); }, fail),
    watch('students', (data) => { state.students = data; }),
    watch('sales', (data) => { state.sales = data; }),
    watch('reservations', (data) => { state.reservations = data; }),
    watch('expenses', (data) => { state.expenses = data; }),
    watch('tasks', (data) => { state.tasks = data; }),
    watch('tickets', (data) => { state.tickets = data; }),
    onSnapshot(doc(db, 'config', 'entradas'), (snap) => { const d = snap.data() || {}; state.ticketsTotal = Number(d.total) || 0; state.ticketsPrice = Number(d.price) || TICKET_PRICE_DEFAULT; scheduleRender(); }, fail),
    watch('prizeImages', (data) => {
      state.prizeImages = Object.fromEntries(Object.entries(data).map(([id, d]) => [id, d.data]));
    }),
  );
}

$('btn-login').addEventListener('click', async () => {
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (err) {
    $('gate-msg').textContent = 'No se pudo ingresar: ' + err.message;
  }
});
const logout = () => signOut(auth);
$('btn-logout').addEventListener('click', logout);
$('btn-gate-logout').addEventListener('click', logout);

function start() {
  const cfg = firebaseConfig;
  if (!cfg.apiKey || cfg.apiKey === 'COMPLETAR') {
    return showGate('Falta configurar Firebase: completá firebase-config.js siguiendo SETUP.md.', false);
  }
  auth = getAuth(initializeApp(cfg));
  db = getFirestore(auth.app);
  showGate('Ingresá con tu cuenta de Google para ver y registrar ventas.');
  onAuthStateChanged(auth, (user) => {
    if (!user) {
      stopListening();
      $('userbar').hidden = true;
      $('btn-gate-logout').hidden = true;
      return showGate('Ingresá con tu cuenta de Google para ver y registrar ventas.');
    }
    $('user-email').textContent = user.email;
    $('userbar').hidden = false;
    hideGate();
    startListening();
  });
}

/* ---------- Menú y vistas ---------- */

const VIEWS = {
  inicio: 'Inicio', alumnos: 'Alumnos y números', venta: 'Registrar venta', ventas: 'Ventas registradas',
  gastos: 'Gastos', entradas: 'Entradas (pulseras)', tareas: 'Tareas', grilla: 'Grilla de números', publicidad: 'Publicidad y premios', config: 'Configuración y respaldo',
};

function closeMenu() {
  $('menu-list').hidden = true;
  $('menu-btn').setAttribute('aria-expanded', 'false');
}

// Muestra solo las secciones de la vista elegida; el gráfico se redibuja porque mide el ancho disponible
function showView(name) {
  if (!VIEWS[name]) name = 'inicio';
  document.querySelectorAll('[data-view]').forEach((n) => { n.hidden = n.dataset.view !== name; });
  $('view-title').textContent = VIEWS[name];
  document.querySelectorAll('#menu-list button[data-go]').forEach((b) => b.classList.toggle('active', b.dataset.go === name));
  closeMenu();
  window.scrollTo(0, 0);
  scheduleRender();
}

$('menu-btn').addEventListener('click', () => {
  const open = $('menu-list').hidden;
  $('menu-list').hidden = !open;
  $('menu-btn').setAttribute('aria-expanded', String(open));
});
$('menu-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'menu-logout') { closeMenu(); return logout(); }
  if (btn.dataset.go) location.hash = btn.dataset.go; // el botón "atrás" del celular vuelve a la vista anterior
});
document.addEventListener('click', (e) => { if (!e.target.closest('#topnav')) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
showView(location.hash.slice(1));

start();
