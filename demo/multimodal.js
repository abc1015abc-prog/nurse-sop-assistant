/* =====================================================================
 * 護理標準查詢助理  示範版  多模態功能（multimodal.js）
 *   1. 語音提問：Web Speech API SpeechRecognition（zh-TW），說完自動送出
 *   2. 朗讀回答：speechSynthesis（優先 Microsoft 台灣自然語音、Google 國語（臺灣），語速 1.05），
 *      念 Gemini 回傳的口語版 speech；可自選朗讀語音、可設定自動朗讀
 *   3. 拍照查標準：圖片壓縮到長邊 1024px → /api/ask 由 Gemini 辨識護理技術與醫材並對應到
 *      範例標準；AI 無法使用時改用瀏覽器內 transformers.js + CLIP（Xenova/clip-vit-base-patch32）
 *      zero-shot 分類 → 帶入問題，讓使用者確認後再送出
 *
 *   只操作 index.html 的「問助理」提問列（#q、#send、#thread），不修改 app.js。
 *   注意：Chrome / Edge 的語音辨識是把聲音送到 Google / Microsoft 的雲端辨識，
 *         示範版使用虛構資料沒有問題；正式版若要語音輸入，需改用院內語音辨識。
 * ===================================================================== */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var toastT;
  function toast(m) { var t = $('toast'); if (!t) return; t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(function () { t.classList.remove('show'); }, 3200); }
  // localStorage 在無痕模式或封鎖網站資料時會丟錯，一律 try/catch
  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 無法保存設定，不影響使用 */ } }

  var qEl = $('q'), sendBtn = $('send'), thread = $('thread');
  function setQuestion(t) { qEl.value = t; qEl.dispatchEvent(new Event('input')); }   // 觸發 app.js 的自動調整高度

  /* =================================================================
   * 1. 語音提問
   * ================================================================= */
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var micBtn = $('mmMic'), rec = null, recOn = false;

  if (!SR) {
    micBtn.hidden = true;                 // Firefox 等不支援：隱藏麥克風，顯示提示
    $('mmMicHint').hidden = false;
  } else {
    micBtn.onclick = function () {
      if (recOn) { try { rec.stop(); } catch (e) { } return; }   // 錄音中再按一次 = 停止
      startListening();
    };
  }

  function startListening() {
    stopSpeaking();
    var finalTxt = '', ph = qEl.placeholder;
    rec = new SR();
    rec.lang = 'zh-TW';
    rec.interimResults = true;            // 邊說邊顯示在輸入框
    rec.continuous = false;               // 停頓即結束
    rec.maxAlternatives = 1;
    rec.onstart = function () {
      recOn = true;
      micBtn.classList.add('mm-rec'); micBtn.setAttribute('aria-pressed', 'true');
      micBtn.title = '錄音中…再按一次停止';
      qEl.placeholder = '請說出你的問題…';
    };
    rec.onresult = function (e) {
      var interim = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        var t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalTxt += t; else interim += t;
      }
      setQuestion((finalTxt + interim).trim());
    };
    rec.onerror = function (e) {
      var m = {
        'not-allowed': '麥克風權限被拒絕，請在網址列旁允許使用麥克風',
        'service-not-allowed': '瀏覽器不允許語音辨識（請確認網址是 https 或 localhost）',
        'no-speech': '沒有聽到聲音，請再試一次',
        'audio-capture': '找不到麥克風',
        'network': '語音辨識需要網路連線',
        'aborted': ''
      }[e.error];
      if (m !== '') toast(m || ('語音辨識錯誤：' + e.error));
    };
    rec.onend = function () {
      recOn = false;
      micBtn.classList.remove('mm-rec'); micBtn.setAttribute('aria-pressed', 'false');
      micBtn.title = '語音提問（說完自動送出）';
      qEl.placeholder = ph;
      var t = finalTxt.trim();
      if (!t) return;
      setQuestion(t);
      if (sendBtn.disabled) { toast('上一題還在處理，問題已填入，請稍後按「詢問助理」'); return; }
      sendBtn.click();                    // 說完自動送出
    };
    try { rec.start(); } catch (e) { toast('無法啟動語音辨識：' + e.message); }
  }

  /* =================================================================
   * 2. 朗讀回答
   * ================================================================= */
  var TTS = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
  var AUTO_KEY = 'sc_demo_autoread', VOICE_KEY = 'sc_demo_voice', voice = null, speakingBtn = null, speakSeq = 0;
  var RATE = 1.05, PITCH = 1;
  var autoBox = $('mmAuto'), voiceSel = $('mmVoice');

  /* ---------- 挑朗讀語音 ----------
   * 自動挑選順序：Microsoft 台灣自然語音（HsiaoChen → HsiaoYu → YunJhe）→ Google 國語（臺灣）
   *   → 其他 lang 為 zh-TW 的語音 → 都沒有才交給瀏覽器預設（仍指定 lang = zh-TW）。
   * 使用者在「朗讀語音」下拉選單選的語音優先，記在 localStorage（sc_demo_voice，存 voiceURI）。
   * Chrome 的語音清單是非同步載入的，要等 voiceschanged 之後才拿得到；Edge、Safari 有時一開始
   * 就有清單且不再觸發 voiceschanged，所以「清單已經有內容」時也先挑一次，voiceschanged 時再重挑。 */
  // Edge 的語音名稱是中文（例：Microsoft 曉臻 Online (Natural)），所以英文、中文名稱都要比對
  var PREFER = [/HsiaoChen|曉臻/i, /HsiaoYu|曉雨/i, /YunJhe|雲哲/i];
  function isTW(v) { return /^zh[-_]TW$/i.test(v.lang) || /Taiwan|臺灣|台灣/.test(v.name); }
  function allVoices() { try { return window.speechSynthesis.getVoices() || []; } catch (e) { return []; } }
  function autoVoice(vs) {
    for (var i = 0; i < PREFER.length; i++) {
      var hit = vs.filter(function (v) { return PREFER[i].test(v.name); })
        .sort(function (a, b) { return /Natural/i.test(b.name) - /Natural/i.test(a.name); })[0];   // 同名時優先 Natural
      if (hit) return hit;
    }
    return vs.filter(function (v) { return /Google\s*國語|Google.*Taiwan/i.test(v.name); })[0]
      || vs.filter(isTW)[0] || null;
  }
  function shortName(v) {
    return v.name.replace(/^Microsoft\s+/, '').replace(/\s*-\s*Chinese \([^)]*Taiwan[^)]*\)\s*$/i, '').replace(/\s*Online\s*\(Natural\)/i, '（自然語音）');
  }
  function pickVoice() {
    var vs = allVoices();
    if (!vs.length) return;                       // 清單還沒載入，等 voiceschanged
    var rank = function (v) { for (var i = 0; i < PREFER.length; i++) if (PREFER[i].test(v.name)) return i; return /Google/.test(v.name) ? 3 : 4; };
    var tw = vs.filter(isTW).sort(function (a, b) { return rank(a) - rank(b); }), saved = lsGet(VOICE_KEY), auto = autoVoice(vs);
    var mine = saved ? tw.filter(function (v) { return v.voiceURI === saved; })[0] : null;
    voice = mine || auto;
    if (!voiceSel) return;
    voiceSel.innerHTML = '';
    if (!tw.length) {
      voiceSel.innerHTML = '<option value="">此瀏覽器沒有台灣中文語音（使用預設）</option>';
      voiceSel.disabled = true;
    } else {
      voiceSel.disabled = false;
      voiceSel.appendChild(new Option('自動' + (auto ? '（' + shortName(auto) + '）' : ''), ''));
      tw.forEach(function (v) { voiceSel.appendChild(new Option(shortName(v) + (v.localService ? '' : '・線上'), v.voiceURI)); });
      voiceSel.value = mine ? mine.voiceURI : '';
    }
    voiceSel.title = '目前朗讀語音：' + (voice ? voice.name + '（' + voice.lang + '）' : '瀏覽器預設');
  }
  window.scCurrentVoice = function () { return voice ? { name: voice.name, lang: voice.lang, voiceURI: voice.voiceURI, local: voice.localService } : null; };

  if (!TTS) {
    $('mmAutoWrap').hidden = true;
    if ($('mmVoiceWrap')) $('mmVoiceWrap').hidden = true;
  } else {
    pickVoice();
    if (window.speechSynthesis.addEventListener) window.speechSynthesis.addEventListener('voiceschanged', pickVoice);
    else window.speechSynthesis.onvoiceschanged = pickVoice;
    autoBox.checked = lsGet(AUTO_KEY) === '1';
    autoBox.onchange = function () { lsSet(AUTO_KEY, autoBox.checked ? '1' : '0'); if (!autoBox.checked) stopSpeaking(); };
    if (voiceSel) voiceSel.onchange = function () {
      if (voiceSel.value) lsSet(VOICE_KEY, voiceSel.value);
      else { try { window.localStorage.removeItem(VOICE_KEY); } catch (e) { } }
      pickVoice();
      speakText('你好，我是護理標準查詢助理，有問題可以直接問我喔。', null);   // 試聽
    };
  }

  /* ---------- 書面 → 台灣口語念法 ----------
   * 醫療縮寫、單位改成口語（q4h → 每 4 小時一次、mL → 毫升、IV → 靜脈注射）。
   * 不用 lookbehind（舊版 Safari 不支援），以「前一個字不是英文字母」判斷邊界。 */
  var ABBR = [
    [/q\s*(\d{1,2})\s*h(?:rs?)?/gi, '每 $1 小時一次'], [/qd/gi, '每天一次'], [/qod/gi, '隔天一次'], [/bid/gi, '一天兩次'],
    [/tid/gi, '一天三次'], [/qid/gi, '一天四次'], [/qhs|hs/gi, '睡前'], [/prn/gi, '需要時'], [/stat/gi, '立即'],
    [/IV/g, '靜脈注射'], [/IM/g, '肌肉注射'], [/SC|SQ/g, '皮下注射'], [/PO/g, '口服'], [/NPO/g, '禁食']
  ];
  var UNITS = [
    [/mmHg/g, '毫米汞柱'], [/mL|ml|c\.?c\.?/g, '毫升'], [/mcg|μg/g, '微克'], [/mg/g, '毫克'], [/kg/g, '公斤'],
    [/cm/g, '公分'], [/mm/g, '毫米'], [/°C|℃/g, '度'], [/mins?/g, '分鐘'], [/hrs?|h/g, '小時'], [/g(?![A-Za-z])/g, '公克']
  ];
  function wordRe(re) { return new RegExp('(^|[^A-Za-z])(' + re.source + ')(?![A-Za-z])', re.flags); }
  var ABBR_RE = ABBR.map(function (a) { return [wordRe(a[0]), a[0], a[1]]; });
  function spokenize(t) {
    t = String(t || '')
      // 速率：「100 mL/hr」→「每小時 100 mL」、「20 滴/min」→「每分鐘 20 滴」（單位再由下面換成口語）
      .replace(/(\d+(?:\.\d+)?)\s*([A-Za-zμ.]+|滴|毫升)\s*\/\s*(?:hrs?|h|小時)(?![A-Za-z])/g, '每小時 $1 $2')
      .replace(/(\d+(?:\.\d+)?)\s*([A-Za-zμ.]+|滴|毫升)\s*\/\s*(?:mins?|分鐘?)(?![A-Za-z])/g, '每分鐘 $1 $2');
    ABBR_RE.forEach(function (a) {
      t = t.replace(a[0], function (m, pre, word) { return pre + word.replace(new RegExp('^' + a[1].source + '$', a[1].flags.replace('g', '')), a[2]); });
    });
    UNITS.forEach(function (u) {   // 只換緊接在數字後面的單位，例如「5 mL」「37.5℃」
      t = t.replace(new RegExp('(\\d)\\s*(?:' + u[0].source + ')(?![A-Za-z])', 'g'), '$1 ' + u[1]);
    });
    return t;
  }
  // 朗讀前的共同清理：去掉網址、出處編號、條列等符號與括號；括號內是出處、編號、網址就整段不念，
  // 其他補充（例如「手套（無菌）」）保留內容、只拿掉括號
  var REF_IN_PAREN = /來源|出處|參見|見附|附件|示範|p\.\s*\d|第\s*\d+\s*頁|https?:|^\s*[A-Z]{2,4}\d{2,4}/;
  function cleanSpeech(t) {
    return String(t || '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\[來源\s*\d+\]/g, '')
      .replace(/（([^（）]*)）|\(([^()]*)\)|\[([^\[\]]*)\]/g, function (m, a, b, c) {
        var x = a != null ? a : b != null ? b : c;
        return REF_IN_PAREN.test(x) ? '' : ' ' + x + ' ';
      })
      .replace(/【([^】]*)】/g, '$1')
      .replace(/^\s*(?:[-*•●・]|\d+[.、)])\s*/gm, '')
      .replace(/[⚠#*_`>|「」『』]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim();
  }

  // 朗讀內容：Gemini 回傳的 speech（口語版，在 .ai-box 的 data-speech）；沒有時改念答案（去掉符號與括號）
  function textForSpeech(box) {
    if (box.dataset.speech) return spokenize(cleanSpeech(box.dataset.speech));
    var c = box.querySelector('.answer').cloneNode(true);
    Array.prototype.forEach.call(c.querySelectorAll('.cite,.banner'), function (n) { n.remove(); });
    Array.prototype.forEach.call(c.querySelectorAll('li,div'), function (n) { n.appendChild(document.createTextNode('\n')); });
    var t = c.textContent
      .replace(/^以下依示範標準[^\n]*\n/, '')                   // 示範版固定開頭說明不朗讀
      .replace(/\b[A-Z]{2,4}\d{2,4}(?:-\d+)?\b/g, '')         // 標準編號，例 CP902
      .replace(/\bp\.\s*\d+/gi, '')                           // 頁碼
      .replace(/（示範）/g, '');
    return spokenize(cleanSpeech(t));
  }
  // Chrome 朗讀太長的句子會中斷，切成約 120 字以內的段落依序朗讀
  function chunks(t) {
    var out = [];
    t.replace(/([。；！？\n])/g, '$1\u0000').split('\u0000').forEach(function (s) {   // 不用 lookbehind，舊版 Safari 才不會整支程式失效
      s = s.trim(); if (!s) return;
      if (!/[。；！？，、：]$/.test(s)) s += '。';   // 小標題、條列結尾補句號，朗讀時才會停頓
      while (s.length > 120) { out.push(s.slice(0, 120)); s = s.slice(120); }
      if (out.length && out[out.length - 1].length + s.length < 120) out[out.length - 1] += s; else out.push(s);
    });
    return out;
  }
  function setBtn(b, on) {
    if (!b) return;
    b.classList.toggle('on', on);
    b.innerHTML = on ? '⏹ 停止' : '🔊 朗讀';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function stopSpeaking() {
    speakSeq++;
    if (TTS) window.speechSynthesis.cancel();
    setBtn(speakingBtn, false); speakingBtn = null;
  }
  function speak(box, btn) { speakText(textForSpeech(box), btn); }
  function speakText(text, btn) {
    stopSpeaking();
    var parts = chunks(text), seq = speakSeq;
    if (!parts.length) return;
    speakingBtn = btn; setBtn(btn, true);
    if (!voice) pickVoice();             // 第一次朗讀時語音清單可能剛載入
    try { console.info('[朗讀] 語音：' + (voice ? voice.name + '（' + voice.lang + '）' : '瀏覽器預設（zh-TW）') + '，rate ' + RATE + '，pitch ' + PITCH); } catch (e) { }
    setTimeout(function () {             // cancel 後立刻 speak 在 Chrome 偶爾會無聲，稍等一下
      if (seq !== speakSeq) return;
      parts.forEach(function (p, i) {
        var u = new SpeechSynthesisUtterance(p);
        u.lang = voice ? voice.lang : 'zh-TW'; u.rate = RATE; u.pitch = PITCH;
        if (voice) u.voice = voice;
        if (i === parts.length - 1) u.onend = function () { if (seq === speakSeq) { setBtn(btn, false); speakingBtn = null; } };
        u.onerror = function (e) { if (seq === speakSeq && e.error !== 'interrupted' && e.error !== 'canceled') { setBtn(btn, false); speakingBtn = null; } };
        window.speechSynthesis.speak(u);
      });
    }, 60);
  }

  // AI 回答出現時（app.js 動態產生 .ai-box）加上「🔊 朗讀」按鈕；開啟自動朗讀時直接念
  function decorate(isNew) {
    if (!TTS || !thread) return;
    Array.prototype.forEach.call(thread.querySelectorAll('.ai-box'), function (box) {
      if (box.dataset.mm) return;
      box.dataset.mm = '1';
      var title = box.querySelector('.ai-title'); if (!title || !box.querySelector('.answer')) return;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'btn btn-ghost btn-sm mm-speak'; b.title = '朗讀這則回答（再按一次停止）';
      setBtn(b, false);
      b.onclick = function () { if (speakingBtn === b) stopSpeaking(); else speak(box, b); };
      title.appendChild(b);
      var qa = box.closest('.qa'), who = qa && qa.querySelector('.who');
      var hist = !!who && /歷史紀錄/.test(who.textContent);   // 從「我的提問紀錄」重開的回答不自動朗讀
      if (isNew && autoBox.checked && !hist) speak(box, b);
    });
  }
  if (thread && window.MutationObserver) new MutationObserver(function () { decorate(true); }).observe(thread, { childList: true, subtree: true });
  // 「新的提問」或送出新問題時停止朗讀
  var nc = $('newChat'); if (nc) nc.addEventListener('click', stopSpeaking);
  sendBtn.addEventListener('click', function () { if (!recOn) stopSpeaking(); });

  /* =================================================================
   * 3. 拍照查標準
   * ================================================================= */
  var TF_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';
  var MODEL_ID = 'Xenova/clip-vit-base-patch32';
  var MIN_CONF = 0.25;                    // 最高信心低於 25% → 不猜
  var clfPromise = null, onProgress = null;

  // 第一次使用時才載入 transformers.js 與 CLIP 模型（約 150MB，下載後由瀏覽器 Cache Storage 快取）
  function loadClassifier() {
    if (!clfPromise) {
      var files = {};
      clfPromise = import(TF_URL).then(function (tf) {
        tf.env.allowLocalModels = false;  // 模型一律從 Hugging Face Hub 下載，不找本機 /models/
        return tf.pipeline('zero-shot-image-classification', MODEL_ID, {
          dtype: 'q8', device: 'wasm',
          progress_callback: function (p) {
            if (p.status !== 'progress' || !p.file || !p.total) return;
            files[p.file] = { l: p.loaded || 0, t: p.total };
            var L = 0, T = 0; for (var k in files) { L += files[k].l; T += files[k].t; }
            if (onProgress) onProgress(L, T);
          }
        });
      }).catch(function (e) { clfPromise = null; throw e; });
    }
    return clfPromise;
  }

  /**
   * 圖片 → 辨識結果
   *
   * 示範版：在瀏覽器內用 CLIP 做 zero-shot 分類。候選描述來自 sample_standards.json 的
   *   clip_labels（每份標準 4～6 句英文）與 clip_other_labels（與護理無關的照片，例如人臉、
   *   文件、食物），照片不會離開瀏覽器。CLIP 對所有候選描述的機率加總為 1，
   *   同一份標準的描述機率相加 = 該標準的信心。
   *
   * 正式版：改為把圖片 POST 到院內 ASP（例如 S_coach_api.asp?act=img），由院內 Ollama
   *   視覺模型（支援 images 的多模態模型）辨識照片內容並對應到護理標準，回傳與本函式
   *   相同格式的結果；照片只在院內網路傳輸，不送到外部服務。
   *
   * @param {File|Blob} file 使用者拍攝或選擇的圖片
   * @returns {Promise<{top:Array<{code:string,title:string,score:number,label:string}>,
   *                    best:Object|null, other:number, unsure:boolean}>}
   *   top：信心最高的前 3 份標準；unsure：最高信心 < 25% 或「與護理無關」的機率更高
   */
  /* ---------- 3a. Gemini 辨識（優先） ---------- */
  var IMG_MAX_SIDE = 1024, IMG_MAX_BYTES = 2 * 1024 * 1024;

  // 圖片 → 長邊 1024px 的 JPEG（白底，去掉透明與 EXIF）；超過 2MB 再降畫質
  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, IMG_MAX_SIDE / Math.max(w, h));
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
        var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        var qs = [0.85, 0.7, 0.55, 0.4];
        (function next(i) {
          var b64 = c.toDataURL('image/jpeg', qs[i]).split(',')[1] || '';
          var bytes = Math.floor(b64.length * 3 / 4);
          if (bytes <= IMG_MAX_BYTES) return resolve({ data: b64, mime: 'image/jpeg', bytes: bytes, w: c.width, h: c.height });
          if (i + 1 < qs.length) return next(i + 1);
          var e = new Error('圖片壓縮後仍超過 2MB'); e.code = 'toolarge'; reject(e);
        })(0);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('無法讀取這張圖片')); };
      img.src = url;
    });
  }

  function recognizeGemini(file) {
    if (!window.DEMO || !DEMO.callAI) return Promise.reject(new Error('AI 服務未載入'));
    return compressImage(file).then(function (img) {
      return DEMO.callAI({ mode: 'image', image: img.data, mime: img.mime });
    }).then(function (j) {
      var top = (j.matches || []).map(function (m) { return { code: m.code, title: m.title, score: m.score, label: m.reason }; });
      var best = top[0] || null;
      return { by: 'gemini', items: j.items || [], top: top, best: best, other: j.nursing ? 0 : 1,
        unsure: !j.nursing || !best || best.score < MIN_CONF };
    });
  }

  /**
   * 圖片 → 辨識結果：先送 Gemini（/api/ask），失敗時改用瀏覽器內 CLIP
   * @returns 同 recognizeClip，另加 by:'gemini'|'clip'、items（Gemini 看到的技術／醫材）、
   *          aiErr（Gemini 失敗原因，改用 CLIP 時才有）
   */
  function recognizeImage(file) {
    return recognizeGemini(file).catch(function (e) {
      return recognizeClip(file).then(function (r) { r.by = 'clip'; r.aiErr = e && e.message || 'AI 服務沒有回應'; return r; });
    });
  }

  /* ---------- 3b. 瀏覽器內 CLIP（備援） ---------- */
  function recognizeClip(file) {
    return DEMO.ready.then(function (data) {
      var labels = [], owner = [];
      (data.standards || []).forEach(function (s) {
        (s.clip_labels || []).forEach(function (t) { labels.push(t); owner.push(s); });
      });
      (data.clip_other_labels || []).forEach(function (t) { labels.push(t); owner.push(null); });
      if (!labels.length) throw new Error('範例資料中沒有 clip_labels');
      return loadClassifier().then(function (clf) {
        var url = URL.createObjectURL(file);
        return clf(url, labels, { hypothesis_template: 'a photo of {}.' })
          .then(function (out) { URL.revokeObjectURL(url); return out; },
                function (e) { URL.revokeObjectURL(url); throw e; });
      }).then(function (out) {
        var by = {}, other = 0;
        out.forEach(function (o) {
          var s = owner[labels.indexOf(o.label)];
          if (!s) { other += o.score; return; }
          var r = by[s.code] || (by[s.code] = { code: s.code, title: s.title.replace(/（示範）/g, ''), score: 0, label: o.label });
          r.score += o.score;
        });
        var top = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.score - a.score; });
        var best = top[0] || null;
        return { top: top.slice(0, 3), best: best, other: other, unsure: !best || best.score < MIN_CONF || other > best.score };
      });
    });
  }
  window.recognizeImage = recognizeImage;   // 方便測試與日後替換
  window.recognizeClip = recognizeClip;

  var camBtn = $('mmCam'), fileIn = $('mmFile'), panel = $('mmPanel'), thumb = $('mmThumb'), res = $('mmRes'), thumbUrl = null, camSeq = 0;
  camBtn.onclick = function () { fileIn.click(); };   // 手機會出現「拍照／相簿」選項，電腦則是選檔
  $('mmClose').onclick = closePanel;
  function closePanel() {
    camSeq++; panel.hidden = true; res.innerHTML = '';
    if (thumbUrl) { URL.revokeObjectURL(thumbUrl); thumbUrl = null; }
    thumb.removeAttribute('src');
  }
  fileIn.onchange = function () {
    var f = fileIn.files && fileIn.files[0];
    fileIn.value = '';                    // 同一張圖可以再選一次
    if (!f) return;
    if (!/^image\//.test(f.type)) { toast('請選擇圖片檔'); return; }
    var seq = ++camSeq;
    if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    thumbUrl = URL.createObjectURL(f); thumb.src = thumbUrl;
    panel.hidden = false;
    res.innerHTML = '<div class="mm-st" id="mmSt">圖片壓縮後送 Gemini 辨識中…</div>';
    var shown = false;
    onProgress = function (L, T) {
      if (seq !== camSeq) return;
      var pct = Math.min(100, Math.round(L / T * 100));
      if (!shown) { shown = true; res.innerHTML = '<div class="banner warn"><div><b>AI 暫時無法使用</b>，改用瀏覽器內的圖片辨識。</div></div><div class="mm-st" id="mmSt"></div><div class="mm-prog"><i id="mmBar"></i></div><div class="note">第一次使用需下載辨識模型，之後會使用瀏覽器快取。</div>'; }
      $('mmSt').textContent = pct >= 100 ? '模型下載完成，辨識中…' : '下載圖片辨識模型 ' + pct + '%（' + (L / 1048576).toFixed(0) + ' / ' + (T / 1048576).toFixed(0) + ' MB）';
      $('mmBar').style.width = pct + '%';
    };
    var t0 = Date.now();
    recognizeImage(f).then(function (r) {
      if (seq !== camSeq) return;
      showResult(r, Date.now() - t0);
    }).catch(function (e) {
      if (seq !== camSeq) return;
      res.innerHTML = '<div class="banner err"><div>AI 暫時無法使用，瀏覽器內辨識也無法完成（' + esc(e && e.message || e) + '）。第一次使用需連網下載模型；也可以直接打字提問。</div></div>';
    });
  };

  function showResult(r, ms) {
    var h = r.by === 'clip'
      ? '<div class="banner warn"><div><b>AI 暫時無法使用</b>（' + esc(r.aiErr || '') + '），以下為瀏覽器內 CLIP 辨識結果。</div></div><div class="mm-st">圖片辨識結果（前 3 名）</div>'
      : '<div class="mm-st">Gemini 辨識結果' + (r.items && r.items.length ? '：看到 ' + r.items.map(esc).join('、') : '') + '</div>';
    h += r.top.length ? '<ul class="mm-top">' : '';
    r.top.forEach(function (x, i) {
      var pct = Math.round(x.score * 100);
      h += '<li class="' + (i === 0 && !r.unsure ? 'first' : '') + '" title="最接近的描述：' + esc(x.label) + '"><b>' + esc(x.title) + '<span class="note"> ' + esc(x.code) + '</span></b>' +
           '<span class="bar"><i style="width:' + pct + '%"></i></span><span class="pct">' + pct + '%</span></li>';
    });
    h += r.top.length ? '</ul>' : '';
    if (r.unsure) {
      h += '<div class="banner warn"><div>看不太出來，請換一張或直接打字提問。</div></div>';
    } else {
      var q = '這張照片相關的是【' + r.best.title + '】，請問操作重點？';
      setQuestion(q);
      h += '<div class="note" style="margin-top:6px">已把問題帶入輸入框，確認或修改後再按「詢問助理」。</div>';
      setTimeout(function () { qEl.focus(); }, 30);
    }
    res.innerHTML = h;
    res.setAttribute('data-ms', ms);
  }
})();
