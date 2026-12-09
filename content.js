/* 注入网页版元宝的 DOM 代理 v1.2
   发送：DOM 合成事件优先；若文本仍留在输入框，由 background 升级为 CDP 可信输入。
   拦截：以「新增 DOM 节点 + 字符数据变化」为主线逐节点判断，不再依赖大容器整体匹配；
        所有插件代发的消息带 YFA_MSG_V1 标记，直接排除，避免系统提示里的 JSON 示例被误执行。 */
(function () {
  'use strict';

  if (window.__yfaInstalled) return;
  window.__yfaInstalled = true;

  var P = window.YFA.protocol;
  var MARK = P.MARK;

  var CFG = {
    inputSelector: '',
    sendSelector: '',
    replySelector: '',
    useEnter: true,
    debug: true,
    fastScanMs: 350,
    stableMs: 1800,
    /* v1.5 流式输出：动作稳定确认 / 散文稳定 / 半截 JSON 长兜底 */
    streamConfirmMs: 700,
    rawPlainMs: 3500,
    rawStreamMs: 12000,
    /* v1.7 全局流式活跃窗口：页面任何候选文本在此窗口内变化过，
       就认为元宝仍在输出，所有 raw 兜底定时器顺延，绝不在输出中途上报 */
    streamActiveMs: 4000
  };
  try {
    chrome.storage.local.get('yfaConfig').then(function (r) {
      if (r && r.yfaConfig) Object.assign(CFG, r.yfaConfig);
    });
  } catch (e) {}

  var seen = new WeakMap();
  var emittedActions = new Set();
  var emittedRaw = new Set();
  var sentTexts = [];
  var recentTexts = [];
  var observedRoots = new WeakSet();
  var fastTimer = null;
  var lastScanAt = 0;
  var watchFrom = 0;
  var lastFailedText = '';
  var msgSeq = 0;
  var pickState = null;
  var roundSeq = 0;            // 每轮发送 +1：允许连续两轮输出相同动作
  var lastActionAt = 0;        // 捕获动作后抑制尾巴噪声
  var rawEmittedAt = 0;        // 多节点 raw 合并成一条
  var lastReplyText = '';      // 最后一次进入解析流程的回复原文（供「继续运行」重新解析）
  var lastContentChangeAt = 0; // 任意候选文本最后一次变化的时间（流式活跃的全局信号）
  /* 旧内容防重放：文本哈希 -> 首次出现时的轮次号。
     框架重渲染会把历史消息重建为新 Element（seen 里没有），若不拦截，
     旧回复会被当成新回复重新解析——旧 JSON 拿当前轮次号生成新去重 key
     被重复执行（write_file 会把旧内容盖回文件），旧散文则触发纠错打断。 */
  var knownTexts = new Map();
  var allowStale = false;      // 「重新扫描」临时放行旧文本找回漏网回复，下一轮发送时关闭
  /* 已执行过的动作集合（action|input 哈希，跨轮持久）。
     「旧轮次号 + 动作已执行过」才能判定为历史回复重放——
     半自动模式下用户手动补发的消息没有轮次标注，模型可能抄到旧序号，
     但只要动作本身没执行过就必须放行，避免误杀真正的新动作。 */
  var executedActs = new Set();

  /* 元宝当前发送键：<div id="yuanbao-send-btn" aria-label="发送"
     class="SendButton_sendButton__xxx SendButton_disabled__xxx SendButton_sendNot__xxx">
     它是 div（没有 disabled 属性），禁用态只体现在 class 上；且框架在
     mousedown/pointerdown 里提交编辑器状态，只调 .click() 永远不生效。 */
  var YUANBAO_SEND_ID = 'yuanbao-send-btn';
  var DISABLED_RE = /(?:SendButton_(?:disabled|sendNot)__|disabled|is-disabled|not-allowed)/i;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function nodeText(el) { return (el.innerText || el.textContent || '').trim(); }

  function classOf(el) {
    return typeof el.className === 'string' ? el.className : '';
  }

  /* ---------- 代码高亮回复 ----------
     元宝把 JSON 渲染成 <pre><code class="language-json"> 里十几个
     <span class="hljs-*"> 片段。textContent 拼起来是合法 JSON，但
     innerText 可能被 CSS 在片段边界插入换行，且每个片段单独解析必然失败。 */
  function isHighlightContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName.toLowerCase();
    /* hljs-attr / hljs-string 是「片段」token，不是容器；
       若把它们也当容器，每个 span 又会各自排队上报一次噪声。 */
    if (tag === 'span' || tag === 'i' || tag === 'b' || tag === 'em' || tag === 'font') {
      return false;
    }
    if (tag === 'code' || tag === 'pre') return true;
    var cls = classOf(el);
    return /(?:^|\s)hljs(?:\s|$)/.test(cls) ||
           /(?:^|\s)language-[\w-]+(?:\s|$)/.test(cls);
  }

  function highlightContainer(el) {
    var cur = el, up = 0;
    while (cur && cur.nodeType === 1 && up < 6) {
      if (isHighlightContainer(cur)) return cur;
      cur = cur.parentElement; up++;
    }
    return null;
  }

  /* 用 textContent 而非 innerText 拼回被拆碎的 JSON；
     只清不可见字符，保留中文内容里的引号。 */
  function plainText(el) {
    return P.cleanInvisible(el.textContent || el.innerText || '').trim();
  }

  /* 框架用 class 而非属性表达禁用，必须两者都查 */
  function isSendDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    return DISABLED_RE.test(classOf(el));
  }
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    var s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  }
  function relay(payload) {
    payload._id = 'yfa-' + (++msgSeq) + '-' + Date.now();
    try { chrome.runtime.sendMessage({ type: 'YFA_RELAY', payload: payload }).catch(function () {}); }
    catch (e) {}
  }
  function debug(text) {
    if (CFG.debug !== false) relay({ kind: 'debug', text: String(text) });
  }

  /* ---------- 输入框 ---------- */

  function findInput() {
    if (CFG.inputSelector) {
      var e = document.querySelector(CFG.inputSelector);
      if (e) return e;
    }
    var list = Array.prototype.slice.call(
      document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]')
    ).filter(isVisible);
    if (!list.length) return null;
    var score = function (el) {
      var r = el.getBoundingClientRect();
      var meta = ((el.getAttribute('placeholder') || '') + ' ' +
                  (el.getAttribute('aria-label') || '') + ' ' +
                  (el.id || '')).toLowerCase();
      var s = r.bottom * 2 + (r.width * r.height) / 1000;
      if (/输入|提问|问我|发送|message|prompt|chat|ask/.test(meta)) s += 400;
      if (el.getAttribute('contenteditable') === 'true') s += 150;
      return s;
    };
    list.sort(function (a, b) { return score(b) - score(a); });
    return list[0];
  }

  function inputValue(el) {
    if (!el) return '';
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') return String(el.value || '');
    return String(el.innerText || el.textContent || '');
  }

  function describe(el) {
    if (!el) return '(无)';
    var tag = el.tagName.toLowerCase();
    var id = el.id ? '#' + el.id : '';
    var cls = (typeof el.className === 'string' && el.className.trim())
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return tag + id + cls + (el.getAttribute('contenteditable') === 'true' ? '[contenteditable]' : '');
  }

  /* 有些编辑器（含中文输入法场景）只在 compositionend / beforeinput 时
     才把内容提交进框架 state。只派发 input 会让发送键一直停在 disabled。 */
  function fireComposition(el, text) {
    try {
      var CE = window.CompositionEvent || window.Event;
      el.dispatchEvent(new CE('compositionstart',
        { bubbles: true, data: '' }));
      el.dispatchEvent(new CE('compositionend',
        { bubbles: true, data: text }));
    } catch (e) {}
  }

  function setInputText(el, text) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      var proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, '');
      try { el.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true, cancelable: true, inputType: 'insertText', data: text
      })); } catch (e) {}
      setter.call(el, text);
      try { el.dispatchEvent(new InputEvent('input', {
        bubbles: true, inputType: 'insertText', data: text
      })); } catch (e) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      fireComposition(el, text);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    el.focus();
    try {
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}
    try { el.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true, cancelable: true, inputType: 'insertText', data: text
    })); } catch (e) {}
    var ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) {}
    if (!ok || inputValue(el).indexOf(text.slice(0, 20)) < 0) {
      el.innerText = text;
      try { el.dispatchEvent(new InputEvent('input', {
        bubbles: true, inputType: 'insertText', data: text
      })); } catch (e) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    fireComposition(el, text);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /* CDP 阶段专用：先清空，避免 Input.insertText 把系统提示插成两份 */
  function clearInput(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      var proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    el.focus();
    try { document.execCommand('selectAll'); document.execCommand('delete'); } catch (e) {
      el.innerText = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function prepareInput() {
    var el = findInput();
    if (!el) return { ok: false, error: '未找到输入框' };
    el.focus();
    /* 必须清空：DOM 通道已经填过一次，CDP 若再 insertText 会变成两份内容 */
    clearInput(el);
    return { ok: true, cleared: true };
  }

  function stillHasText(text) {
    var el = findInput();
    if (!el) return false;
    var v = inputValue(el);
    var probe = text.slice(0, Math.min(60, text.length));
    return probe.length > 0 && v.indexOf(probe) >= 0;
  }

  function markSent(text) {
    sentTexts.push(String(text));
    if (sentTexts.length > 12) sentTexts.shift();
    lastFailedText = '';
    watchFrom = Date.now();
  }

  /* ---------- 发送按钮 ---------- */

  function buttonLabel(el) {
    return ((el.getAttribute('aria-label') || '') + ' ' +
            (el.getAttribute('title') || '') + ' ' +
            (el.getAttribute('data-testid') || '') + ' ' +
            (el.id || '') + ' ' +
            classOf(el) + ' ' +
            (el.textContent || '').slice(0, 24)).toLowerCase();
  }

  function rankedSendButtons(input) {
    var sels = 'button, [role="button"], [aria-label], [data-testid], div, span, [class*="SendButton" i]';
    var all;
    try { all = Array.prototype.slice.call(document.querySelectorAll(sels)); }
    catch (e) {
      all = Array.prototype.slice.call(document.querySelectorAll(
        'button, [role="button"], [aria-label], [data-testid], div, span'));
    }
    var scored = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!isVisible(el) || el.isContentEditable) continue;
      if (input && (el === input || el.contains(input))) continue;
      var label = buttonLabel(el);
      /* 先算「发送特征分」。位置分只能给已经带发送特征的元素，
         否则页面上任意 div 都会因为靠近输入框而混进候选，
         被 waitSendReady 误判成「发送键已启用」。 */
      var base = 0;
      if (el.id === YUANBAO_SEND_ID) base += 400;   /* 元宝当前版本精确命中 */
      if (/发送|submit|send|发送消|提问/.test(label)) base += 120;
      if (/附件|图片|语音|上传|表情|更多|attach|upload|emoji|more|stop|停止/.test(label)) base -= 90;
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') base += 25;
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') base -= 60;
      /* SendButton_disabled__ / sendNot__ 只降权，不排除：state 同步后 class 会消失 */
      if (/SendButton_(disabled|sendNot)__/.test(classOf(el))) base -= 25;
      if (base <= 0) continue;

      var s = base;
      if (input) {
        var r1 = el.getBoundingClientRect(), r2 = input.getBoundingClientRect();
        s += Math.max(0, 60 - Math.abs(r1.top - r2.top) / 12);
      }
      scored.push({
        el: el, s: s, desc: describe(el),
        label: label.slice(0, 90), disabled: isSendDisabled(el)
      });
    }
    scored.sort(function (a, b) { return b.s - a.s; });
    return scored;
  }

  function candidateDescs() {
    return rankedSendButtons(findInput()).slice(0, 8).map(function (x) {
      return '  [' + Math.round(x.s) + '分] ' + x.desc + (x.disabled ? '  ← disabled' : '') +
        '\n      ' + x.label + '\n      class=' + classOf(x.el).slice(0, 110);
    });
  }

  function findSendButton(input) {
    if (CFG.sendSelector) {
      var b = document.querySelector(CFG.sendSelector);
      if (b) return b;
    }
    var exact = document.getElementById(YUANBAO_SEND_ID);
    if (exact && isVisible(exact)) return exact;
    var cs = rankedSendButtons(input);
    if (cs.length) return cs[0].el;
    var p = input;
    for (var d = 0; d < 4 && p; d++, p = p.parentElement) {
      var btns = p.querySelectorAll('button, [role="button"]');
      for (var k = btns.length - 1; k >= 0; k--) {
        if (isVisible(btns[k]) && !/附件|图片|语音|上传|更多|attach|upload|more/.test(buttonLabel(btns[k]))) {
          return btns[k];
        }
      }
    }
    return null;
  }

  /* 真实点击序列：pointerdown → mousedown → pointerup → mouseup → click。
     元宝的发送 div 在 mousedown 里提交编辑器 state；单独 .click() 会被忽略。 */
  function firePointerSequence(el) {
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    function mk(Type, name, down) {
      var init = {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: x, clientY: y, screenX: x, screenY: y,
        button: 0, buttons: down ? 1 : 0,
        pointerId: 1, pointerType: 'mouse', isPrimary: true
      };
      var e;
      try { e = new Type(name, init); } catch (err) { e = new MouseEvent(name, init); }
      try { Object.defineProperty(e, 'isTrusted', { value: true }); } catch (err2) {}
      return e;
    }
    var PE = window.PointerEvent || window.MouseEvent;
    var ME = window.MouseEvent || PE;
    el.dispatchEvent(mk(PE, 'pointerdown', true));
    el.dispatchEvent(mk(ME, 'mousedown', true));
    el.dispatchEvent(mk(PE, 'pointerup', false));
    el.dispatchEvent(mk(ME, 'mouseup', false));
    el.dispatchEvent(mk(ME, 'click', false));
  }

  /* 等待框架把编辑器内容提交进 state（发送键 class 去掉 disabled / sendNot）。
     期间反复补推 input 与 compositionend，不再用固定 sleep 猜时间。 */
  async function waitSendReady(input, text, ms, pushInput) {
    var t0 = Date.now(), last = '';
    while (Date.now() - t0 < ms) {
      /* 只盯真正的发送键：精确 id 优先，否则取打分最高的一个。
         绝不能因为「某个无关 div 不是 disabled」就认为可以发了。 */
      var exact = document.getElementById(YUANBAO_SEND_ID);
      var cs = rankedSendButtons(input);
      var primary = (exact && isVisible(exact)) ? exact : (cs.length ? cs[0].el : null);
      if (primary && !isSendDisabled(primary)) {
        return { ok: true, waited: Date.now() - t0, desc: describe(primary) };
      }
      last = primary
        ? describe(primary) + ' [' + classOf(primary).slice(0, 80) + ']'
        : '(无候选)';
      await sleep(120);
      if (pushInput !== false && input) {
        try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
        fireComposition(input, text || '');
      }
    }
    return { ok: false, waited: ms, desc: last };
  }

  function pressEnter(el, ctrl) {
    var init = Object.assign({
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true
    }, ctrl ? { ctrlKey: true } : {});
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  async function domSend(text) {
    var input = findInput();
    if (!input) {
      return { ok: false, via: 'dom', still: true,
               error: '未找到输入框，请用「拾取输入框」或填写 inputSelector',
               detail: ['未找到输入框'] };
    }
    /* 每次发送都开启新一轮：轮次号进 actionKey，模型连续两轮输出
       完全相同的动作也不会被误判成重复执行。
       emittedActions 不再按轮清空：key 里已含轮次号，保留它才能拦住
       「重渲染 / 重新扫描」把历史动作拿到新一轮重复执行。
       保留 seen（历史节点靠 lastText 去重，不会被重放）。 */
    roundSeq++;
    allowStale = false;   // 新一轮开始，旧内容防重放恢复生效
    lastActionAt = 0;
    rawEmittedAt = 0;
    watchFrom = Date.now();

    /* 轮次标注：让模型在 JSON 的 round 字段回抄本轮序号，
       插件据此识别最新回复；重渲染的历史回复带旧序号会被直接跳过 */
    text = text + '\n\n' + P.roundTag(roundSeq);

    var detail = ['输入框：' + describe(input)];
    setInputText(input, text);

    /* 关键：等框架把编辑器内容提交进 state，发送键 class 才会去掉 disabled */
    var ready = await waitSendReady(input, text, 2200);
    detail.push(ready.ok
      ? '✓ 发送键已脱离 disabled 态（等待 ' + ready.waited + 'ms，' + ready.desc + '）'
      : '⚠ 等待 ' + ready.waited + 'ms 后仍显示 disabled：' + ready.desc + '（仍会尝试点击）');

    var cs = rankedSendButtons(input).slice(0, 3);
    detail.push('候选：' + cs.map(function (c) {
      return c.desc + (c.disabled ? '[禁用]' : '[可用]');
    }).join(' | '));

    /* 策略 1：完整指针事件序列（含 mousedown，元宝发送 div 靠它提交 state） */
    for (var i = 0; i < cs.length; i++) {
      firePointerSequence(cs[i].el);
      detail.push('指针序列 #' + (i + 1) + ' → ' + cs[i].desc);
      await sleep(420);
      if (!stillHasText(text)) {
        markSent(text);
        detail.push('✓ 输入框已清空，确认发出');
        return { ok: true, via: 'pointer#' + (i + 1), still: false, detail: detail };
      }
      detail.push('  … 文本仍在输入框');
    }

    /* 策略 2：用户自定义选择器 */
    if (CFG.sendSelector) {
      var custom = document.querySelector(CFG.sendSelector);
      if (custom) {
        firePointerSequence(custom);
        await sleep(420);
        if (!stillHasText(text)) {
          markSent(text);
          detail.push('✓ 自定义选择器指针序列发出');
          return { ok: true, via: 'custom-pointer', still: false, detail: detail };
        }
        detail.push('自定义选择器 → 未生效');
      }
    }

    /* 策略 3：键盘兜底（Enter 与 Ctrl+Enter 都试） */
    if (CFG.useEnter !== false) {
      for (var ctrl = 0; ctrl < 2; ctrl++) {
        pressEnter(input, ctrl === 1);
        detail.push('键盘 ' + (ctrl ? 'Ctrl+Enter' : 'Enter'));
        await sleep(420);
        if (!stillHasText(text)) {
          markSent(text);
          detail.push('✓ 输入框已清空，确认发出');
          return { ok: true, via: ctrl ? 'ctrl-enter' : 'enter', still: false, detail: detail };
        }
      }
    }

    lastFailedText = text;
    /* 文本已经进了输入框：用户很可能手动点发送。提前登记为用户气泡，
       这样即使页面没渲染出 MARK，也不会把这条消息误当成模型动作。 */
    sentTexts.push(String(text));
    if (sentTexts.length > 12) sentTexts.shift();
    detail.push('✗ DOM 通道全部策略失败，交由可信输入兜底');
    return {
      ok: false, via: 'dom', still: true,
      error: 'DOM 合成事件未能发出（已尝试完整指针序列 + Enter/Ctrl+Enter）',
      detail: detail
    };
  }

  async function sendTarget() {
    var btn = findSendButton(findInput());
    if (!btn) return { rect: null, label: null, disabled: true };
    try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
    await sleep(140);
    var r = btn.getBoundingClientRect();
    return {
      rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      /* 用 class 判断：div 没有 disabled 属性，SendButton_disabled__ 才是真信号 */
      disabled: isSendDisabled(btn),
      label: buttonLabel(btn).slice(0, 80),
      desc: describe(btn),
      className: classOf(btn)
    };
  }

  /* ---------- 回复拦截 ---------- */

  function containsInput(el) {
    var i = findInput();
    return !!(i && (el === i || el.contains(i)));
  }

  function isUserBubble(el, text) {
    for (var i = 0; i < sentTexts.length; i++) {
      var s = sentTexts[i];
      if (text === s) return true;
      if (s.length > 40 && text.indexOf(s.slice(0, 80)) >= 0) return true;
      if (s.length > 40 && text.length > 20 && s.indexOf(text) === 0) return true;
    }
    var cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    if (/user|self|mine|question/.test(cls) && !/assistant|answer|bot|reply|model/.test(cls)) return true;
    return false;
  }

  function remember(text) {
    recentTexts.push(text.slice(0, 200));
    if (recentTexts.length > 12) recentTexts.shift();
  }

  /* 轮次号进 key：模型连续两轮输出完全相同的动作（例如两次
     list_files）不应被当成「重复执行」而吞掉。 */
  function actionKey(json) {
    return roundSeq + '|' + String(json.action) + '|' +
      P.hashText(JSON.stringify(json.action_input || {}));
  }

  /* ---------- 旧内容防重放 ---------- */
  function isStaleText(text) {
    var kn = knownTexts.get(P.hashText(text));
    return !!(kn && kn.round < roundSeq && !allowStale);
  }
  /* 模型按系统提示在 JSON 的 round 字段回抄本轮序号。
     旧轮次号 + 该动作确实执行过 → 历史回复重放，跳过。 */
  function isReplayedAction(parsed) {
    if (!parsed || parsed.round === undefined || allowStale) return false;
    var vr = Number(parsed.round);
    if (isNaN(vr) || vr < 1 || vr >= roundSeq) return false;
    return executedActs.has(String(parsed.action) + '|' +
      P.hashText(JSON.stringify(parsed.action_input || {})));
  }
  function markActionExecuted(parsed) {
    executedActs.add(String(parsed.action) + '|' +
      P.hashText(JSON.stringify(parsed.action_input || {})));
    if (executedActs.size > 3000) executedActs.clear();
  }
  function rememberText(text) {
    if (!text || text.indexOf(MARK) >= 0) return;
    var h = P.hashText(text);
    if (!knownTexts.has(h)) knownTexts.set(h, { round: roundSeq, at: Date.now() });
    if (knownTexts.size > 20000) {
      var it = knownTexts.keys();
      for (var i = 0; i < 10000; i++) knownTexts.delete(it.next().value);
    }
  }
  /* 追加式节点的「本轮新内容」：节点从更早轮次存活至今、且新文本只是在
     旧文本尾部追加时，只有后缀才是本轮回复。非追加场景返回全文。 */
  function freshPart(st, text) {
    if (st.prevText && st.firstRound < roundSeq &&
        text.length > st.prevText.length &&
        text.lastIndexOf(st.prevText, 0) === 0) {
      return text.slice(st.prevText.length);
    }
    return text;
  }

  function emitAction(parsed, text) {
    if (isStaleText(text)) {
      debug('✗ 旧轮次的回复文本，跳过（防止重放历史动作）');
      return false;
    }
    if (isReplayedAction(parsed)) {
      debug('✗ 动作带旧轮次号 ' + parsed.round + ' 且已执行过：历史回复重放，跳过');
      return false;
    }
    var key = actionKey(parsed);
    if (emittedActions.has(key)) return false;
    emittedActions.add(key);
    markActionExecuted(parsed);
    lastActionAt = Date.now();
    debug('✓ 捕获动作 ' + key + ' · 来源文本 ' + text.length + ' 字');
    relay({ kind: 'reply', text: text, json: parsed, at: Date.now() });
    return true;
  }

  function emitRaw(text) {
    if (isStaleText(text)) return;
    /* 动作刚捕获：后续流式尾巴 / 祖先容器的拼接文本都是噪声，一律不报。
       否则「散文」会被当成新回复，控制器发纠错把元宝带偏。 */
    if (Date.now() - lastActionAt < 8000) return;
    /* 同一条回复常同时命中 code / pre / 气泡多个节点，合并成一条 */
    if (Date.now() - rawEmittedAt < 3000) return;
    var h = P.hashText(text);
    if (emittedRaw.has(h)) return;
    emittedRaw.add(h);
    rawEmittedAt = Date.now();
    relay({ kind: 'reply', text: text, json: null, at: Date.now() });
  }

  /* ---------- 流式稳定状态机（v1.5） ----------
     元宝回复是逐块追加的。任何「半截」都不能上报成非 JSON 回复，
     完整动作也要等文本稳定一小会儿再确认，避免抓到中间版本。

     关键点：只有【文本真的变了】才重排计时器。全量兜底扫描会反复
     inspect 同一批节点，若每次都重置 timer，稳定定时器会被活活饿死。 */
  function noteNode(el, text, parsed, v) {
    var st = seen.get(el) || {
      timer: null, settleTimer: null, lastText: null, done: false,
      firstRound: roundSeq, prevText: null, extends: 0
    };
    if (st.lastText === text) return;      // 文本未变：让已有 timer 自然到期
    /* 旧内容防重放：更早轮次出现过的文本再次出现（节点被框架重渲染成
       新 Element），绝不能当成本轮新回复重新解析。 */
    if (isStaleText(text)) {
      st.lastText = text;
      seen.set(el, st);
      return;
    }
    var prevText = st.lastText;
    rememberText(text);
    st.prevText = prevText;
    st.lastText = text;
    seen.set(el, st);
    if (text && text.indexOf(MARK) < 0) lastReplyText = text;
    /* 全局活跃信号：任何候选文本变化都说明页面正在更新（大概率是流式输出中），
       所有节点的 raw 兜底定时器据此顺延，见 rawTick 里的活跃保护 */
    lastContentChangeAt = Date.now();
    if (st.done) return;                  // 该节点已产出动作，尾巴不再处理

    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }

    /* 跨轮追加的容器：整体文本的「最后一个完整 JSON」在流式稳定间隙里
       往往是上一轮的动作。这种节点只把本轮新增的后缀当成本轮回复来解析。 */
    var base = freshPart(st, text);
    if (base !== text) {
      var sObj = P.extractJson(base);
      var sVal = sObj ? P.validateAction(sObj) : null;
      if (sVal && sVal.ok) {
        parsed = sObj; v = sVal;          // 后缀里的完整动作才是本轮的
      } else {
        /* 后缀是半截 JSON 或纯文本：这一刻绝不上报动作——整体文本
           解析出的「最后一个动作」只会是上一轮的旧动作 */
        parsed = null; v = { ok: false };
      }
    }

    var hasAction = !!(v && v.ok);

    /* 序号防重放：带旧轮次号且动作已执行过的回复是历史消息（重渲染/重放）。
       整体跳过，也不走 raw 兜底（那会把它当散文触发纠错打断输出）。 */
    if (hasAction && isReplayedAction(parsed)) {
      debug('✗ 回复带旧轮次号 ' + parsed.round + ' 且动作已执行过：历史回复，跳过');
      return;
    }
    var looksJson = text.indexOf('{') >= 0 || text.indexOf('"action"') >= 0 ||
                    text.indexOf('```') >= 0 || text.indexOf('“action”') >= 0;

    /* 完整对象但 JSON 不合法（模型在 content 里漏转义源码）。
       门槛必须严：以 字符串闭引号 + 两个右花括号 收尾，说明对象真的输出完了。
       流式半截（例如停在代码里的 } 或 print("Hello）不会匹配，
       因此绝不会把半截源码抢救成 write_file 写进用户文件。 */
    var probe = text.replace(/```(?:json|JSON)?/g, '').trim();
    var completeLooking = looksJson &&
      text.indexOf('"action"') >= 0 &&
      /"\s*\}\s*\}\s*$/.test(probe);

    if (hasAction) {
      /* 合法动作 = JSON 已闭合。但流式最后可能还会追加文字 / 修正示例，
         所以短稳定窗口后再确认，确认时文本必须没再变。 */
      var snap = text, obj = parsed;
      st.settleTimer = setTimeout(function () {
        st.settleTimer = null;
        if (st.done || st.lastText !== snap) return;
        /* 注意：绝不能因为 el.isConnected === false 就丢弃——
           元宝流式结束后常把占位节点替换成最终渲染节点，此刻完整 JSON
           可能只存在于这个已断开的旧节点上，它是唯一的上报证据。 */
        st.done = true;
        emitAction(obj, snap);
      }, CFG.streamConfirmMs || 700);
      /* 动作已就绪，不排 raw 计时器：避免尾巴触发纠错 */
      return;
    }

    if (completeLooking) {
      /* 短稳定窗口后做「转义抢救」：同样要求文本没再变，
         且只在这一条路径上允许把非法 JSON 变成可执行动作。 */
      var snapC = text;
      st.settleTimer = setTimeout(function () {
        st.settleTimer = null;
        if (st.done || st.lastText !== snapC) return;
        /* 只在「本轮新内容」里做转义抢救，避免把上一轮的动作抢救出来重放 */
        var salv = P.extractJsonSalvage(freshPart(st, snapC));
        var sv = salv ? P.validateAction(salv) : { ok: false };
        if (sv.ok) {
          st.done = true;
          debug('✓ 转义抢救成功 → ' + sv.action + '（原文不是合法 JSON）');
          emitAction(salv, snapC);
          return;
        }
        emitRaw(snapC);
      }, CFG.streamConfirmMs || 700);
      return;
    }

    /* 没有合法动作：
       - 疑似流式半截 JSON（含 { / "action" / 围栏）→ 长兜底，绝不用短超时
       - 纯散文 → 常规稳定窗口，仍保留纠错能力 */
    var delay = looksJson ? (CFG.rawStreamMs || 12000)
                          : (CFG.rawPlainMs || 2800);
    var snap2 = text;
    var activeMs = CFG.streamActiveMs || 4000;
    function rawTick() {
      st.timer = null;
      if (st.lastText !== snap2) return;    // 文本又变了：交给最新状态的计时器
      if (snap2.indexOf(MARK) >= 0) return;
      /* 全局流式活跃保护：页面上任何候选文本最近还在变化，说明元宝大概率
         仍在输出（本节点可能只是先定格的 UI 文本/旧快照）。此时顺延，
         绝不在输出中途上报「非 JSON 回复」。最多顺延 200 次（约 13 分钟）。
         注意：不做 isConnected 检查——框架替换节点后，旧节点可能是
         唯一还带着完整 JSON 的载体，丢弃它动作就永远丢了。 */
      if (Date.now() - lastContentChangeAt < activeMs &&
          (st.extends = (st.extends || 0) + 1) <= 200) {
        st.timer = setTimeout(rawTick, activeMs);
        return;
      }
      /* 末尾追加了文字 / 围栏导致没匹配到 "}} 时，这里再抢救一次。
         同样只搜「本轮新内容」，绝不把上一轮的动作抢救出来重放 */
      var base2 = freshPart(st, snap2);
      var salv = P.extractJsonSalvage(base2);
      var sv = salv ? P.validateAction(salv) : { ok: false };
      if (sv.ok) {
        st.done = true;
        debug('✓ 长兜底转义抢救成功 → ' + sv.action);
        emitAction(salv, snap2);
        return;
      }
      emitRaw(base2);
    }
    st.timer = setTimeout(rawTick, delay);
  }

  function inspect(el) {
    if (!el || el.nodeType !== 1) return;
    if (containsInput(el)) return;

    var hc = highlightContainer(el);
    /* 关键：代码高亮把一段 JSON 拆成十几个 span。
       若让每个片段都走一遍，长字符串片段会各自排队上报一条
       「非 JSON 回复」，十几条涌进控制器直接把 ReAct 循环掐断。
       片段一律跳过，只由最外层 <code>/<pre> 容器统一解析。 */
    if (hc && hc !== el) return;

    /* 容器用 textContent 拼回：innerText 会被 CSS 在 span 边界插入换行，
       落在字符串字面量里就会让 JSON.parse 直接失败。
       纯文本段落（元宝的 <div class="ybc-p">）没有 span 边界，innerText 即可。 */
    var text = hc ? plainText(hc) : nodeText(el);
    /* 流式第一块可能只有 "{" 或 "```json"，容器路径放宽到 2 字，
       好让状态机尽早进入「疑似流式」的长兜底模式。 */
    var minLen = hc ? 2 : 8;
    if (!text || text.length < minLen || text.length > 60000) return;
    /* 高亮代码块里连 { 都没有（例如 Markdown 展示的别的代码），
       不是 ReAct 动作，不必当成「未遵循协议」去触发纠错。 */
    if (hc && text.indexOf('{') < 0) return;
    if (text.indexOf(MARK) >= 0) return;          // 插件自己发的消息
    /* UI 噪音（深度思考徽章、复制/重新生成按钮等）不是模型回复，
       绝不能进入状态机——它们先定格，3.5s 散文兜底会把正在流式
       输出的回复当成「非 JSON 回复」上报，纠错提示插队打断输出。 */
    if (!hc && P.isUiNoise(text)) return;
    if (isUserBubble(el, text)) return;
    if (!isVisible(el)) return;

    remember(text);
    var parsed = P.extractJson(text);
    var v = parsed ? P.validateAction(parsed) : { ok: false };
    /* 双保险：<div class="ybc-p"> 这类富文本段落里若夹了 <br> 或
       智能引号，innerText 会坏掉；改用 textContent 再拼一次。
       流式半截时两边都解析不出动作，自然落到「疑似流式」分支。 */
    if (!v.ok && !hc) {
      var t2 = plainText(el);
      if (t2 && t2 !== text) {
        var p2 = P.extractJson(t2);
        if (p2) {
          var v2 = P.validateAction(p2);
          if (v2.ok) { parsed = p2; v = v2; text = t2; }
        }
      }
    }
    noteNode(el, text, parsed, v);
  }

  function walk(node, depth) {
    if (!node || depth > 8) return;
    if (node.nodeType === 1) {
      if (node.shadowRoot) attachRoot(node.shadowRoot);
      inspect(node);
      var kids = node.children || [];
      for (var i = 0; i < kids.length && i < 80; i++) walk(kids[i], depth + 1);
      if (node.shadowRoot) {
        var sk = node.shadowRoot.children || [];
        for (var j = 0; j < sk.length && j < 40; j++) walk(sk[j], depth + 1);
      }
    }
  }

  function onMutations(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      if (m.type === 'childList' && m.addedNodes) {
        for (var j = 0; j < m.addedNodes.length; j++) {
          if (Date.now() < watchFrom) continue;
          var n = m.addedNodes[j];
          walk(n, 0);
          /* 流式新增节点常是纯 Text 节点（ybc-p 段落、hljs span 里的文字），
             walk 只看 Element，必须回头向上检查承载它的容器：
             - 高亮最后一个 } 的 span → 检查 <code> 容器才能立刻闭合动作
             - 纯文本 ybc-p 逐块追加 → 检查该 div 才能推进稳定窗口
             全量扫描仍作为兜底，不依赖它做实时捕获。 */
          var cur = n.nodeType === 1 ? n : (n.parentElement || m.target.parentElement);
          var up = 0;
          while (cur && cur.nodeType === 1 && up < 5) {
            inspect(cur);
            if (isHighlightContainer(cur)) break;
            cur = cur.parentElement; up++;
          }
        }
      } else if (m.type === 'characterData') {
        if (Date.now() < watchFrom) continue;
        var p = m.target.parentElement;
        if (p) {
          if (p.shadowRoot) attachRoot(p.shadowRoot);
          var cur = p, up = 0;
          while (cur && up < 3) { inspect(cur); cur = cur.parentElement; up++; }
        }
      }
    }
    scheduleScan();
  }

  function attachRoot(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    var o = new MutationObserver(onMutations);
    o.observe(root, { childList: true, subtree: true, characterData: true });
  }

  /* 全量兜底：按文本长度升序，优先检查小节点（单条消息），避免大容器吞掉回复 */
  function collectCandidates() {
    var nodes;
    if (CFG.replySelector) {
      nodes = Array.prototype.slice.call(document.querySelectorAll(CFG.replySelector));
    } else {
      nodes = Array.prototype.slice.call(document.querySelectorAll('body *'));
      if (nodes.length > 5000) nodes = nodes.slice(-5000);
    }
    var input = findInput();
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      /* 高亮片段（hljs-* span）单独看既没有完整 JSON，又会大量挤进
         候选列表把真正的 code 容器挤掉；只保留容器本身。 */
      var hc = highlightContainer(el);
      if (hc && hc !== el) continue;
      var raw = el.textContent || '';
      if (raw.length < 8 || raw.length > 60000) continue;
      if (raw.indexOf('{') < 0 && raw.indexOf('"action"') < 0) continue;
      if (raw.indexOf(MARK) >= 0) continue;
      if (input && (el === input || el.contains(input))) continue;
      out.push(el);
    }
    out.sort(function (a, b) {
      return (a.textContent || '').length - (b.textContent || '').length;
    });
    return out.slice(0, 90);
  }

  function scan() {
    lastScanAt = Date.now();
    var list = collectCandidates();
    for (var i = 0; i < list.length; i++) inspect(list[i]);
  }

  function scheduleScan() {
    var gap = CFG.fastScanMs || 350;
    var wait = Math.max(60, gap - (Date.now() - lastScanAt));
    clearTimeout(fastTimer);
    fastTimer = setTimeout(scan, wait);
  }

  function prime() {
    emittedActions.clear();
    emittedRaw.clear();
    sentTexts.length = 0;
    recentTexts.length = 0;
    lastFailedText = '';
    lastActionAt = 0;
    rawEmittedAt = 0;
    lastReplyText = '';
    lastContentChangeAt = 0;
    seen = new WeakMap();
    watchFrom = Date.now();
    var list = collectCandidates();
    for (var i = 0; i < list.length; i++) {
      /* 与 inspect 一致用 textContent，否则历史高亮代码块会被当成新回复。
         lastText 写入后，全量扫描再碰到这些节点会直接 return，
         既不会重放历史动作，也不会把历史散文上报成新回复。 */
      var t = plainText(list[i]);
      if (t) emittedRaw.add(P.hashText(t));
      /* done 保持 false：有些 UI 会复用同一个 div 渲染下一条消息，
         届时文本会变，必须允许重新进入状态机。历史节点靠 lastText 去重。 */
      seen.set(list[i], {
        timer: null, settleTimer: null, lastText: t, done: false, primed: true,
        firstRound: roundSeq, prevText: null, extends: 0
      });
    }
    /* 把页面上当前所有文本登记进 knownTexts：任务运行期间框架重渲染 /
       虚拟列表重挂载让历史消息以新 Element 出现时，一律按旧内容跳过。 */
    var all = document.querySelectorAll('body *');
    var from = all.length > 5000 ? all.length - 5000 : 0;
    for (var j = all.length - 1; j >= from; j--) {
      var tt = (all[j].textContent || '').trim();
      if (tt.length >= 2 && tt.length <= 60000) rememberText(tt);
    }
    debug('prime 完成：已屏蔽 ' + list.length + ' 个历史候选节点、' +
      knownTexts.size + ' 条历史文本（含高亮容器）');
  }

  attachRoot(document.body);
  attachRoot(document.documentElement);
  document.addEventListener('DOMContentLoaded', function () { attachRoot(document.body); });

  /* ---------- 元素拾取器（高级设置里的三个「拾取」按钮） ---------- */

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      var tag = cur.tagName.toLowerCase();
      var cls = (typeof cur.className === 'string' ? cur.className : '')
        .trim().split(/\s+/).filter(function (c) {
          return c && !/\d{4,}|random|hash|css-[a-z0-9]{6}/i.test(c);
        }).slice(0, 2);
      var sel = tag + (cls.length ? '.' + cls.map(function (c) { return CSS.escape(c); }).join('.') : '');
      var parent = cur.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (x) {
          try { return x.matches(sel); } catch (e) { return false; }
        });
        if (same.length > 1) {
          sel += ':nth-of-type(' + (Array.prototype.indexOf.call(parent.children, cur) + 1) + ')';
        }
      }
      parts.unshift(sel);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function clearHighlight() {
    if (pickState && pickState.hover && pickState.hover.style) {
      pickState.hover.style.outline = pickState.prevOutline || '';
    }
  }

  function onPickMove(e) {
    if (!pickState) return;
    var el = e.target;
    if (!(el instanceof Element)) return;
    clearHighlight();
    pickState.hover = el;
    pickState.prevOutline = el.style.outline;
    el.style.outline = '3px solid #2f6bff';
  }

  function onPickClick(e) {
    if (!pickState) return;
    e.preventDefault();
    e.stopPropagation();
    var el = e.target;
    if (!(el instanceof Element)) return;
    var selector = cssPath(el);
    var field = pickState.field;
    var desc = describe(el) + ' · 文本：' + nodeText(el).slice(0, 60);
    endPick();
    relay({ kind: 'picked', field: field, selector: selector, desc: desc });
  }

  function onPickKey(e) {
    if (e.key === 'Escape' && pickState) {
      e.preventDefault();
      var field = pickState.field;
      endPick();
      relay({ kind: 'picked', field: field, selector: '', desc: 'Esc 取消' });
    }
  }

  function startPick(field) {
    endPick();
    pickState = { field: field, hover: null, prevOutline: '' };
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('click', onPickClick, true);
    document.addEventListener('keydown', onPickKey, true);
  }

  function endPick() {
    clearHighlight();
    pickState = null;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
  }

  /* ---------- 消息接口 ---------- */

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    (async function () {
      switch (msg.type) {
        case 'YFA_PING':
          sendResponse({ ok: true, url: location.href, hasInput: !!findInput() });
          break;
        case 'YFA_STATUS': {
          var input = findInput();
          var sb = findSendButton(input);
          sendResponse({
            ok: true, url: location.href,
            hasInput: !!input,
            inputDesc: describe(input),
            inputValueLength: inputValue(input).length,
            candidateNodes: collectCandidates().length,
            highlightContainers: document.querySelectorAll(
              'code[class*="language-"], code.hljs, pre > code').length,
            candidates: candidateDescs(),
            sendBtn: sb ? {
              desc: describe(sb), className: classOf(sb),
              disabled: isSendDisabled(sb), ariaLabel: sb.getAttribute('aria-label') || ''
            } : null,
            yuanbaoSendFound: !!document.getElementById(YUANBAO_SEND_ID),
            pending: !!lastFailedText,
            config: CFG,
            recentTexts: recentTexts.slice(-6)
          });
          break;
        }
        case 'YFA_CONFIG':
          Object.assign(CFG, msg.config || {});
          try { await chrome.storage.local.set({ yfaConfig: CFG }); } catch (e) {}
          sendResponse({ ok: true, config: CFG });
          break;
        /* CDP 用可信输入插入文本后，等发送键真正 enabled 再点击 */
        case 'YFA_WAIT_READY': {
          var rdy = await waitSendReady(findInput(), '', msg.ms || 1800, false);
          var rb = findSendButton(findInput());
          sendResponse({
            ok: rdy.ok, waited: rdy.waited, desc: rdy.desc,
            className: rb ? classOf(rb) : '', disabled: isSendDisabled(rb)
          });
          break;
        }
        case 'YFA_PRIME':
          prime();
          sendResponse({ ok: true });
          break;
        case 'YFA_RESCAN':
          /* 保留 emittedActions 与 emittedRaw：重新扫描绝不能重放已经执行过
             的动作，也不能把已上报过的散文再报一遍。只重置节点状态。
             allowStale 临时放行旧文本重新进入状态机，找回漏掉的回复——
             已执行过的动作会被保留的 emittedActions key 挡住。 */
          seen = new WeakMap();
          rawEmittedAt = 0;
          allowStale = true;
          scheduleScan();
          debug('已重新全量扫描（临时放行旧文本，动作去重保留，不会重放写操作）');
          sendResponse({ ok: true });
          break;
        /* 「继续运行」用：取回代理记录的最后一条回复原文，供面板重新解析 */
        case 'YFA_LAST_REPLY':
          sendResponse({ ok: true, text: lastReplyText });
          break;
        /* 「继续运行」重新解析出动作后登记到这里：content 稍后若自己捕获到
           同一条回复，会被 emittedActions 去重，避免同一动作被执行两次 */
        case 'YFA_MARK_ACTION': {
          var mk = actionKey(msg.json || {});
          emittedActions.add(mk);
          if (msg.json) markActionExecuted(msg.json);
          debug('继续运行已登记动作 ' + mk + '（防止后续重复执行）');
          sendResponse({ ok: true });
          break;
        }
        /* 半自动模式：用户在元宝页面手动点发送前，插件可先重置轮次，
           保证流式状态机以干净状态迎接这一轮回复。 */
        case 'YFA_ROUND_START':
          roundSeq++;
          allowStale = false;   // 新一轮开始，旧内容防重放恢复生效
          lastActionAt = 0;
          rawEmittedAt = 0;
          watchFrom = Date.now();
          debug('新一轮回复开始（roundSeq=' + roundSeq + '）');
          sendResponse({ ok: true });
          break;
        case 'YFA_DOM_SEND':
          sendResponse(await domSend(msg.text));
          break;
        case 'YFA_SEND': /* 兼容旧调用；正常路径由 SW 接管 */
          sendResponse(await domSend(msg.text));
          break;
        case 'YFA_PREPARE':
          sendResponse(prepareInput());
          break;
        case 'YFA_SEND_TARGET':
          sendResponse(await sendTarget());
          break;
        case 'YFA_CHECK_SENT': {
          var sent = !stillHasText(msg.text);
          if (sent) markSent(msg.text);
          sendResponse({ ok: true, sent: sent });
          break;
        }
        case 'YFA_PICK':
          startPick(msg.field);
          debug('拾取模式开启：' + msg.field);
          sendResponse({ ok: true });
          break;
        case 'YFA_PICK_CANCEL':
          endPick();
          sendResponse({ ok: true });
          break;
        case 'YFA_STOP':
          clearTimeout(fastTimer);
          endPick();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown content message: ' + msg.type });
      }
    })();
    return true;
  });

  relay({ kind: 'ready', url: location.href, hasInput: !!findInput(), at: Date.now() });
})();
