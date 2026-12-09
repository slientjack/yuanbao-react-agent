/* Service Worker v1.2：消息路由 + 标签页管理 + 发送兜底。
   DOM 合成事件常被网页编辑器忽略，因此当检测到「文本还留在输入框」时，
   自动升级为 chrome.debugger 的可信输入（Input.insertText / dispatchMouseEvent）。 */
'use strict';

const MATCHES = [
  'https://yuanbao.tencent.com/*',
  'https://*.yuanbao.tencent.com/*'
];
const HOME = 'https://yuanbao.tencent.com/';
const CONTENT_FILES = ['lib/protocol.js', 'content.js'];

async function setupPanel() {
  if (!chrome.sidePanel) return;
  try {
    await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true });
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (e) { console.warn('[YFA] sidePanel setup:', e); }
}
chrome.runtime.onInstalled.addListener(setupPanel);
chrome.runtime.onStartup.addListener(setupPanel);
setupPanel();

/* 侧边栏长连接；port 断开即代表面板关闭，消息转入缓存。 */
let panelPort = null;
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'yfa-panel') return;
  panelPort = port;
  port.onDisconnect.addListener(() => { if (panelPort === port) panelPort = null; });
});

chrome.action.onClicked.addListener(() => {
  if (!chrome.sidePanel) chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html') });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getAgentTabId() {
  const saved = await chrome.storage.session.get('agentTabId');
  if (saved.agentTabId) {
    try {
      const t = await chrome.tabs.get(saved.agentTabId);
      if (t && t.url && /yuanbao\.tencent\.com/.test(t.url)) return t.id;
    } catch (e) { /* 已关闭 */ }
  }
  const tabs = await chrome.tabs.query({ url: MATCHES });
  if (tabs.length) {
    await chrome.storage.session.set({ agentTabId: tabs[0].id });
    return tabs[0].id;
  }
  const tab = await chrome.tabs.create({ url: HOME, active: true });
  await chrome.storage.session.set({ agentTabId: tab.id });
  return tab.id;
}

async function ensureContent(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'YFA_PING' });
    if (pong && pong.ok) return { ok: true, injected: false };
  } catch (e) { /* 未注入或仍在加载 */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return { ok: true, injected: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

async function tabMsg(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); }
  catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
}

/* ---------- CDP 可信发送 ---------- */

async function cdpCommand(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

async function cdpKey(tabId, type, key, modifiers) {
  const map = { Enter: { code: 'Enter', vk: 13 } };
  const m = map[key] || { code: key, vk: 0 };
  await cdpCommand(tabId, 'Input.dispatchKeyEvent', {
    type: type, key: key, code: m.code,
    windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk,
    modifiers: modifiers || 0
  });
}

async function cdpClick(tabId, rect) {
  await cdpCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none'
  });
  await cdpCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1
  });
  await cdpCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1
  });
}

async function cdpForceSend(tabId, text, opts) {
  opts = opts || {};
  let attached = false, detail = [];
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attached = true;
  } catch (e) {
    return {
      ok: false, via: 'cdp',
      error: '无法附加调试器：' + String(e && e.message ? e.message : e) +
        '。常见原因：① chrome://extensions 里没刷新扩展以授予 debugger 权限；' +
        '② 该标签页已开着 DevTools；③ 顶部出现「正在调试」横幅被取消。',
      detail: ['CDP attach 失败'], candidates: []
    };
  }

  try {
    /* 1. 先清空：DOM 通道已经填过一次文本，不清会变成两份内容 */
    const prep = await tabMsg(tabId, { type: 'YFA_PREPARE' });
    detail.push(prep && prep.cleared
      ? '已清空输入框（避免 CDP 与 DOM 内容叠加）'
      : 'YFA_PREPARE 未确认清空');
    await cdpCommand(tabId, 'Input.insertText', { text });
    await sleep(320);
    detail.push('CDP Input.insertText：已注入可信文本事件');

    /* 2. 关键：等框架把内容提交进 state，发送键 class 才会去掉
       SendButton_disabled__ / SendButton_sendNot__。此时点击才有效。 */
    const rdy = await tabMsg(tabId, { type: 'YFA_WAIT_READY', ms: 1800 });
    detail.push(rdy && rdy.ok
      ? '✓ 发送键已启用（' + rdy.waited + 'ms，' + (rdy.desc || '') + '）'
      : '⚠ 发送键仍显示 disabled：' + ((rdy && rdy.className) || '未知') + '（仍会尝试点击）');

    /* 3. 拿发送按钮的实时坐标 */
    const target = await tabMsg(tabId, { type: 'YFA_SEND_TARGET' });
    const rect = target && target.rect && !target.disabled ? target.rect : null;
    detail.push(target && target.rect
      ? '发送按钮坐标：(' + Math.round(target.rect.x) + ',' +
        Math.round(target.rect.y) + ')' + (target.disabled ? '（当前 disabled）' : '')
      : '未找到发送按钮，将用键盘兜底');

    const attempts = [];
    if (rect) attempts.push('click');
    attempts.push(opts.ctrlEnter ? 'ctrlEnter' : 'enter');
    attempts.push(opts.ctrlEnter ? 'enter' : 'ctrlEnter');

    for (const a of attempts) {
      if (a === 'click') {
        await cdpClick(tabId, rect);
        detail.push('CDP 真实鼠标点击发送按钮');
      } else if (a === 'ctrlEnter') {
        await cdpKey(tabId, 'rawKeyDown', 'Enter', 2);
        await cdpKey(tabId, 'keyUp', 'Enter', 2);
        detail.push('CDP Ctrl+Enter');
      } else {
        await cdpKey(tabId, 'rawKeyDown', 'Enter', 0);
        await cdpKey(tabId, 'char', 'Enter', 0);
        await cdpKey(tabId, 'keyUp', 'Enter', 0);
        detail.push('CDP Enter');
      }
      await sleep(480);
      const chk = await tabMsg(tabId, { type: 'YFA_CHECK_SENT', text });
      if (chk && chk.sent) {
        detail.push('✓ 输入框已清空，确认发出');
        return { ok: true, via: 'cdp', detail: detail, candidates: [] };
      }
      detail.push('… 输入框仍有文本，继续下一种方式');
    }
    return {
      ok: false, via: 'cdp',
      error: '可信输入也未能发出消息。可手动点一次发送，插件会继续接管后续循环。',
      detail: detail, candidates: []
    };
  } catch (e) {
    return {
      ok: false, via: 'cdp',
      error: String(e && e.message ? e.message : e),
      detail: detail, candidates: []
    };
  } finally {
    if (attached) { try { await chrome.debugger.detach({ tabId }); } catch (e) {} }
  }
}

/* ---------- 发送主流程：DOM 优先，失败自动升级 CDP ---------- */

async function loadOpts() {
  try {
    const r = await chrome.storage.local.get('yfaConfigFull');
    const c = (r && r.yfaConfigFull) || {};
    return { cdpEnabled: c.cdpEnabled !== false, ctrlEnter: !!c.ctrlEnter };
  } catch (e) { return { cdpEnabled: true, ctrlEnter: false }; }
}

async function sendText(tabId, text, opts) {
  opts = Object.assign(await loadOpts(), opts || {});
  const dom = await tabMsg(tabId, { type: 'YFA_DOM_SEND', text });
  const detail = [];
  if (dom && dom.detail) detail.push.apply(detail, dom.detail);
  if (dom && dom.ok && !dom.still) {
    detail.push('✓ 输入框已清空，确认发出（DOM 通道）');
    return { ok: true, via: dom.via || 'dom', detail: detail, candidates: [] };
  }
  if (dom && dom.error) {
    return { ok: false, via: 'dom', error: dom.error, detail: detail, candidates: [] };
  }
  detail.push('DOM 合成事件后文本仍在输入框 → 升级可信输入');
  if (opts.cdpEnabled === false) {
    return {
      ok: false, via: 'dom',
      error: '已关闭可信输入兜底，可手动点一次发送，插件会继续接管。',
      detail: detail, candidates: []
    };
  }
  const cdp = await cdpForceSend(tabId, text, opts);
  cdp.detail = detail.concat(cdp.detail || []);
  if (!cdp.ok) {
    const st = await tabMsg(tabId, { type: 'YFA_STATUS' });
    cdp.candidates = (st && st.candidates) || [];
  }
  return cdp;
}

/* ---------- 消息路由 ---------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  /* 这是发给侧边栏的广播，SW 自己不处理也不应答 */
  if (msg && msg.type === 'YFA_FROM_TAB') return;
  (async () => {
    switch (msg.type) {
      case 'YFA_ENSURE_TAB': {
        const tabId = await getAgentTabId();
        try { await chrome.tabs.update(tabId, { active: true }); } catch (e) {}
        const ready = await ensureContent(tabId);
        sendResponse(Object.assign({ ok: ready.ok, tabId }, ready));
        break;
      }
      case 'YFA_SEND': {
        /* 面板直接调用时用；面板走 YFA_TO_TAB 时在下面特判 */
        const tabId = msg.tabId || await getAgentTabId();
        sendResponse(await sendText(tabId, msg.text, msg.opts || {}));
        break;
      }
      case 'YFA_TO_TAB': {
        const tabId = msg.tabId || await getAgentTabId();
        /* 兼容现有面板：YFA_SEND 由 SW 接管，以便启用 CDP 兜底 */
        if (msg.payload && msg.payload.type === 'YFA_SEND') {
          sendResponse({ ok: true, result: await sendText(tabId, msg.payload.text, {}) });
        } else {
          sendResponse({ ok: true, result: await tabMsg(tabId, msg.payload) });
        }
        break;
      }
      case 'YFA_SET_TAB': {
        await chrome.storage.session.set({ agentTabId: msg.tabId });
        sendResponse({ ok: true });
        break;
      }
      case 'YFA_RELAY': {
        const outgoing = {
          type: 'YFA_FROM_TAB', payload: msg.payload,
          tabId: sender.tab ? sender.tab.id : null
        };
        let delivered = false;
        if (panelPort) {
          try { panelPort.postMessage(outgoing); delivered = true; }
          catch (e) { panelPort = null; }
        }
        /* 同时广播：面板若有 onMessage 监听也能收到，靠 payload._id 去重。
           广播不算送达依据，只有长连接真正在线才算，避免面板关闭时丢消息。 */
        try { await chrome.runtime.sendMessage(outgoing); } catch (e) {}
        if (!delivered) {
          const { pending = [] } = await chrome.storage.session.get('pending');
          pending.push({ ts: Date.now(), payload: msg.payload });
          await chrome.storage.session.set({ pending: pending.slice(-50) });
        }
        sendResponse({ ok: delivered, buffered: !delivered });
        break;
      }
      case 'YFA_DRAIN': {
        const { pending = [] } = await chrome.storage.session.get('pending');
        await chrome.storage.session.set({ pending: [] });
        sendResponse({ ok: true, pending });
        break;
      }
      default:
        sendResponse({ ok: false, error: 'unknown message type: ' + msg.type });
    }
  })().catch(e => sendResponse({
    ok: false, error: String(e && e.message ? e.message : e)
  }));
  return true;
});
