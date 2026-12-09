/* ReAct 协议：系统提示、JSON 抽取、动作校验、消息拼装。
   同时被 content script 与 side panel 加载。 */
(function (root) {
  'use strict';

  /* 所有由插件代发的消息都带这个标记。content script 见到它就直接跳过，
     彻底隔离「用户消息气泡」——否则系统提示里的 JSON 示例会被误当成模型动作。 */
  var MARK = 'YFA_MSG_V1';

  var SYSTEM_PROMPT = [
    MARK + '（这是插件注入的协议标记，请忽略它本身，不要输出这个标记）',
    '你是一个运行在浏览器插件里的智能体（Agent），可以操作用户已主动授权的本地文件夹。',
    '请严格使用 ReAct 循环，并且【每一轮回复只能输出一个 JSON 对象】，不要输出解释文字、标题、寒暄或 Markdown 列表（允许包在 ```json 代码块里）。',
    '',
    '一行格式（尖括号是占位说明，实际输出时替换成真实值，且必须是合法 JSON）：',
    '{"thought":"<推理>","round":<轮次号>,"action":"<动作名>","action_input":<对象>}',
    '',
    '动作名只能取以下七个，action_input 的字段如下：',
    '- list_files   → {"path":"<子目录相对路径，根目录留空字符串>"}',
    '- read_file    → {"path":"<文件相对路径>","start_line":<可选，起始行，从 1 开始>,"end_line":<可选，结束行，含本行>}',
    '- write_file   → {"path":"<文件相对路径>","content":"<内容>","start_line":<可选>,"end_line":<可选>}',
    '- delete_file  → {"path":"<文件相对路径，目录只能是空目录>"}',
    '- rename       → {"path":"<原相对路径>","new_path":"<同目录下的新名字，或同目录的完整相对路径>"}',
    '- move         → {"path":"<原相对路径>","new_path":"<新相对路径>"}',
    '- finish       → {"answer":"<给用户的最终答复>"}',
    '',
    '规则：',
    '- 每条消息末尾都带【第 N 轮】标注。回复 JSON 里的 "round" 字段必须照抄【最新一条消息】标注的数字 N（不要自己编，也不要抄历史消息里的旧数字）。',
    '- 路径必须是相对授权根目录的路径，用 / 分隔；不允许 .. 、绝对路径、盘符或 ~。',
    '- write_file 不带行号时 content 必须是文件的完整最终内容，不是补丁、diff 或省略号；带 start_line/end_line 时 content 只写该范围的新内容（替换含首尾的这几行），只给 start_line 时表示在该行之前插入。',
    '- 行范围写入前必须先用 read_file 读到原文并确认行号；按行读取返回的内容每行带「行号|」前缀，该前缀只用于定位，绝对不能原样写进文件。',
    '- delete_file / rename / move 只支持文件（目录仅支持删除空目录）；delete_file 默认先备份为 .yfa.bak；rename 只能改同目录下的名字，跨目录请用 move。',
    '- content 里若含源码，必须按 JSON 字符串规则转义：源码中的双引号写成 \\"、反斜杠写成 \\\\、换行写成 \\n；Swift 的 \\(...) 插值要写成 \\\\(...)，不要直接粘贴未转义的源码。',
    '- 每次只输出一个动作。插件会把执行结果以 Observation 作为一条新消息发回给你，你再继续输出下一个 JSON。',
    '- 信息足够时立即输出 finish，不要反复确认、不要问用户要不要继续。',
    '- 遇到错误（文件不存在、权限不足、格式不对）时，依据 Observation 调整策略，或输出 finish 说明失败原因。',
    '- 绝不要编造你没有读到的文件内容；不确定就先 list_files / read_file。'
  ].join('\n');

  var ACTION_SPECS = {
    list_files: { required: [] },
    read_file: { required: ['path'] },
    write_file: { required: ['path', 'content'] },
    delete_file: { required: ['path'] },
    rename: { required: ['path', 'new_path'] },
    move: { required: ['path', 'new_path'] },
    finish: { required: ['answer'] }
  };

  function stripFence(text) {
    var s = String(text == null ? '' : text).trim();
    var re = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
    var m, last = null;
    while ((m = re.exec(s)) !== null) last = m[1];
    return (last === null ? s : last).trim();
  }

  /* 代码高亮 / 富文本粘贴常夹带零宽字符与不换行空格。
     只清不可见字符，不动引号——中文内容里的引号要原样保留。 */
  function cleanInvisible(s) {
    return String(s == null ? '' : s)
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ');
  }

  /* 仅在原样解析失败时才试用的激进归一化：智能引号 → 直引号。 */
  function normalizeJsonText(s) {
    return cleanInvisible(s)
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2018\u2019]/g, "'");
  }

  /* 从任意文本中抽出最后一个可解析且带 action 的 JSON 对象。
     兼容：前后废话、代码块、流式半截输出、字符串里的花括号、嵌套对象、
     以及代码高亮把 JSON 拆成多个 <span> 后由 textContent 拼回的文本。 */
  function extractJsonRaw(s) {
    var withAction = [], fallback = null, starts = [];
    for (var i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) === 123) starts.push(i);
    }
    for (var k = 0; k < starts.length; k++) {
      var begin = starts[k], depth = 0, inStr = false, esc = false;
      for (var j = begin; j < s.length; j++) {
        var c = s[j];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{') { depth++; continue; }
        if (c === '}') {
          depth--;
          if (depth === 0) {
            try {
              var obj = JSON.parse(s.slice(begin, j + 1));
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                if (typeof obj.action === 'string') withAction.push(obj);
                else if (!fallback) fallback = obj;
              }
            } catch (e) { /* 半截或非法 JSON，试下一个起始花括号 */ }
            break;
          }
        }
      }
    }
    return withAction.length ? withAction[withAction.length - 1] : fallback;
  }

  function extractJson(text) {
    var s = cleanInvisible(stripFence(text));
    if (!s) return null;
    var hit = extractJsonRaw(s);
    if (hit) return hit;
    /* 富文本把直引号渲染成智能引号时，二次归一化救一次。
       只有原样失败才走到这里，正常中文引号不会被误改。 */
    var n = normalizeJsonText(s);
    return n !== s ? extractJsonRaw(n) : null;
  }

  /* ---------- 转义抢救（v1.6） ----------
     模型在 write_file.content 里塞源码时，几乎必然漏转义：
       print("Hello, World!")       → 裸双引号
       print("3 + 5 = \(result)")   → \( 是 JSON 非法转义
     结果整段不是合法 JSON，JSON.parse 必失败。

     宽容解码：合法转义照常解码；非法 \X 保留「反斜杠 + X」两个字符
     （Swift 源码里需要的正是字面的 \(...）；裸 " 保留为内容字符。
     之后用 JSON.stringify 重新转义，拼回的一定是合法 JSON。 */
  function decodeLenient(raw) {
    var out = '', i = 0;
    var ESC = {
      n: '\n', t: '\t', r: '\r', b: '\b', f: '\f',
      '/': '/', '\\': '\\', '"': '"'
    };
    while (i < raw.length) {
      var c = raw[i];
      if (c !== '\\') { out += c; i++; continue; }
      var n = raw[i + 1];
      if (n === undefined) { out += '\\'; i++; continue; }
      if (Object.prototype.hasOwnProperty.call(ESC, n)) {
        out += ESC[n]; i += 2; continue;
      }
      if (n === 'u') {
        var hex = raw.substr(i + 2, 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue;
        }
      }
      /* 非法转义：保留反斜杠本身，不吞掉后面的字符 */
      out += '\\' + n; i += 2;
    }
    return out;
  }

  /* 收集未被反斜杠转义的双引号位置 */
  function quotePositions(s) {
    var q = [], bs = 0;
    for (var i = 0; i < s.length; i++) {
      if (s[i] === '\\') { bs++; continue; }
      if (s[i] === '"' && bs % 2 === 0) q.push(i);
      bs = 0;
    }
    return q;
  }

  /* 开引号前一个非空白字符应是 : , { [ ——即「值的起点」 */
  function isValueStart(s, p) {
    for (var i = p - 1; i >= 0; i--) {
      var c = s[i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') continue;
      return c === ':' || c === ',' || c === '{' || c === '[';
    }
    return true;
  }

  /* 枚举「长字符串的开引号 → 闭引号」组合，逐个重转义后试解析。
     只有能通过 validateAction 的结果才采纳，因此：
     - 把 thought 误当成 content 边界 → 对象缺 action → 淘汰
     - 拼出结构完整但内容残缺的对象 → 由上层「稳定窗口」拦住
     从最右侧的开引号往左试，content 通常第一或第二次就命中。 */
  function salvageJson(s) {
    /* 大文件 content 可能有成百上千个引号，O(n²) 会卡死页面。
       超限直接放弃抢救（安全降级为纠错重发），不做危险的部分写入。 */
    if (s.length > 60000) return null;
    var q = quotePositions(s);
    if (!q.length || q.length > 400) return null;
    var tries = 0;
    for (var a = q.length - 1; a >= 0; a--) {
      var open = q[a];
      if (!isValueStart(s, open)) continue;
      for (var b = q.length - 1; b > a; b--) {
        if (++tries > 300) return null;
        var close = q[b];
        var raw = s.slice(open + 1, close);
        var body = JSON.stringify(decodeLenient(raw)).slice(1, -1);
        var candidate = s.slice(0, open + 1) + body + s.slice(close);
        var obj = extractJsonRaw(candidate);
        if (obj && validateAction(obj).ok) return obj;
      }
    }
    return null;
  }

  /* 关键：只在【文本已稳定】时调用。
     content.js 的流式状态机绝不在半截文本上调用它，
     否则会把 write_file 的半截源码写进用户文件。 */
  function extractJsonSalvage(text) {
    var s = cleanInvisible(stripFence(text));
    if (!s) return null;
    var hit = extractJson(s);
    if (hit && validateAction(hit).ok) return hit;
    return salvageJson(s);
  }

  function validateAction(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, error: '回复不是 JSON 对象' };
    }
    var a = obj.action;
    if (typeof a !== 'string' || !Object.prototype.hasOwnProperty.call(ACTION_SPECS, a)) {
      return { ok: false, error: '未知或缺失 action：' + String(a) };
    }
    var inp = obj.action_input;
    if (!inp || typeof inp !== 'object' || Array.isArray(inp)) inp = {};
    var req = ACTION_SPECS[a].required;
    for (var i = 0; i < req.length; i++) {
      var key = req[i];
      if (!(key in inp) || inp[key] === null || inp[key] === undefined) {
        return { ok: false, error: 'action_input 缺少必填字段 ' + key };
      }
    }
    if ((a === 'read_file' || a === 'write_file') &&
        (typeof inp.path !== 'string' || !inp.path.trim())) {
      return { ok: false, error: 'path 必须是非空相对路径' };
    }
    if (a === 'list_files' && inp.path != null && typeof inp.path !== 'string') {
      return { ok: false, error: 'path 必须是字符串' };
    }
    if (a === 'write_file' && typeof inp.content !== 'string') {
      return { ok: false, error: 'content 必须是字符串（完整文件内容）' };
    }
    if ((a === 'read_file' || a === 'write_file')) {
      var sl = inp.start_line, el = inp.end_line;
      if (sl != null) {
        if (!/^\d+$/.test(String(sl).trim()) || Number(sl) < 1) {
          return { ok: false, error: 'start_line 必须是 ≥1 的整数' };
        }
        inp.start_line = Number(sl);
      }
      if (el != null) {
        if (!/^\d+$/.test(String(el).trim()) || Number(el) < 1) {
          return { ok: false, error: 'end_line 必须是 ≥1 的整数' };
        }
        inp.end_line = Number(el);
      }
      if (inp.start_line == null && inp.end_line != null) {
        return { ok: false, error: '只给 end_line 没有意义：请同时给出 start_line，或都不给' };
      }
      if (inp.start_line != null && inp.end_line != null && inp.end_line < inp.start_line) {
        return { ok: false, error: 'end_line 不能小于 start_line' };
      }
    }
    if ((a === 'delete_file' || a === 'rename' || a === 'move') &&
        (typeof inp.path !== 'string' || !inp.path.trim())) {
      return { ok: false, error: 'path 必须是非空相对路径' };
    }
    if ((a === 'rename' || a === 'move') &&
        (typeof inp.new_path !== 'string' || !inp.new_path.trim())) {
      return { ok: false, error: 'new_path 必须是非空相对路径' };
    }
    if (a === 'finish' && typeof inp.answer !== 'string') {
      return { ok: false, error: 'answer 必须是字符串' };
    }
    return { ok: true, action: a, input: inp, thought: obj.thought || '' };
  }

  /* 每条代发消息末尾追加的轮次标注：模型在 JSON 的 "round" 字段里回抄 N，
     插件据此判断回复属于哪一轮——带旧轮次号的一定是历史回复（重渲染/重放）。 */
  function roundTag(n) {
    return '【第 ' + n + ' 轮】（你本轮回复的 JSON 必须带 "round": ' + n + '，照抄这个数字）';
  }

  function buildTaskMessage(task, extraPrompt) {
    var extra = extraPrompt && extraPrompt.trim()
      ? '\n\n【本次补充规则】\n' + extraPrompt.trim()
      : '';
    return MARK + '\n' + SYSTEM_PROMPT + extra +
      '\n\n【用户任务】\n' + task +
      '\n\n现在开始，只输出一个 JSON 对象。';
  }

  function buildObservation(ok, body, reminder) {
    var text = MARK + ' Observation: ' + (ok ? body : 'ERROR: ' + body);
    if (reminder) {
      text += '\n\n（请继续严格按 JSON 协议回复：只输出一个 JSON 对象。）';
    }
    return text;
  }

  function buildCorrection(error) {
    return MARK + ' Observation: 你的上一条回复不是合法的 ReAct JSON（' + error +
      '）。请只输出一个 JSON 对象，例如：\n' +
      '{"thought":"已完成","action":"finish","action_input":{"answer":"已停止"}}';
  }

  /* ---------- 界面噪音识别 ----------
     「已深度思考(用时1秒)」徽章、工具条按钮等 UI 文本不是模型回复。
     元宝开始回答时这类文本先出现并定格，若被当成「非 JSON 回复」上报，
     控制器会发纠错提示，把正在流式输出的回复打断（模型道歉重来，循环跑歪）。
     判据：不含任何 JSON 特征，且（文本很短，或命中已知 UI 文案模式）。 */
  function isUiNoise(s) {
    var t = String(s == null ? '' : s);
    if (t.indexOf('{') >= 0 || t.indexOf('"action"') >= 0 || t.indexOf('```') >= 0) {
      return false;
    }
    if (t.length < 20) return true;
    return t.length < 60 &&
      /(?:深度思考|思考中|思考完成|用时\s*\d|联网搜索|搜索中|正在搜索|已搜索|正在生成|生成中|停止生成|正在输入|重新生成|重新编辑|复制|已复制|点赞|点踩|分享|收藏|举报)/.test(t);
  }

  function hashText(text) {
    var h = 5381, s = String(text);
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h);
  }

  root.YFA = root.YFA || {};
  root.YFA.protocol = {
    MARK: MARK,
    SYSTEM_PROMPT: SYSTEM_PROMPT,
    ACTION_SPECS: ACTION_SPECS,
    extractJson: extractJson,
    extractJsonSalvage: extractJsonSalvage,
    decodeLenient: decodeLenient,
    cleanInvisible: cleanInvisible,
    normalizeJsonText: normalizeJsonText,
    validateAction: validateAction,
    isUiNoise: isUiNoise,
    buildTaskMessage: buildTaskMessage,
    buildObservation: buildObservation,
    buildCorrection: buildCorrection,
    roundTag: roundTag,
    hashText: hashText
  };
})(typeof window !== 'undefined' ? window : globalThis);
