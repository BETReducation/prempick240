// PP Cup draw wheel (Admin → Cup). Each spin takes one player off the wheel and
// puts them in the next open place in Round 1. Uses CUP, USERS, el, esc and
// round1Shape from admin.js. Nothing is saved until "Save Cup".

// Accounts that start unticked because they aren't playing in the cup.
const WHEEL_SKIP = ['Inter Maghull'];
const WHEEL_COLOURS = ['#1f7a4d', '#2456a6', '#b4471f', '#6b3fa0', '#0f7c8c', '#a62455'];

let wheelPool = [];   // still on the wheel
let wheelTies = [];   // [playerA, playerB] per tie; a bye has one slot
let wheelTurn = 0;    // degrees the wheel has rotated so far
let wheelBusy = false;

// Unbiased enough for a draw, and better than Math.random.
const randomUnit = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
const wheelTicked = () => [...el('wheelPlayers').querySelectorAll('input:checked')]
  .map(c => USERS.find(u => u.id === c.value)).filter(Boolean);
const wheelDrawn = () => wheelTies.flat().filter(Boolean).length;

function openWheel() {
  const box = el('wheelBox');
  if (box.style.display !== 'none') { if (!wheelBusy) box.style.display = 'none'; return; }
  box.style.display = '';
  if (wheelDrawn()) return;   // don't throw away a draw by closing the wheel
  el('wheelPlayers').innerHTML = USERS.filter(u => u.eligible !== false).map(u =>
    `<label><input type="checkbox" value="${u.id}" ${WHEEL_SKIP.includes(u.name) ? '' : 'checked'}> ${esc(u.name)}</label>`).join('');
  resetWheel();
}

function resetWheel() {
  if (wheelBusy) return;
  wheelPool = wheelTicked();
  el('wheelFillBtn').style.display = 'none';
  const { tieCount, byeCount } = round1Shape(wheelPool.length);
  wheelTies = [
    ...Array.from({ length: tieCount }, () => [null, null]),
    ...Array.from({ length: byeCount }, () => [null])
  ];
  el('wheelResult').textContent = `${wheelPool.length} players on the wheel.`;
  el('wheelSpinBtn').disabled = wheelPool.length < 2;
  el('wheelPlayers').querySelectorAll('input').forEach(c => { c.disabled = false; });
  drawWheel();
  drawWheelTies();
}

function drawWheel() {
  const canvas = el('wheelCanvas');
  const size = 800, r = size / 2;
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const a = 2 * Math.PI / Math.max(wheelPool.length, 1);

  // Redrawn from zero after each removal, so snap the element back too.
  canvas.style.transition = 'none';
  canvas.style.transform = 'rotate(0deg)';
  wheelTurn = 0;

  if (!wheelPool.length) {
    g.fillStyle = '#c9ced9';
    g.beginPath(); g.arc(r, r, r - 4, 0, 2 * Math.PI); g.fill();
    return;
  }

  wheelPool.forEach((p, i) => {
    const start = -Math.PI / 2 + i * a;   // segment 0 starts under the pointer
    // Stop the last wedge matching the first where they meet.
    const clash = i === wheelPool.length - 1 && i % WHEEL_COLOURS.length === 0 && i > 0;
    g.fillStyle = WHEEL_COLOURS[(i + (clash ? 1 : 0)) % WHEEL_COLOURS.length];
    g.beginPath(); g.moveTo(r, r); g.arc(r, r, r - 4, start, start + a); g.fill();

    g.save();
    g.translate(r, r);
    g.rotate(start + a / 2);
    g.fillStyle = '#fff';
    g.font = '600 28px system-ui, sans-serif';
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    g.fillText(p.name, r - 24, 0, r - 110);
    g.restore();
  });
}

function drawWheelTies() {
  const name = p => p ? esc(p.name) : '<em>—</em>';
  let ties = 0, byes = 0;
  el('wheelTies').innerHTML = wheelTies.map(t => t.length === 2
    ? `<li><span>Tie ${++ties}</span><b>${name(t[0])}</b> v <b>${name(t[1])}</b></li>`
    : `<li><span>Bye ${++byes}</span><b>${name(t[0])}</b></li>`).join('');
}

function spinWheel() {
  if (wheelBusy || !wheelPool.length) return;
  wheelBusy = true;
  el('wheelSpinBtn').disabled = true;
  el('wheelPlayers').querySelectorAll('input').forEach(c => { c.disabled = true; });
  el('wheelResult').textContent = 'Spinning…';

  const i = Math.floor(randomUnit() * wheelPool.length);
  const a = 360 / wheelPool.length;
  // Stop somewhere inside the chosen wedge, not always dead centre.
  const stop = 360 - (i + 0.15 + randomUnit() * 0.7) * a;
  wheelTurn += 6 * 360 + stop;

  const canvas = el('wheelCanvas');
  void canvas.offsetWidth;   // apply the reset before animating
  canvas.style.transition = 'transform 4.5s cubic-bezier(.15,.7,.1,1)';
  canvas.style.transform = `rotate(${wheelTurn}deg)`;

  setTimeout(() => {
    const player = wheelPool[i];
    const tie = wheelTies.find(t => t.includes(null));
    tie[tie.indexOf(null)] = player;
    el('wheelResult').textContent = player.name;
    drawWheelTies();

    setTimeout(() => {
      wheelPool.splice(i, 1);
      drawWheel();
      wheelBusy = false;
      el('wheelSpinBtn').disabled = !wheelPool.length;
      if (!wheelPool.length) {
        el('wheelFillBtn').style.display = '';
        el('wheelResult').textContent = 'Draw complete.';
      }
    }, 1500);
  }, 4600);
}

// "Fill in Round 1": the finished draw replaces its ties, ready for "Save Cup".
function stageDraw() {
  if (wheelBusy || wheelPool.length || !wheelDrawn()) return;
  const { name } = round1Shape(wheelDrawn());
  const stamp = Date.now().toString(36);
  let round1 = CUP.rounds[0];
  if (!round1) {
    round1 = { id: 'round_' + stamp, name, gameweekId: null, ties: [] };
    CUP.rounds.unshift(round1);
  }
  round1.name = round1.name || name;   // keep a name typed by hand
  round1.ties = wheelTies.map((t, n) => ({
    id: `tie_${stamp}_${n}`, playerA: t[0].id, playerB: t[1]?.id || null, replayGameweekIds: []
  }));
  renderCupPanel();
  el('wheelResult').textContent = 'Round 1 filled in — press Save Cup.';
  el('cupStatus').textContent = `Filled in — check ${round1.name}${round1.gameweekId ? '' : ', pick its gameweek'}, then Save Cup.`;
  el('cupStatus').className = 'save-status ok';
}

el('wheelOpenBtn')?.addEventListener('click', openWheel);
el('wheelSpinBtn')?.addEventListener('click', spinWheel);
el('wheelFillBtn')?.addEventListener('click', stageDraw);
el('wheelResetBtn')?.addEventListener('click', resetWheel);
el('wheelPlayers')?.addEventListener('change', resetWheel);
