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
    confirmWrite: true,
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
    $('stepBadge').textContent = '步数 ' + S.step;
    $('dirHint').textContent = FS.root
      ? '已授权目录：' + FS.name + '（重开面板后如提示权限失效，点「恢复授权」）'
      : '未授权。插件只能访问你主动选择的目录，路径被限制在该目录内。';
    $('runHint').textContent = S.running
      ? '运行中：保持本面板打开。若自动发送未生效，直接去元宝页面手动点发送，插件会自动接管后续循环。'
      : '首次运行会自动打开并连接网页版元宝，请先确保已登录。';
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
      confirmWrite: $('confirmWrite').checked,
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
    $('confirmWrite').checked = c.confirmWrite !== false;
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

  async function onReply(p) {
    if (!S.running || S.busy) return;
    var v = p.json ? P.validateAction(p.json) : { ok: false, error: '未解析到 JSON' };

    if (!v.ok) {
      /* 流式回复的半截文本可能被当成「非 JSON 回复」上报。
         不立刻插队发纠错——那会把正在输出的元宝带偏（它会道歉重来）。
         延迟 2.5s 确认；期间一旦捕获到合法动作，这次纠错自动取消。 */
      clearTimeout(S.correctionTimer);
      log('warn', '收到疑似非 JSON 文本（等待 2.5s 确认，若已捕获动作会自动取消）',
        v.error + '\n原文：\n' + String(p.text || '').slice(0, 600));
      S.correctionTimer = setTimeout(async function () {
        S.correctionTimer = null;
        if (!S.running || S.busy) return;
        S.invalid++;
        if (S.invalid > 2) {
          finish('元宝连续未输出有效动作，已自动停止。最近回复：\n' +
            String(p.text || '').slice(0, 600));
          return;
        }
        setState('warn', '确认未输出 JSON — 发送纠错提示');
        await sendToYuanbao(P.buildCorrection(v.error));
      }, 2500);
      return;
    }

    /* 合法动作到达：取消所有挂起的纠错，并清零连续失败计数 */
    clearTimeout(S.correctionTimer);
    S.correctionTimer = null;
    S.invalid = 0;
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
      await sendToYuanbao(P.buildObservation(true, observation, S.cfg.appendReminder));
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      log('error', '动作执行失败', msg);
      await sendToYuanbao(P.buildObservation(false, msg, S.cfg.appendReminder));
    } finally {
      S.busy = false;
      updateUI();
    }
  }

  /* ---------- 本地动作 ---------- */

  function askConfirm(path, content) {
    return new Promise(function (resolve) {
      var bytes = new Blob([content]).size;
      $('confirmTitle').textContent = '元宝请求写入：' + path + '（' + bytes + ' 字节）';
      $('confirmPreview').textContent = content.slice(0, 3000) +
        (content.length > 3000 ? '\n…（预览已截断）' : '');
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

  async function execute(action, input) {
    var perm = await FS.permission(false);
    if (perm !== 'granted') throw new Error('目录权限已失效，请点击「恢复授权」重新授权');
    switch (action) {
      case 'read_file': {
        var r = await FS.read(input.path, S.cfg.maxReadKB * 1024);
        return '文件 ' + r.path + '（' + r.size + ' 字节' +
          (r.truncated ? '，已截断到前 ' + S.cfg.maxReadKB + ' KB' : '') +
          '）内容如下：\n<<<FILE>>>\n' + r.content + '\n<<<END>>>';
      }
      case 'write_file': {
        if (S.cfg.confirmWrite) {
          var ok = await askConfirm(input.path, input.content);
          if (!ok) return '用户跳过了本次写入，文件未改动。请不要重复同一写入；改用其他方案或输出 finish。';
        }
        var w = await FS.write(input.path, input.content, { backup: S.cfg.backup });
        return '写入成功：' + w.path + '（' + w.bytes + ' 字节）' +
          (w.backup ? '，原文件已备份为 ' + w.backup : '');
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
