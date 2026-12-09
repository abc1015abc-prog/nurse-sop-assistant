/* =====================================================================
 * 護理標準查詢助理  示範版  即時語音對話（live.js）
 *
 *   像打電話問學姊：麥克風聲音即時送到 Gemini Live API，AI 用語音回答，畫面同步顯示逐字稿。
 *
 *   1. POST /api/live-token 取得短效通行證（金鑰只在伺服器；通行證只能用 1 次、鎖定模型與系統指令）
 *   2. WebSocket 直接連到 Gemini（BidiGenerateContentConstrained?access_token=…）
 *   3. 麥克風：AudioWorklet 擷取 → 轉 16kHz 16-bit PCM → realtimeInput.audio
 *      AI 語音：24kHz 16-bit PCM → 依序排程播放；收到 interrupted 立刻停止（可講到一半打斷）
 *   4. AI 呼叫 search_standards(query) → 用 mock_api.js 的同一套檢索（DEMO.retrieve）
 *      查 sample_standards.json，回傳最相關 2～3 段原文；AI 回答旁顯示這些標準（可點開原文）
 *   5. 每次最長 3 分鐘，時間到自動結束；失敗時說明原因並引導改用 🎤 語音提問
 *
 *   依據：.claude/skills/gemini-live-api-dev
 * ===================================================================== */
(function () {
  'use strict';

  var WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
  var IN_RATE = 16000, CHUNK_MS = 100, SEARCH_N = 3;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  var btn = $('liveBtn'), box = $('liveBox');
  if (!btn || !box) return;
  var els = {
    intro: $('liveIntro'), call: $('liveCall'), err: $('liveErr'), start: $('liveStart'), end: $('liveEnd'),
    status: $('liveStatus'), timer: $('liveTimer'), wave: $('liveWave'), log: $('liveLog')
  };

  /* ---------- 支援度 ---------- */
  function unsupportedReason() {
    if (!window.isSecureContext) return '即時對話需要 https 或 localhost 網址';
    if (!window.WebSocket) return '這個瀏覽器不支援 WebSocket';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return '這個瀏覽器無法使用麥克風';
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !AC.prototype || !('audioWorklet' in AC.prototype)) return '這個瀏覽器不支援即時音訊處理（請改用新版 Chrome、Edge 或 Safari）';
    if (!window.DEMO || !DEMO.retrieve) return '範例資料尚未載入';
    return '';
  }

  /* ---------- 面板開關 ---------- */
  btn.onclick = function () {
    show('intro');
    box.hidden = false;
    var why = unsupportedReason();
    if (why) showError(why);
    else setTimeout(function () { els.start.focus(); }, 30);
  };
  Array.prototype.forEach.call(box.querySelectorAll('[data-live-close]'), function (b) {
    b.onclick = function () { stop('已結束通話'); box.hidden = true; };
  });
  els.start.onclick = function () { start(); };
  els.end.onclick = function () { stop('已結束通話'); };
  box.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-live-mic]');
    if (!b) return;
    stop(''); box.hidden = true;
    var mic = $('mmMic');
    if (mic && !mic.hidden) mic.click();
    else { var q = $('q'); if (q) q.focus(); }
  });

  function show(which) {
    els.intro.hidden = which !== 'intro';
    els.call.hidden = which !== 'call';
    if (which !== 'err') els.err.hidden = true;
    var on = !!(S && !S.ended);                   // 通話中才顯示「結束」與倒數
    els.end.hidden = !on; els.end.disabled = !on;
    els.timer.classList.toggle('off', !on);
  }
  function showError(msg) {
    els.err.hidden = false;
    var hasMic = $('mmMic') && !$('mmMic').hidden;
    els.err.innerHTML = '<div class="banner warn"><div><b>無法使用即時對話：</b>' + esc(msg) + '<br>' +
      (hasMic ? '可以改用輸入框左邊的 🎤 語音提問（說完自動送出，回答以文字顯示並可朗讀）。' : '可以直接在輸入框打字提問。') +
      '</div></div><button type="button" class="btn btn-secondary btn-sm" data-live-mic>' + (hasMic ? '改用 🎤 語音提問' : '改用文字提問') + '</button>';
  }

  /* ---------- 通話狀態 ---------- */
  var S = null;   // 目前的通話

  function setStatus(t, cls) { els.status.textContent = t; els.status.className = 'live-status' + (cls ? ' ' + cls : ''); }
  function fmt(sec) { sec = Math.max(0, Math.ceil(sec)); return Math.floor(sec / 60) + ':' + ('0' + sec % 60).slice(-2); }

  function start() {
    var why = unsupportedReason();
    if (why) { showError(why); return; }
    stop('');
    var AC = window.AudioContext || window.webkitAudioContext;
    // AudioContext 必須在按鈕點擊當下建立，瀏覽器才允許播放聲音
    var s = S = { inCtx: new AC(), outCtx: new AC(), ws: null, stream: null, timer: 0, ended: false,
      nextT: 0, playing: [], ai: null, user: null, refs: [], lastRole: '', q: Promise.resolve() };
    els.log.innerHTML = '';
    show('call');
    setStatus('準備麥克風…');
    els.timer.textContent = '3:00';

    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      .then(function (stream) {
        if (s !== S) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        s.stream = stream;
        setStatus('取得通行證…');
        return fetch('/api/live-token', { method: 'POST' }).then(function (r) {
          return r.json().catch(function () { return { ok: 0, code: r.status === 404 || r.status === 405 || r.status === 501 ? 'noapi' : 'upstream' }; });
        }, function () { return { ok: 0, code: 'network' }; }).then(function (j) {
          if (s !== S) return;
          if (!j || !j.ok || !j.token) throw codeErr(j && j.code);
          s.maxSeconds = j.maxSeconds || 180;
          return connect(s, j);
        });
      })
      .catch(function (e) { if (s === S) fail(e); });
  }

  var TOKEN_ERR = {
    nokey: '伺服器尚未設定 AI 金鑰', ratelimit: '同一個網路 10 分鐘內最多開始 3 次即時對話，請稍後再試',
    quota: 'Gemini 免費額度已用完，請稍後再試', upstream: '無法取得連線通行證（AI 服務沒有回應）',
    noapi: '這個網址沒有部署即時對話服務', network: '網路連線失敗'
  };
  function codeErr(code) { return new Error(TOKEN_ERR[code] || TOKEN_ERR.upstream); }

  function fail(e) {
    var msg = e && e.message || String(e);
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) msg = '麥克風權限被拒絕，請在網址列旁允許使用麥克風';
    else if (e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')) msg = '找不到麥克風';
    else if (e && e.name === 'NotReadableError') msg = '麥克風正被其他程式使用';
    stop('');
    show('err');
    showError(msg);
  }

  /* ---------- 連線 ---------- */
  function connect(s, j) {
    setStatus('連線中…');
    var ws = s.ws = new WebSocket(WS_URL + '?access_token=' + encodeURIComponent(j.token));
    var opened = false;
    ws.onopen = function () {
      // 通行證已鎖定 setup；仍送同一份 setup 作為第一則訊息
      ws.send(JSON.stringify({ setup: j.setup || { model: 'models/' + j.model } }));
    };
    ws.onmessage = function (ev) {
      // Gemini 以二進位（Blob）傳 JSON；用佇列依序處理，避免非同步讀取打亂順序
      s.q = s.q.then(function () {
        return typeof ev.data === 'string' ? ev.data : ev.data.text ? ev.data.text() : new TextDecoder().decode(ev.data);
      }).then(function (txt) {
        if (s !== S) return;
        var m; try { m = JSON.parse(txt); } catch (e) { return; }
        if (m.setupComplete) { opened = true; onReady(s); }
        handle(s, m);
      }).catch(function () { /* 單則訊息處理失敗不影響通話 */ });
    };
    ws.onerror = function () { /* 原因在 onclose 處理 */ };
    ws.onclose = function (ev) {
      if (s !== S || s.ended) return;
      var why = String(ev.reason || '');
      var msg = /quota|RESOURCE_EXHAUSTED|exceed|limit/i.test(why) ? 'Gemini 免費額度已用完，請稍後再試'
        : !opened ? '無法連線到 Gemini（' + (ev.code || '') + '）'
        : '與 Gemini 的連線中斷';
      fail(new Error(msg));
    };
  }

  function onReady(s) {
    startMic(s).then(function () {
      if (s !== S) return;
      setStatus('通話中・請說出你的問題', 'on');
      var t0 = Date.now();
      s.timer = setInterval(function () {
        var left = s.maxSeconds - (Date.now() - t0) / 1000;
        els.timer.textContent = fmt(left);
        els.timer.classList.toggle('warn', left <= 30);
        if (left <= 0) stop('已達 3 分鐘上限，通話自動結束');
      }, 250);
      drawWave(s);
    }).catch(function (e) { if (s === S) fail(e); });
  }

  /* ---------- 麥克風 → 16kHz PCM ---------- */
  var WORKLET = 'class C extends AudioWorkletProcessor{process(i){var c=i[0]&&i[0][0];if(c)this.port.postMessage(c.slice(0));return true}}registerProcessor("sc-live-cap",C);';
  function startMic(s) {
    var ctx = s.inCtx, url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    return ctx.audioWorklet.addModule(url).then(function () {
      URL.revokeObjectURL(url);
      var src = ctx.createMediaStreamSource(s.stream);
      var node = new AudioWorkletNode(ctx, 'sc-live-cap');
      s.inAn = ctx.createAnalyser(); s.inAn.fftSize = 1024;
      src.connect(s.inAn); src.connect(node);
      var mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute); mute.connect(ctx.destination);   // 讓 worklet 持續運作，但不播出自己的聲音
      var ratio = ctx.sampleRate / IN_RATE, phase = 0, acc = 0, cnt = 0;
      var per = IN_RATE * CHUNK_MS / 1000, buf = new Int16Array(per), n = 0;
      node.port.onmessage = function (e) {
        if (s !== S || !s.ws || s.ws.readyState !== 1) return;
        var x = e.data;
        for (var i = 0; i < x.length; i++) {
          acc += x[i]; cnt++; phase += 1;
          if (phase < ratio) continue;
          phase -= ratio;
          var v = Math.max(-1, Math.min(1, acc / cnt)); acc = 0; cnt = 0;
          buf[n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
          if (n === per) { sendAudio(s, buf); n = 0; }
        }
      };
      s.capNode = node;
      return ctx.resume();
    }, function (e) { URL.revokeObjectURL(url); throw e; });
  }
  function b64(bytes) {
    var bin = '', step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return btoa(bin);
  }
  function sendAudio(s, i16) {
    var bytes = new Uint8Array(i16.buffer.slice(0));
    s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64(bytes), mimeType: 'audio/pcm;rate=' + IN_RATE } } }));
  }

  /* ---------- AI 語音播放（24kHz PCM，依序排程；被打斷時全部停止） ---------- */
  function playPcm(s, data, mime) {
    var rate = +((/rate=(\d+)/.exec(mime || '') || [])[1]) || 24000;
    var bin = atob(data), len = bin.length >> 1, f = new Float32Array(len);
    for (var i = 0; i < len; i++) {
      var v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      f[i] = v / 0x8000;
    }
    var ctx = s.outCtx, ab = ctx.createBuffer(1, len, rate);
    ab.getChannelData(0).set(f);
    if (!s.outAn) { s.outAn = ctx.createAnalyser(); s.outAn.fftSize = 1024; s.outAn.connect(ctx.destination); }
    var src = ctx.createBufferSource();
    src.buffer = ab; src.connect(s.outAn);
    var t = Math.max(ctx.currentTime + 0.03, s.nextT);
    src.start(t); s.nextT = t + ab.duration;
    s.playing.push(src);
    src.onended = function () { var k = s.playing.indexOf(src); if (k >= 0) s.playing.splice(k, 1); };
  }
  function stopPlayback(s) {
    s.playing.forEach(function (src) { try { src.stop(); } catch (e) { } });
    s.playing = []; s.nextT = 0;
  }

  /* ---------- 伺服器訊息 ---------- */
  function handle(s, m) {
    var c = m.serverContent;
    if (c) {
      if (c.inputTranscription && c.inputTranscription.text) {
        if (s.lastRole !== 'user') { finishAI(s); s.user = bubble('user'); s.lastRole = 'user'; }
        s.user.raw += c.inputTranscription.text;
        renderUser(s.user);
      }
      if (c.modelTurn && c.modelTurn.parts) c.modelTurn.parts.forEach(function (p) {
        if (p.inlineData && p.inlineData.data) playPcm(s, p.inlineData.data, p.inlineData.mimeType);
      });
      if (c.outputTranscription && c.outputTranscription.text) {
        ensureAI(s).txt.textContent += c.outputTranscription.text;
      }
      if (c.interrupted) {
        stopPlayback(s);
        if (s.ai) { var t = document.createElement('span'); t.className = 'live-cut'; t.textContent = '（已打斷）'; s.ai.el.appendChild(t); }
        finishAI(s);
      }
      if (c.turnComplete) finishAI(s);
      if (s.ai || s.playing.length) setStatus('AI 回答中…（可以直接開口打斷）', 'on');
      else setStatus('通話中・請說出你的問題', 'on');
    }
    if (m.toolCall && m.toolCall.functionCalls) toolCall(s, m.toolCall.functionCalls);
    if (m.goAway) stop('Gemini 即將結束連線，通話已結束');
  }

  // search_standards：用現有檢索查 sample_standards.json
  // 逐字稿出現韓文、日文假名等非中文字時，視為辨識不清：改顯示 AI 實際查詢的關鍵字
  var FOREIGN = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF\u3040-\u30FF\u31F0-\u31FF\u0E00-\u0E7F\u0400-\u04FF\u0600-\u06FF\u0900-\u097F]/;
  function renderUser(u) {
    if (!u) return;
    var bad = FOREIGN.test(u.raw) || (!u.raw.trim() && u.queries.length > 0);
    u.txt.textContent = !bad ? u.raw : u.queries.length ? '（語音）' + u.queries.join('、') : '（語音）';
    if (bad && !u.flag) {
      u.flag = document.createElement('span');
      u.flag.className = 'live-unclear';
      u.flag.textContent = '逐字稿辨識不清';
      u.el.appendChild(u.flag);
    }
    if (bad) u.txt.title = '原始逐字稿：' + u.raw;
  }

  function toolCall(s, calls) {
    setStatus('查詢護理標準中…', 'on');
    var responses = calls.map(function (fc) {
      var out;
      if (fc.name !== 'search_standards') out = { error: 'unknown function' };
      else {
        var q = String(fc.args && fc.args.query || '').slice(0, 200), r = DEMO.retrieve(q, SEARCH_N);
        if (q) {
          // 這一輪沒有收到任何逐字稿時，也建立「你：（語音）關鍵字」，不要誤加到上一輪
          if (s.lastRole !== 'user') { finishAI(s); s.user = bubble('user'); s.lastRole = 'user'; }
          if (s.user.queries.indexOf(q) < 0) { s.user.queries.push(q); renderUser(s.user); }
        }
        out = { found: r.found, passages: r.passages,
          note: !r.found ? '標準中找不到相關內容，請回答「這部分標準沒有寫，請詢問臨床教師」'
            : r.weak ? '這些段落只是可能相關，若沒有直接答案請回答「這部分標準沒有寫，請詢問臨床教師」' : '' };
        r.passages.forEach(function (p) {
          if (!s.refs.some(function (x) { return x.code === p.code && x.page === p.page; })) s.refs.push(p);
        });
        var row = document.createElement('div');
        row.className = 'live-tool';
        row.textContent = '🔎 查詢標準：「' + q + '」→ ' + (r.found ? r.passages.length + ' 段原文' : '找不到');
        els.log.appendChild(row); scrollLog();
      }
      return { id: fc.id, name: fc.name, response: out };
    });
    if (s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
  }

  /* ---------- 逐字稿 ---------- */
  function bubble(role) {
    var el = document.createElement('div');
    el.className = 'live-msg ' + role;
    el.innerHTML = '<span class="live-who">' + (role === 'user' ? '你' : '助理') + '</span><span class="live-txt"></span>';
    els.log.appendChild(el); scrollLog();
    return { el: el, txt: el.querySelector('.live-txt'), raw: '', queries: [], flag: null };
  }
  function ensureAI(s) {
    if (!s.ai) { s.ai = bubble('ai'); s.lastRole = 'ai'; }
    scrollLog();
    return s.ai;
  }
  // 一輪回答結束：在回答旁附上這一輪查到的標準（可點開原文）
  function finishAI(s) {
    if (s.ai && s.refs.length) {
      // 系統指令要求回答先說出標準名稱：只列回答中提到的標準；都沒提到時列出這次查到的全部
      var said = s.ai.txt.textContent, used = s.refs.filter(function (p) { return said.indexOf(p.title) >= 0 || said.indexOf(p.code) >= 0; });
      var h = '<div class="live-refs"><span>' + (used.length ? '引用標準：' : '查到的標準：') + '</span>' + (used.length ? used : s.refs).map(function (p) {
        return '<a href="' + DEMO.pdfUrl(p.code, p.page) + '" title="' + esc(p.title) + '"><span class="tag code">' + esc(p.code) + '</span> p.' + p.page + ' ' + esc(p.title) + '</a>';
      }).join('') + '</div>';
      s.ai.el.insertAdjacentHTML('beforeend', h);
    }
    if (s.ai) s.refs = [];
    s.ai = null;
    if (s.lastRole === 'ai') s.lastRole = '';
    scrollLog();
  }
  function scrollLog() { els.log.scrollTop = els.log.scrollHeight; }

  /* ---------- 音量波形（麥克風＋AI 語音） ---------- */
  function drawWave(s) {
    var cv = els.wave, g = cv.getContext('2d'), a = new Uint8Array(512), b = new Uint8Array(512);
    (function frame() {
      if (s !== S || s.ended) { g.clearRect(0, 0, cv.width, cv.height); return; }
      var w = cv.width = cv.clientWidth * (window.devicePixelRatio || 1), h = cv.height = cv.clientHeight * (window.devicePixelRatio || 1);
      g.clearRect(0, 0, w, h);
      [[s.inAn, a, '#1E6FD9'], [s.outAn, b, '#0E9F6E']].forEach(function (x) {
        if (!x[0]) return;
        x[0].getByteTimeDomainData(x[1]);
        g.beginPath(); g.lineWidth = 2 * (window.devicePixelRatio || 1); g.strokeStyle = x[2];
        for (var i = 0; i < x[1].length; i++) {
          var px = i / (x[1].length - 1) * w, py = h / 2 + (x[1][i] - 128) / 128 * h * 0.9;
          if (i) g.lineTo(px, py); else g.moveTo(px, py);
        }
        g.stroke();
      });
      requestAnimationFrame(frame);
    })();
  }

  /* ---------- 結束 ---------- */
  function stop(msg) {
    var s = S; if (!s) return;
    s.ended = true; S = null;
    clearInterval(s.timer);
    try { if (s.ws && s.ws.readyState <= 1) s.ws.close(1000, 'bye'); } catch (e) { }
    if (s.stream) s.stream.getTracks().forEach(function (t) { t.stop(); });
    if (s.capNode) s.capNode.port.onmessage = null;
    stopPlayback(s);
    [s.inCtx, s.outCtx].forEach(function (c) { try { c.close(); } catch (e) { } });
    finishAI(s);
    if (msg) {
      setStatus(msg, 'off');
      var row = document.createElement('div'); row.className = 'live-tool'; row.textContent = '— ' + msg + ' —';
      els.log.appendChild(row); scrollLog();
      els.start.textContent = '再撥一次';
      show('call'); els.intro.hidden = false;   // 保留逐字稿，並可再撥一次
    }
    els.end.hidden = true; els.end.disabled = true;
    els.timer.classList.add('off'); els.timer.classList.remove('warn');
  }
  window.addEventListener('pagehide', function () { stop(''); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !box.hidden && $('demoDoc') && $('demoDoc').hidden) { stop('已結束通話'); box.hidden = true; } });
})();
