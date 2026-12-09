/**
 * ADEDANHA — backend de salas (Google Apps Script Web App)
 *
 * Publicar: Implantar > Nova implantação > App da Web
 *   Executar como: Eu   |   Quem tem acesso: Qualquer pessoa
 * Copiar a URL /exec e colar na constante API do index.html
 *
 * Estado fica em CacheService (expira em 6h). Sem planilha, sem setup.
 */

var VERSION = '1.5';
var TTL = 21600;
var ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
var HARD = ['K','W','X','Y','Z','Q'];

function doPost(e) {
  var out = {};
  try {
    var req = JSON.parse(e.postData.contents);
    out = handle(req);
  } catch (err) {
    out = { error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'adedanha' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function handle(req) {
  var action = req.action, room = req.room, pid = req.pid, d = req.data || {};

  if (action === 'voices') {
    var vids = (d.ids || []).slice(0, 8), clips = {};
    var vc = CacheService.getScriptCache();
    for (var v = 0; v < vids.length; v++) {
      var raw = vc.get('vc_' + room + '_' + vids[v]);
      if (raw) clips[vids[v]] = raw;
    }
    return { clips: clips };
  }

  if (action === 'avatars') {
    var ids = (d.ids || []).slice(0, 12), pics = {};
    var ch = CacheService.getScriptCache();
    for (var i = 0; i < ids.length; i++) {
      var v = ch.get('av_' + room + '_' + ids[i]);
      if (v) pics[ids[i]] = v;
    }
    return { pics: pics };
  }

  if (action === 'ping') {
    return { ok: true, version: VERSION, rooms: 'ok' };
  }

  if (action === 'create') {
    var code = newCode();
    var hp = d.player;
    if (hp.picData) { savePic(code, hp.id, hp.picData); hp.pic = true; }
    delete hp.picData;
    var st = {
      v: 1, phase: 'lobby', room: code, host: hp.id,
      cfg: d.cfg, players: [hp], round: null, used: [], hist: [],
      touched: Date.now()
    };
    save(code, st);
    return { room: code, state: strip(st, pid) };
  }

  if (!room) throw new Error('sala não informada');

  var lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    var st = load(room);
    if (!st) throw new Error('sala ' + room + ' não existe ou expirou');

    switch (action) {
      case 'state':
        touch(st, pid);
        break;

      case 'join':
        if (st.phase !== 'lobby') throw new Error('a partida já começou');
        if (st.players.length >= 8) throw new Error('sala cheia');
        if (!byId(st, d.player.id)) {
          var np = d.player;
          if (np.picData) { savePic(room, np.id, np.picData); np.pic = true; }
          delete np.picData;
          st.players.push(np);
        }
        break;

      case 'voice': {
        var au = String(d.audio || '');
        if (au.indexOf('data:audio/') !== 0) throw new Error('formato de áudio inválido');
        if (au.length > 95000) throw new Error('recado longo demais');
        var vid = String(Date.now()) + Math.floor(Math.random() * 900 + 100);
        CacheService.getScriptCache().put('vc_' + room + '_' + vid, au, 3600);
        st.voices = st.voices || [];
        st.voices.push({ id: vid, pid: pid, t: Date.now() });
        while (st.voices.length > 8) st.voices.shift();
        break;
      }

      case 'avatar':
        savePic(room, pid, d.pic);
        var mp = byId(st, pid);
        if (mp) mp.pic = true;
        break;

      case 'cfg':
        must(st, pid);
        for (var k in d.cfg) st.cfg[k] = d.cfg[k];
        break;

      case 'start':
        must(st, pid);
        if (st.players.length < 2) throw new Error('precisa de 2 jogadores');
        startRound(st);
        break;

      case 'fingers':
        if (st.phase !== 'fingers') break;
        st.round.fingers[pid] = Math.max(0, Math.min(5, d.n | 0));
        if (allIn(st)) resolveFingers(st);
        break;

      case 'submit':
        if (st.phase !== 'play') break;
        st.round.answers[pid] = d.answers || {};
        break;

      case 'stop':
        if (st.phase !== 'play') break;
        // o tempo pode encerrar; jogador só encerra se completou tudo
        if ((d.pid || pid) !== 'time' && faltamPara(st, pid) > 0) {
          throw new Error('complete todas as categorias antes de parar');
        }
        st.round.stoppedBy = d.pid || pid;
        st.round.phase = 'vote';
        st.phase = 'vote';
        break;

      case 'vote':
        if (st.phase !== 'vote') break;
        st.round.votes[d.cat] = st.round.votes[d.cat] || {};
        st.round.votes[d.cat][d.target] = st.round.votes[d.cat][d.target] || {};
        st.round.votes[d.cat][d.target][pid] = !!d.ok;
        break;

      case 'close':
        must(st, pid);
        if (st.phase !== 'vote') break;
        scoreRound(st);
        break;

      case 'next':
        must(st, pid);
        if (st.round.n >= st.cfg.rounds) st.phase = 'end';
        else startRound(st);
        break;

      default:
        throw new Error('ação desconhecida: ' + action);
    }

    if (action !== 'state') st.v++;
    st.touched = Date.now();
    save(room, st);
    return { room: room, state: strip(st, pid) };
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- regras ---------------- */

function startRound(st) {
  st.round = {
    n: (st.round ? st.round.n : 0) + 1, phase: 'fingers',
    fingers: {}, letter: null, answers: {}, votes: {},
    endsAt: 0, stoppedBy: null, walk: null, sum: 0
  };
  st.phase = 'fingers';
}

function allIn(st) {
  for (var i = 0; i < st.players.length; i++) {
    if (st.round.fingers[st.players[i].id] == null) return false;
  }
  return true;
}

function resolveFingers(st) {
  var sum = 0;
  st.players.forEach(function (p) { sum += (st.round.fingers[p.id] || 0); });

  var pool = ALPHA.filter(function (l) { return st.used.indexOf(l) < 0; });
  if (!st.cfg.hard) pool = pool.filter(function (l) { return HARD.indexOf(l) < 0; });
  if (!pool.length) {
    st.used = [];
    pool = ALPHA.filter(function (l) { return st.cfg.hard || HARD.indexOf(l) < 0; });
  }

  var start = 0;
  if (st.cfg.chain && st.used.length) {
    var last = st.used[st.used.length - 1];
    for (var i = 0; i < pool.length; i++) { if (pool[i] > last) { start = i; break; } }
  }
  var steps = Math.max(1, sum);
  var idx = (start + steps - 1) % pool.length;

  st.round.letter = pool[idx];
  st.round.walk = { pool: pool, start: start, steps: steps, idx: idx };
  st.round.sum = sum;
  st.used.push(pool[idx]);
  st.round.phase = 'play';
  st.phase = 'play';
  st.round.endsAt = Date.now() + st.cfg.secs * 1000 + 4200;
}

function faltamPara(st, pid) {
  var L = String(st.round.letter || '').toLowerCase();
  var ans = st.round.answers[pid] || {};
  var falta = 0;
  st.cfg.cats.forEach(function (c) {
    var n = normalize(ans[c] || '');
    if (!n || n.charAt(0) !== L) falta++;
  });
  return falta;
}

function normalize(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().replace(/\s+/g, ' ');
}

function scoreRound(st) {
  var L = st.round.letter.toLowerCase();
  var res = {};
  st.players.forEach(function (p) { res[p.id] = { total: 0, cells: {} }; });

  st.cfg.cats.forEach(function (cat) {
    var valid = {};
    st.players.forEach(function (p) {
      var raw = String(((st.round.answers[p.id] || {})[cat] || '')).trim();
      var n = normalize(raw);
      var ok = !!n && n.charAt(0) === L;
      if (ok) {
        var v = (st.round.votes[cat] || {})[p.id] || {};
        var yes = 0, no = 0;
        var nf = v.dicionario === false; // não achada no dicionário
        for (var k in v) { if (k !== p.id && k !== 'dicionario') { v[k] ? yes++ : no++; } }
        if (nf ? yes <= no : no > yes) ok = false;
      }
      res[p.id].cells[cat] = { raw: raw, norm: n, ok: ok, pts: 0 };
      if (ok) { (valid[n] = valid[n] || []).push(p.id); }
    });

    var answered = 0;
    for (var w in valid) answered += valid[w].length;

    for (var word in valid) {
      var grp = valid[word];
      var pts = grp.length > 1 ? 5 : 10;
      if (st.cfg.solo && grp.length === 1 && answered === 1) pts = 15;
      grp.forEach(function (pid) {
        res[pid].cells[cat].pts = pts;
        res[pid].total += pts;
      });
    }
  });

  st.players.forEach(function (p) { p.score = (p.score || 0) + res[p.id].total; });
  st.round.result = res;
  st.round.phase = 'score';
  st.phase = 'score';
  st.hist.push({ n: st.round.n, letter: st.round.letter });
}

/* ---------------- util ---------------- */

function strip(st, pid) {
  // durante a rodada ninguém vê a resposta do outro
  var c = JSON.parse(JSON.stringify(st));
  if (c.phase === 'play' && c.round) {
    var mine = c.round.answers[pid] || {};
    c.round.answers = {};
    c.round.answers[pid] = mine;
  }
  return c;
}

function must(st, pid) {
  if (st.host !== pid) throw new Error('só o anfitrião faz isso');
}

function byId(st, id) {
  for (var i = 0; i < st.players.length; i++) if (st.players[i].id === id) return st.players[i];
  return null;
}

function touch(st, pid) {
  var p = byId(st, pid);
  if (p) p.seen = Date.now();
}

function newCode() {
  var letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (var tries = 0; tries < 12; tries++) {
    var c = '';
    for (var i = 0; i < 4; i++) c += letters.charAt(Math.floor(Math.random() * letters.length));
    if (!load(c)) return c;
  }
  return 'X' + Date.now().toString(36).slice(-3).toUpperCase();
}

function savePic(room, pid, pic) {
  pic = String(pic || '');
  if (!pic) return;
  if (pic.indexOf('data:image/') !== 0) throw new Error('formato de foto inválido');
  if (pic.length > 90000) throw new Error('foto grande demais');
  CacheService.getScriptCache().put('av_' + room + '_' + pid, pic, TTL);
}

function save(room, st) {
  CacheService.getScriptCache().put('ade_' + room, JSON.stringify(st), TTL);
}

function load(room) {
  var raw = CacheService.getScriptCache().get('ade_' + room);
  return raw ? JSON.parse(raw) : null;
}
