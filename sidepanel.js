/* Agent 控制器 v1.1
   用户输入 -> 元宝(ReAct JSON) -> 本地文件动作 -> Observation -> 循环
   关键改动：自动发送失败不关闭循环，支持「手动发送 + 插件接管」半自动模式。 */
(function () {
  'use strict';
  var P = window.YFA.protocol;
  var FS = window.YFA.fs;
  var $ = function (id) { return document.getElementById(id); };

  var DEFAULTS = {
    dom: {
      inputSelector: '', sendSelector: '', replySelector: '',
      useEnter: true, fastScanMs: 160, stableMs: 1400, debug: true
    },
    maxSteps: 20,
    maxReadKB: 512,
    autoWrite: false,   /* 勾选后 write_file 不弹确认直接写入（仍自动备份） */
    backup: true,
    appendReminder: true,
    cdpEnabled: true,
    ctrlEnter: false,
    extraPrompt: ''
  };

  var S = {
    running: false,
    busy: false,
    step: 0,
    invalid: 0,
    roundCorrected: false,   /* 本轮是否已发过纠错：同一轮的多条 raw 只纠错/计数一次 */
    replyQueue: [],          /* busy 期间到达的合法动作，执行完再处理，避免被永久丢弃 */
    started: false,          /* 是否已启动过任务（决定「继续运行」按钮是否可用） */
    lastReply: null,         /* 最后一条回复载荷（含原文与解析结果），供「继续运行」重新解析 */
    lastObs: null,           /* 最后一次动作的 Observation 文本，供补发 */
    tabId: null,
    cfg: null,
    pending: null,
    watchdog: null,
    correctionTimer: null,
    cancelConfirm: null
  };

  /* ---------- 基础工具 ---------- */

  function log(kind, title, body) {
    var box = $('log');
    var e = document.createElement('div');
    e.className = 'entry ' + kind;
    var t = document.createElement('div'); t.className = 't'; t.textContent = title;
    var b = document.createElement('div'); b.className = 'b';
    b.textContent = String(body == null ? '' : body);
    e.appendChild(t); e.appendChild(b);
    box.appendChild(e);
    box.scrollTop = box.scrollHeight;
  }

  function setState(cls, text) {
    var el = $('bridgeState');
    el.className = 'state' + (cls ? ' ' + cls : '');
    el.textContent = text;
  }

  function updateUI() {
    var dot = $('statusDot');
    dot.className = 'dot' + (S.running ? (S.busy ? ' busy' : ' on') : '');
    $('start').disabled = S.running;
    $('stop').disabled = !S.running;
    $('resume').disabled = S.running || !S.started;
    $('stepBadge').textContent = '步数 ' + S.step;
    $('dirHint').textContent = FS.root
      ? '已授权目录：' + FS.name + '（重开面板后如提示权限失效，点「恢复授权」）'
      : '未授权。插件只能访问你主动选择的目录，路径被限制在该目录内。';
    $('runHint').textContent = S.running
      ? '运行中：保持本面板打开。若自动发送未生效，直接去元宝页面手动点发送，插件会自动接管后续循环。'
      : (S.started
        ? '循环已停止。点「继续运行」会重新解析元宝返回的最后一条回复并接着执行，无需重新下发任务。'
        : '首次运行会自动打开并连接网页版元宝，请先确保已登录。');
  }

  async function send(msg) {
    try { return await chrome.runtime.sendMessage(msg); }
    catch (e) { return null; }
  }

  async function toTab(payload) {
    var r = await send({ type: 'YFA_TO_TAB', tabId: S.tabId, payload: payload });
    if (!r || !r.ok) {
      throw new Error((r && r.error) || '与元宝标签页通信失败（页面是否已打开并登录？）');
    }
    return r.result;
  }

  function armWatchdog() {
    clearTimeout(S.watchdog);
    S.watchdog = setTimeout(function () {
      if (!S.running) return;
      log('warn', '30 秒未收到回复',
        '请确认元宝是否已回复。若已回复但插件没反应，点「重新扫描回复」；也可在高级设置里「拾取回复节点」。');
      setState('warn', '等待回复超时 — 可手动点发送或重新扫描');
    }, 30000);
  }

  function showPending(text, r) {
    S.pending = text;
    $('pendingPreview').textContent = text.length > 1200 ? text.slice(0, 1200) + '\n…（共 ' + text.length + ' 字符）' : text;
    $('pendingCard').classList.remove('hidden');
    if (r && r.detail && r.detail.length) log('info', '发送策略逐项结果', r.detail.join('\n'));
    if (r && r.candidates && r.candidates.length) {
      log('info', '页面上的候选发送按钮（按打分排序）', r.candidates.join('\n'));
    }
  }

  function hidePending() {
    S.pending = null;
    $('pendingCard').classList.add('hidden');
  }

  /* 返回 true=已发出；false=未发出（循环仍保持运行，等待手动发送） */
  async function sendToYuanbao(text) {
    /* 先开新一轮：即使自动发送失败、用户手动点发送，
       流式状态机也以干净状态迎接这一轮回复。失败不影响主流程。 */
    try { await toTab({ type: 'YFA_ROUND_START' }); } catch (e) {}
    /* 每条发出的消息开启一轮：本轮的多条非 JSON 上报只纠错/计数一次 */
    S.roundCorrected = false;
    var r;
    try {
      r = await toTab({ type: 'YFA_SEND', text: text });
    } catch (e) {
      r = { ok: false, error: String(e && e.message ? e.message : e) };
    }
    if (!r || !r.ok) {
      showPending(text, r);
      log('warn', '自动发送未生效', (r && r.error) || '未知原因');
      setState('warn', '自动发送未生效 — 请去元宝页面手动点发送，插件会继续接管');
      return false;
    }
    hidePending();
    log('out', '→ 发送给元宝 [' + (r.via || '?') + ']',
      text.length > 900 ? text.slice(0, 900) + '\n…（共 ' + text.length + ' 字符）' : text);
    setState('on', '已发出消息 · 等待元宝返回 JSON 动作');
    armWatchdog();
    return true;
  }

  /* ---------- 配置 ---------- */

  function clampInt(v, lo, hi, dft) {
    var n = parseInt(v, 10);
    return isNaN(n) ? dft : Math.max(lo, Math.min(hi, n));
  }

  function readConfig() {
    return {
      dom: {
        inputSelector: $('inputSelector').value.trim(),
        sendSelector: $('sendSelector').value.trim(),
        replySelector: $('replySelector').value.trim(),
        useEnter: $('useEnter').checked,
        debug: $('debug').checked,
        fastScanMs: 160,
        stableMs: 1400
      },
      maxSteps: clampInt($('maxSteps').value, 1, 100, 20),
      maxReadKB: clampInt($('maxReadKB').value, 16, 2048, 512),
      autoWrite: $('autoWrite').checked,
      backup: $('backup').checked,
      appendReminder: $('appendReminder').checked,
      cdpEnabled: $('cdpEnabled').checked,
      ctrlEnter: $('ctrlEnter').checked,
      extraPrompt: $('extraPrompt').value
    };
  }

  function applyConfig(c) {
    $('inputSelector').value = c.dom.inputSelector || '';
    $('sendSelector').value = c.dom.sendSelector || '';
    $('replySelector').value = c.dom.replySelector || '';
    $('useEnter').checked = c.dom.useEnter !== false;
    $('debug').checked = c.dom.debug !== false;
    $('maxSteps').value = c.maxSteps;
    $('maxReadKB').value = c.maxReadKB;
    $('autoWrite').checked = c.autoWrite === true;
    $('backup').checked = c.backup !== false;
    $('appendReminder').checked = c.appendReminder !== false;
    $('cdpEnabled').checked = c.cdpEnabled !== false;
    $('ctrlEnter').checked = !!c.ctrlEnter;
    $('extraPrompt').value = c.extraPrompt || '';
  }

  async function loadConfig() {
    var r = await chrome.storage.local.get('yfaConfigFull');
    var c = JSON.parse(JSON.stringify(DEFAULTS));
    if (r && r.yfaConfigFull) {
      Object.assign(c, r.yfaConfigFull);
      c.dom = Object.assign({}, DEFAULTS.dom, r.yfaConfigFull.dom || {});
      /* 旧版本迁移：原来「取消勾选 confirmWrite」= 免确认写入 → autoWrite = true */
      if (c.autoWrite === undefined) {
        c.autoWrite = r.yfaConfigFull.confirmWrite === false;
      }
    }
    S.cfg = c;
    applyConfig(c);
  }

  async function saveConfig(silent) {
    S.cfg = readConfig();
    await chrome.storage.local.set({ yfaConfigFull: S.cfg });
    if (S.tabId) {
      try { await toTab({ type: 'YFA_CONFIG', config: S.cfg.dom }); } catch (e) {}
    }
    if (!silent) log('info', '设置已保存并下发到元宝页面', JSON.stringify(S.cfg.dom));
  }

  /* ---------- 连接与循环 ---------- */

  async function ensureTab() {
    var r = await send({ type: 'YFA_ENSURE_TAB' });
    if (!r || !r.ok) throw new Error((r && r.error) || '无法连接元宝标签页');
    S.tabId = r.tabId;
    await toTab({ type: 'YFA_CONFIG', config: S.cfg.dom });
    return r;
  }

  async function start() {
    if (S.running) return;
    var task = $('task').value.trim();
    if (!task) { log('warn', '请先输入任务', ''); return; }
    if (!FS.root) { log('warn', '请先选择授权文件夹', ''); return; }
    try {
      await saveConfig(true);
      var perm = await FS.permission(false);
      if (perm !== 'granted') {
        log('warn', '目录权限未生效', '请点击「恢复授权」按钮，在弹窗里选择「每次访问时允许」。');
        setState('err', '目录权限未生效 — 点「恢复授权」');
        return;
      }
      S.running = true; S.step = 0; S.invalid = 0; S.busy = false;
      S.roundCorrected = false;
      S.replyQueue.length = 0;
      S.started = true;
      clearTimeout(S.correctionTimer); S.correctionTimer = null;
      hidePending();
      $('log').textContent = '';
      $('resultCard').classList.add('hidden');
      updateUI();
      log('info', '任务开始', task);

      var t = await ensureTab();
      log('info', '已连接元宝标签页',
        'tabId=' + t.tabId + (t.injected ? '（已动态注入代理脚本）' : '（使用清单自动注入）'));
      setState('on', '已连接 · 正在发送首条消息');
      await toTab({ type: 'YFA_PRIME' });
      await sendToYuanbao(P.buildTaskMessage(task, S.cfg.extraPrompt));
      /* 注意：即便这里返回 false，也【不】关闭 S.running —— 等用户手动发送后继续接管 */
    } catch (e) {
      S.running = false;
      updateUI();
      setState('err', '启动失败：' + String(e && e.message ? e.message : e));
      log('error', '启动失败', String(e && e.message ? e.message : e));
    }
  }

  function stop(reason) {
    if (!S.running) return;
    S.running = false;
    S.replyQueue.length = 0;
    clearTimeout(S.watchdog);
    clearTimeout(S.correctionTimer);
    S.correctionTimer = null;
    if (S.cancelConfirm) { S.cancelConfirm(); S.cancelConfirm = null; }
    send({ type: 'YFA_TO_TAB', tabId: S.tabId, payload: { type: 'YFA_STOP' } });
    updateUI();
    setState('', '已停止');
    log('warn', '已停止', reason || '用户手动停止');
  }

  function finish(answer) {
    S.running = false;
    S.busy = false;
    S.replyQueue.length = 0;
    clearTimeout(S.watchdog);
    clearTimeout(S.correctionTimer);
    S.correctionTimer = null;
    hidePending();
    updateUI();
    setState('on', '任务完成');
    $('resultCard').classList.remove('hidden');
    $('resultText').textContent = answer;
    log('final', '最终答案', answer);
  }

  var handledIds = new Set();
  function handleFromTab(p) {
    if (!p) return;
    /* port 与广播是双通道，按 _id 去重，防止同一条回复执行两次 */
    if (p._id) {
      if (handledIds.has(p._id)) return;
      handledIds.add(p._id);
      if (handledIds.size > 300) handledIds.clear();
    }
    switch (p.kind) {
      case 'ready':
        log('info', '代理脚本就绪',
          (p.hasInput ? '✓ 已自动找到输入框' : '⚠ 未自动找到输入框，请用「拾取输入框」') + '\n' + (p.url || ''));
        break;
      case 'debug':
        if (S.cfg && S.cfg.dom.debug !== false) log('debug', 'DOM', p.text);
        break;
      case 'picked':
        onPicked(p);
        break;
      case 'reply':
        clearTimeout(S.watchdog);
        S.lastReply = p;   // 记下最后一条回复，「继续运行」要重新解析它
        onReply(p).catch(function (e) {
          log('error', '处理回复出错', String(e && e.message ? e.message : e));
        });
        break;
      default:
        log('info', '代理', p.text || JSON.stringify(p));
    }
  }

  async function onPicked(p) {
    if (!p.selector) { log('info', '已取消拾取：' + p.field, ''); return; }
    var map = { '输入框': 'inputSelector', '发送按钮': 'sendSelector', '回复节点': 'replySelector' };
    var id = map[p.field];
    if (!id) return;
    $(id).value = p.selector;
    await saveConfig(true);
    log('info', '拾取成功：' + p.field, p.selector + '\n元素：' + (p.desc || ''));
    setState('on', '已拾取' + p.field + '，设置已保存');
    $('pickHint').textContent = '拾取成功：' + p.field + ' → ' + p.selector;
  }

  /* 延迟确认后再发纠错，避免把正在流式输出的元宝带偏。
     - busy（正在执行动作/等待写入确认）时重排定时器，而不是静默丢弃；
     - 同一轮的多条非 JSON 上报只发一次纠错、只计一次数（按轮计数，不按条数）。 */
  function armCorrection(error, text) {
    clearTimeout(S.correctionTimer);
    S.correctionTimer = setTimeout(async function () {
      S.correctionTimer = null;
      if (!S.running) return;
      if (S.busy) { armCorrection(error, text); return; }
      if (S.roundCorrected) {
        /* 纠错已发过，模型道歉/重复输出是同一轮的后续噪声，不再叠加计数 */
        log('info', '本轮已纠错过，忽略后续非 JSON 上报',
          String(text || '').slice(0, 300));
        return;
      }
      S.roundCorrected = true;
      S.invalid++;
      if (S.invalid > 2) {
        /* 不自动 finish：循环保持运行，元宝随后输出的正确 JSON 仍会被捕获执行。
           用户可点「继续运行」重新开始一轮纠错。 */
        log('warn', '连续 3 轮未输出有效动作，已暂停自动纠错',
          '循环保持运行：元宝若输出了正确的 JSON，插件会自动捕获并执行。\n' +
          '若元宝已卡住，请点「继续运行」重新开始。最近回复：\n' +
          String(text || '').slice(0, 600));
        setState('warn', '已暂停自动纠错 — 可点「继续运行」，或等待正确 JSON');
        return;
      }
      setState('warn', '确认未输出 JSON — 发送纠错提示');
      await sendToYuanbao(P.buildCorrection(error));
    }, 2500);
  }

  async function onReply(p) {
    if (!S.running) return;
    /* busy（执行动作 / 回传 Observation / 等待写入确认）期间到达的合法动作
       排队暂存，执行完再处理——直接丢弃会导致这轮回复永久丢失，
       且 content 侧的动作去重会让它连「重新扫描」都救不回来。 */
    if (S.busy) {
      if (p.json && P.validateAction(p.json).ok && S.replyQueue.length < 3) {
        S.replyQueue.push(p);
        log('info', '动作在执行期间到达，已排队稍后处理', p.json.action || '');
      }
      return;
    }
    var v = p.json ? P.validateAction(p.json) : { ok: false, error: '未解析到 JSON' };

    if (!v.ok) {
      /* 双保险：UI 噪音（深度思考徽章、复制/重新生成按钮等）不是模型回复，
         绝不能触发纠错——否则会把正在流式输出的回复打断 */
      if (P.isUiNoise(p.text)) {
        log('info', '忽略疑似界面噪音（不触发纠错）', String(p.text || '').slice(0, 200));
        return;
      }
      /* 流式回复的半截文本可能被当成「非 JSON 回复」上报。
         不立刻插队发纠错——那会把正在输出的元宝带偏（它会道歉重来）。
         延迟 2.5s 确认；期间一旦捕获到合法动作，这次纠错自动取消。 */
      log('warn', '收到疑似非 JSON 文本（等待 2.5s 确认，若已捕获动作会自动取消）',
        v.error + '\n原文：\n' + String(p.text || '').slice(0, 600));
      armCorrection(v.error, p.text);
      return;
    }

    /* 合法动作到达：取消所有挂起的纠错，并清零连续失败计数 */
    clearTimeout(S.correctionTimer);
    S.correctionTimer = null;
    S.invalid = 0;
    p._handled = true;   // 登记进度：「继续运行」据此避免重复执行
    log('thought', 'Thought / Action',
      (p.json.thought || '') + '\n→ ' + v.action + ' ' +
      JSON.stringify(v.input).slice(0, 600));
    setState('on', '捕获动作 ' + v.action + ' · 正在执行');

    if (v.action === 'finish') { finish(v.input.answer || '(空答案)'); return; }

    S.step++;
    updateUI();
    if (S.step > S.cfg.maxSteps) {
      finish('已达最大步数 ' + S.cfg.maxSteps + '，自动停止以防无限循环。');
      return;
    }

    S.busy = true;
    updateUI();
    try {
      var observation = await execute(v.action, v.input);
      log('obs', 'Observation', String(observation).slice(0, 1800));
      setState('on', '动作完成 · 正在回传 Observation');
      S.lastObs = String(observation);
      await sendToYuanbao(P.buildObservation(true, observation, S.cfg.appendReminder));
      p._obsSent = true;
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      log('error', '动作执行失败', msg);
      S.lastObs = msg;
      await sendToYuanbao(P.buildObservation(false, msg, S.cfg.appendReminder));
      p._obsSent = true;
    } finally {
      S.busy = false;
      updateUI();
      drainQueue();
    }
  }

  /* busy 期间排队的动作，执行完逐个消化 */
  function drainQueue() {
    if (!S.running || S.busy || !S.replyQueue.length) return;
    var p = S.replyQueue.shift();
    log('info', '处理排队中的动作', (p.json && p.json.action) || '');
    onReply(p);
  }

  /* 从中断处继续：重新尝试解析元宝返回的最后一条回复，不重新下发任务。
     - 上一条已是合法动作：按执行进度接着走，绝不重复执行文件操作
     - 未成功解析的文本：重跑「JSON 抽取 + 转义抢救」，成功则直接执行动作
     - 仍解析失败：发纠错提示让元宝重发 */
  async function resumeLoop() {
    if (S.running) return;
    if (!S.started) { log('warn', '还没有可继续的任务', '请先点「开始运行」'); return; }
    if (!FS.root) { log('warn', '请先选择授权文件夹', ''); return; }
    S.running = true; S.busy = false;
    S.invalid = 0; S.roundCorrected = false;
    S.replyQueue.length = 0;
    clearTimeout(S.correctionTimer); S.correctionTimer = null;
    hidePending();
    $('resultCard').classList.add('hidden');
    updateUI();
    try {
      await ensureTab();
      await resumeFromLastReply();
    } catch (e) {
      S.running = false;
      updateUI();
      setState('err', '继续运行失败：' + String(e && e.message ? e.message : e));
      log('error', '继续运行失败', String(e && e.message ? e.message : e));
    }
  }

  async function resumeFromLastReply() {
    /* 优先用面板记下的最后一条回复；面板没收到过（如捕获漏了）就向页面代理要 */
    var last = S.lastReply;
    var text = last ? String(last.text || '') : '';
    if (!text) {
      try {
        var r = await toTab({ type: 'YFA_LAST_REPLY' });
        if (r && r.text) text = String(r.text);
      } catch (e) {}
    }
    if (!text) {
      S.running = false;
      updateUI();
      log('warn', '没有可重新解析的回复',
        '插件没有记录到元宝的回复文本。等元宝回复后再点「继续运行」，或点「重新扫描回复」，或重新下发任务。');
      setState('warn', '无历史回复 — 请先让元宝回复一次');
      return;
    }

    /* 情况 1：上一条已经是合法动作 —— 按执行进度接着走，不重复执行 */
    if (last && last.json && P.validateAction(last.json).ok) {
      if (!last._handled) {
        log('info', '继续运行：重新处理上一条合法动作', last.json.action || '');
        await onReply(last);
        return;
      }
      if (!last._obsSent && S.lastObs != null) {
        log('info', '继续运行：上一动作已执行，补发 Observation',
          String(S.lastObs).slice(0, 300));
        setState('on', '补发 Observation · 等待元宝返回 JSON 动作');
        await sendToYuanbao(P.buildObservation(true, S.lastObs, S.cfg.appendReminder));
        return;
      }
      /* 动作已执行、Observation 已回传：重新扫描找回可能漏掉的回复，然后等待 */
      try { await toTab({ type: 'YFA_RESCAN' }); } catch (e) {}
      log('info', '继续运行：上一动作已处理完毕',
        '已重新扫描回复。若元宝已输出下一个 JSON 会立即执行，否则继续等待（30 秒无回复会提醒）');
      setState('on', '已恢复运行 · 等待元宝返回 JSON 动作');
      armWatchdog();
      return;
    }

    /* 情况 2：上一条没解析成功 —— 重新尝试解析（含 v1.6 转义抢救） */
    var obj = P.extractJsonSalvage(text);
    var v = obj ? P.validateAction(obj) : { ok: false, error: '无法解析出有效动作' };
    if (v.ok) {
      log('info', '继续运行：重新解析成功 → ' + v.action,
        JSON.stringify(v.input || {}).slice(0, 400) + '\n原文：\n' + text.slice(0, 400));
      /* 在 content 侧登记该动作：它稍后若自己捕获到同一条回复会被去重，
         避免同一动作（尤其是 write_file）被执行两次 */
      try { await toTab({ type: 'YFA_MARK_ACTION', json: obj }); } catch (e) {}
      await onReply({
        kind: 'reply', text: text, json: obj, at: Date.now(),
        _id: 'yfa-resume-' + Date.now()
      });
      return;
    }

    /* 情况 3：仍解析失败 —— 让元宝重发 */
    log('warn', '重新解析仍失败，发送纠错提示',
      v.error + '\n原文：\n' + text.slice(0, 600));
    setState('warn', '重新解析失败 — 已发送纠错提示，等待元宝重发');
    await sendToYuanbao(P.buildCorrection(v.error));
  }

  /* ---------- 本地动作 ---------- */

  /* 通用确认卡片：返回 true 表示用户点了「继续」 */
  function confirmCard(title, preview) {
    return new Promise(function (resolve) {
      $('confirmTitle').textContent = title;
      $('confirmPreview').textContent = preview;
      $('confirmCard').classList.remove('hidden');
      var settled = false;
      function done(v) {
        if (settled) return;
        settled = true;
        $('confirmCard').classList.add('hidden');
        $('confirmYes').onclick = null;
        $('confirmNo').onclick = null;
        S.cancelConfirm = null;
        resolve(v);
      }
      $('confirmYes').onclick = function () { done(true); };
      $('confirmNo').onclick = function () { done(false); };
      S.cancelConfirm = function () { done(false); };
    });
  }

  function askConfirm(path, content, rangeText) {
    var bytes = new Blob([content]).size;
    var title = '元宝请求写入：' + path + '（' + bytes + ' 字节' +
      (rangeText ? '，' + rangeText : '') + '）';
    return confirmCard(title, content.slice(0, 3000) +
      (content.length > 3000 ? '\n…（预览已截断）' : ''));
  }

  async function execute(action, input) {
    var perm = await FS.permission(false);
    if (perm !== 'granted') throw new Error('目录权限已失效，请点击「恢复授权」重新授权');
    switch (action) {
      case 'read_file': {
        var r = await FS.read(input.path, S.cfg.maxReadKB * 1024,
          input.start_line, input.end_line);
        var head = '文件 ' + r.path + '（' + r.size + ' 字节' +
          (r.truncated ? '，已截断到前 ' + S.cfg.maxReadKB + ' KB' : '') +
          '，共 ' + r.totalLines + ' 行';
        if (r.ranged) head += '，本次返回第 ' + r.startLine + '–' + r.endLine + ' 行';
        head += '）内容如下：\n<<<FILE>>>\n';
        var tail = '\n<<<END>>>';
        if (r.ranged) {
          tail += '\n（每行开头的「行号|」只是定位前缀，写文件时不要包含它。）';
        }
        return head + r.content + tail;
      }
      case 'write_file': {
        var rangeText = input.start_line != null
          ? (input.end_line != null
            ? '替换第 ' + input.start_line + '–' + input.end_line + ' 行'
            : '在第 ' + input.start_line + ' 行前插入')
          : '';
        if (!S.cfg.autoWrite) {
          var ok = await askConfirm(input.path, input.content, rangeText);
          if (!ok) return '用户跳过了本次写入，文件未改动。请不要重复同一写入；改用其他方案或输出 finish。';
        }
        var w = await FS.write(input.path, input.content, {
          backup: S.cfg.backup,
          startLine: input.start_line,
          endLine: input.end_line
        });
        return '写入成功：' + w.path + '（' + w.bytes + ' 字节' +
          (w.ranged ? '，' + rangeText : '') +
          '，写入后共 ' + w.totalLines + ' 行）' +
          (w.backup ? '，原文件已备份为 ' + w.backup : '');
      }
      case 'delete_file': {
        if (!S.cfg.autoWrite) {
          var del = await confirmCard(
            '元宝请求删除：' + input.path,
            '这是不可逆操作。' +
            (S.cfg.backup
              ? '删除前会自动备份为同名 .yfa.bak，之后可在「高级设置」里用「还原备份」找回。'
              : '当前「写入前自动备份」已关闭，删除后无法恢复。')
          );
          if (!del) return '用户取消了本次删除，文件未改动。请不要重复同一删除；改用其他方案或输出 finish。';
        }
        var d = await FS.remove(input.path, { backup: S.cfg.backup });
        return '删除成功：' + d.path + '（' + d.kind + '）' +
          (d.backup ? '，已备份为 ' + d.backup : '');
      }
      case 'rename':
      case 'move': {
        var p1 = String(input.path || '').replace(/\\/g, '/').split('/').filter(Boolean);
        var p2 = String(input.new_path || '').replace(/\\/g, '/').split('/').filter(Boolean);
        if (!p1.length || !p2.length) throw new Error('path / new_path 不能为空');
        var target = input.new_path;
        if (action === 'rename') {
          var parent = p1.slice(0, -1).join('/');
          if (p2.length === 1) {
            target = (parent ? parent + '/' : '') + p2[0];
          } else if (p2.slice(0, -1).join('/') !== parent) {
            throw new Error('rename 只能改同目录下的名字；跨目录请改用 move');
          }
        }
        if (!S.cfg.autoWrite) {
          var okMv = await confirmCard(
            '元宝请求' + (action === 'rename' ? '重命名' : '移动') + '：' + input.path,
            (action === 'rename' ? '重命名为：' : '移动到：') + target +
            '\n目标已存在时会拒绝覆盖（移动是「复制 + 删除」实现）。'
          );
          if (!okMv) return '用户取消了本次操作，文件未改动。';
        }
        var m = await FS.move(input.path, target);
        return (action === 'rename' ? '重命名成功：' : '移动成功：') +
          m.from + ' → ' + m.to + '（' + m.bytes + ' 字节）';
      }
      case 'list_files': {
        var items = await FS.list(input.path || '', 200);
        return '目录 ' + (input.path || '(根目录)') + ' 下共 ' + items.length + ' 项：\n' +
          items.map(function (i) { return '  [' + i.kind + '] ' + i.name; }).join('\n');
      }
      default:
        throw new Error('未实现的动作：' + action);
    }
  }

  /* ---------- 与 SW 的长连接 ---------- */

  chrome.runtime.onMessage.addListener(function (msg) {
    if (msg && msg.type === 'YFA_FROM_TAB') handleFromTab(msg.payload);
  });

  var panelPort = null;
  function connectPanel() {
    try {
      panelPort = chrome.runtime.connect({ name: 'yfa-panel' });
      panelPort.onMessage.addListener(function (msg) {
        if (msg && msg.type === 'YFA_FROM_TAB') handleFromTab(msg.payload);
      });
      panelPort.onDisconnect.addListener(function () {
        panelPort = null;
        setTimeout(connectPanel, 400);
      });
    } catch (e) { setTimeout(connectPanel, 800); }
  }

  /* ---------- 事件绑定 ---------- */

  function bind() {
    $('pick').addEventListener('click', async function () {
      try {
        var name = await FS.pick();
        log('info', '授权成功', '已选择目录：' + name);
        updateUI();
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        log('error', '选择目录失败', String(e && e.message ? e.message : e));
      }
    });

    $('restore').addEventListener('click', async function () {
      if (!FS.root) { log('warn', '请先选择文件夹', ''); return; }
      try {
        var p = await FS.permission(true);
        log('info', '权限恢复', 'queryPermission → ' + p);
        updateUI();
      } catch (e) { log('error', '恢复授权失败', String(e && e.message ? e.message : e)); }
    });

    $('clearDir').addEventListener('click', async function () {
      await FS.clear();
      log('info', '已清除目录句柄', '下次需要重新选择文件夹');
      updateUI();
    });

    $('start').addEventListener('click', start);
    $('stop').addEventListener('click', function () { stop(); });
    $('resume').addEventListener('click', resumeLoop);
    $('saveConfig').addEventListener('click', function () { saveConfig(); });
    $('clearLog').addEventListener('click', function () { $('log').textContent = ''; });

    $('retrySend').addEventListener('click', async function () {
      if (!S.pending) return;
      var text = S.pending;
      var r;
      try { r = await toTab({ type: 'YFA_SEND', text: text }); } catch (e) { r = { ok: false, error: e.message }; }
      if (r && r.ok) {
        hidePending();
        log('out', '→ 重试发送成功 [' + r.via + ']', text.length > 400 ? text.slice(0, 400) + '…' : text);
        setState('on', '已发出消息 · 等待元宝返回 JSON 动作');
        armWatchdog();
      } else {
        log('warn', '重试仍未生效', (r && r.error) || '');
        if (r && r.detail) log('info', '策略结果', r.detail.join('\n'));
      }
    });

    $('copyPending').addEventListener('click', function () {
      if (!S.pending) return;
      navigator.clipboard.writeText(S.pending).then(function () {
        log('info', '已复制到剪贴板', '可直接粘贴到元宝输入框');
      }).catch(function () {});
    });

    $('dismissPending').addEventListener('click', function () {
      hidePending();
      log('info', '已忽略待发消息', '循环仍在运行，等待元宝回复');
    });

    Array.prototype.forEach.call(document.querySelectorAll('.pick-btn'), function (btn) {
      btn.addEventListener('click', async function () {
        var field = btn.getAttribute('data-field');
        try {
          await saveConfig(true);
          await ensureTab();
          await toTab({ type: 'YFA_PICK', field: field });
          $('pickHint').textContent = '拾取模式已开启：请切到元宝页面，鼠标移上去会高亮，点击目标元素即可（Esc 取消）。';
          setState('warn', '拾取模式：请点击元宝页面上的' + field);
          log('info', '开始拾取：' + field, '切到元宝页面点一下目标元素');
        } catch (e) { log('error', '拾取失败', String(e && e.message ? e.message : e)); }
      });
    });

    $('cancelPick').addEventListener('click', async function () {
      try { await toTab({ type: 'YFA_PICK_CANCEL' }); } catch (e) {}
      $('pickHint').textContent = '拾取后选择器会自动填入并保存。';
    });

    /* 元宝当前发送键是 div#yuanbao-send-btn，禁用态写在 class 里。
       一键把稳定 id 写进选择器，避免依赖会变的 CSS Module 哈希类名。 */
    $('autoAdapt').addEventListener('click', async function () {
      try {
        await saveConfig(true);
        await ensureTab();
        var st = await toTab({ type: 'YFA_STATUS' });
        var hit = st.yuanbaoSendFound ||
          (st.sendBtn && /yuanbao-send-btn/i.test(st.sendBtn.desc));
        if (!hit) {
          log('warn', '未检测到 #yuanbao-send-btn',
            '可能元宝改版了，请用「拾取发送按钮」在页面上点一下。\n当前候选：\n' +
            (st.candidates || []).join('\n'));
          setState('warn', '未识别发送键 — 请用拾取器');
          return;
        }
        $('sendSelector').value = '#yuanbao-send-btn';
        await saveConfig(true);
        $('pickHint').textContent = '已适配：发送键 → #yuanbao-send-btn。现在点「开始运行」即可全自动发送。';
        log('info', '一键适配完成',
          '发送键 → #yuanbao-send-btn\n' +
          '元素：' + (st.sendBtn ? st.sendBtn.desc : '') + '\n' +
          'class：' + (st.sendBtn ? st.sendBtn.className : '') + '\n' +
          '当前禁用态：' + (st.sendBtn ? st.sendBtn.disabled : '?') +
          '（填充文字后该 class 会自动消失，属正常现象）');
        setState('on', '已适配发送键 — 可以开始运行');
      } catch (e) {
        log('error', '一键适配失败', String(e && e.message ? e.message : e));
      }
    });

    $('testDom').addEventListener('click', async function () {
      try {
        await saveConfig(true);
        var t = await ensureTab();
        var st = await toTab({ type: 'YFA_STATUS' });
        var lines = [
          'tabId = ' + t.tabId,
          'URL = ' + st.url,
          '找到输入框 = ' + st.hasInput + (st.inputDesc ? '  (' + st.inputDesc + ')' : ''),
          '输入框当前长度 = ' + st.inputValueLength,
          '检测到 #yuanbao-send-btn = ' + (st.yuanbaoSendFound ? '是' : '否'),
          '发送键 = ' + (st.sendBtn ? st.sendBtn.desc : '未识别'),
          '发送键 class = ' + (st.sendBtn ? st.sendBtn.className : '-'),
          '发送键当前禁用 = ' + (st.sendBtn ? st.sendBtn.disabled : '?') +
            '  （空输入框时为 true 属正常）',
          '含 JSON 特征的候选回复节点 = ' + st.candidateNodes,
          '页面上的代码高亮容器 = ' + (st.highlightContainers || 0) +
            '  （元宝把 JSON 拆成 hljs span 时这里应 > 0）',
          '待发消息 = ' + (st.pending ? '有' : '无'),
          '',
          '候选发送按钮（打分）：',
          (st.candidates || []).length ? st.candidates.join('\n') : '  （无，建议用「拾取发送按钮」）'
        ];
        $('diag').textContent = lines.join('\n');
        $('diag').classList.remove('hidden');
        log('info', 'DOM 检测结果', lines.join('\n'));
        setState(st.hasInput ? 'on' : 'err', st.hasInput ? '已连接 · 输入框已识别' : '未识别输入框 — 请拾取');
      } catch (e) {
        $('diag').textContent = String(e && e.message ? e.message : e);
        $('diag').classList.remove('hidden');
        log('error', '检测失败', String(e && e.message ? e.message : e));
      }
    });

    $('rescan').addEventListener('click', async function () {
      try {
        await toTab({ type: 'YFA_RESCAN' });
        log('info', '已重置去重状态并重新扫描', '若元宝已回复但没触发，通常这一步能救回来');
        setState('on', '已重新扫描');
      } catch (e) { log('error', '重新扫描失败', String(e && e.message ? e.message : e)); }
    });

    $('openTab').addEventListener('click', function () {
      chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html') });
    });
  }

  async function init() {
    await loadConfig();
    bind();
    connectPanel();
    try {
      var name = await FS.restore();
      if (name) log('info', '已恢复授权目录', name);
    } catch (e) { log('warn', '读取目录句柄失败', String(e && e.message ? e.message : e)); }
    updateUI();
    setState('', '未连接 — 点「开始运行」自动连接元宝');
    var d = await send({ type: 'YFA_DRAIN' });
    if (d && d.ok && d.pending && d.pending.length) {
      log('info', '面板未打开期间的消息', d.pending.length + ' 条（已缓存，可忽略）');
    }
  }

  init();
})();
