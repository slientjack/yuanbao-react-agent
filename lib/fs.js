/* 本地文件动作执行器。必须在扩展页面（side panel / 独立标签页）中运行，
   因为 MV3 Service Worker 没有 window，无法调用 showDirectoryPicker。 */
(function (root) {
  'use strict';
  var idb = root.YFA.idb;

  /* 路径安全：只允许授权目录内的相对路径。 */
  function normalize(rel) {
    var p = String(rel == null ? '' : rel).trim().replace(/\\/g, '/');
    if (p.charAt(0) === '/' || /^[A-Za-z]:/.test(p) || p.charAt(0) === '~') {
      throw new Error('不允许绝对路径或盘符：' + p);
    }
    var segs = p.split('/').filter(function (x) { return x.length > 0; });
    for (var i = 0; i < segs.length; i++) {
      if (segs[i] === '..' || segs[i] === '.') {
        throw new Error('路径不允许 . 或 .. ：' + p);
      }
    }
    return segs;
  }

  async function dirFor(rootHandle, segs, create) {
    var d = rootHandle;
    for (var i = 0; i < segs.length; i++) {
      d = await d.getDirectoryHandle(segs[i], { create: !!create });
    }
    return d;
  }

  /* 文本 → 行数组：去 BOM、统一换行，忽略末尾最后一个空元素
     （文件以换行结尾时 split 会多出一个空串，它不代表一行内容）。 */
  function splitLines(text) {
    var t = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (t === '') return [];
    var lines = t.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /* 行范围写入：把 content 当作「新行集合」，
     替换 old 的第 s..e 行（含首尾）；只给 s 时表示在该行之前插入。
     行尾换行符沿用原文件是否以换行结尾。 */
  function applyRange(old, content, s, e) {
    var lines = splitLines(old);
    var total = lines.length;
    var add = splitLines(content);
    if (s < 1 || s > total + 1) {
      throw new Error('start_line ' + s + ' 超出范围（文件共 ' + total +
        ' 行，插入到末尾请用第 ' + (total + 1) + ' 行）');
    }
    if (e == null) {
      lines.splice.apply(lines, [s - 1, 0].concat(add));
    } else {
      if (e > total) throw new Error('end_line ' + e + ' 超出文件总行数 ' + total);
      if (e < s) throw new Error('end_line ' + e + ' 小于 start_line ' + s);
      lines.splice.apply(lines, [s - 1, e - s + 1].concat(add));
    }
    var out = lines.join('\n');
    if (out !== '' && (/\n$/.test(old) || /\n$/.test(content))) out += '\n';
    return out;
  }

  async function existsIn(dir, name) {
    try { await dir.getFileHandle(name); return true; } catch (e) { /* 继续 */ }
    try { await dir.getDirectoryHandle(name); return true; } catch (e) { /* 继续 */ }
    return false;
  }

  var LocalFS = {
    root: null,
    name: '',

    /* 必须在 click 等用户手势回调里调用，否则会抛 SecurityError。 */
    async pick() {
      if (!('showDirectoryPicker' in window)) {
        throw new Error('当前浏览器不支持 File System Access API，请使用 Chrome / Edge 114+');
      }
      var handle = await window.showDirectoryPicker({
        id: 'yuanbao-file-agent',
        mode: 'readwrite',
        startIn: 'documents'
      });
      await idb.set('rootHandle', handle);
      this.root = handle;
      this.name = handle.name;
      return handle.name;
    },

    async restore() {
      var handle = await idb.get('rootHandle');
      if (!handle) return null;
      this.root = handle;
      this.name = handle.name;
      return handle.name;
    },

    /* 重开扩展页面后权限可能变成 prompt，需在用户点击里 requestPermission。 */
    async permission(interactive) {
      if (!this.root) return 'none';
      var opt = { mode: 'readwrite' };
      try {
        var state = this.root.queryPermission
          ? await this.root.queryPermission(opt)
          : 'granted';
        if (state === 'granted') return 'granted';
        if (interactive && this.root.requestPermission) {
          return await this.root.requestPermission(opt);
        }
        return state;
      } catch (e) {
        return 'prompt';
      }
    },

    async clear() {
      await idb.del('rootHandle');
      this.root = null;
      this.name = '';
    },

    normalize: normalize,

    async read(rel, limitBytes, startLine, endLine) {
      if (!this.root) throw new Error('尚未授权目录');
      limitBytes = limitBytes || 512 * 1024;
      var segs = normalize(rel);
      if (!segs.length) throw new Error('path 不能为空');
      var name = segs.pop();
      var dir = await dirFor(this.root, segs, false);
      var fh = await dir.getFileHandle(name);
      var file = await fh.getFile();
      var truncated = file.size > limitBytes;
      var text = await (truncated ? file.slice(0, limitBytes) : file).text();
      var lines = splitLines(text);
      var total = lines.length;

      if (startLine == null && endLine == null) {
        return {
          path: rel, size: file.size, truncated: truncated,
          totalLines: total, content: text
        };
      }
      if (!total) throw new Error('文件为空（共 0 行），无法按行读取');
      var s = startLine == null ? 1 : Number(startLine);
      var e = endLine == null ? total : Number(endLine);
      if (s > total) throw new Error('start_line ' + s + ' 超出文件总行数 ' + total);
      if (e > total) e = total;
      if (e < s) throw new Error('end_line ' + e + ' 小于 start_line ' + s);
      var pad = String(total).length;
      var body = lines.slice(s - 1, e).map(function (ln, i) {
        var no = String(s + i);
        while (no.length < pad) no = ' ' + no;
        return no + '| ' + ln;
      }).join('\n');
      return {
        path: rel, size: file.size, truncated: truncated, totalLines: total,
        startLine: s, endLine: e, ranged: true, content: body
      };
    },

    async write(rel, content, opts) {
      if (!this.root) throw new Error('尚未授权目录');
      opts = opts || {};
      if (typeof content !== 'string') throw new Error('content 必须是字符串');
      var segs = normalize(rel);
      if (!segs.length) throw new Error('path 不能为空');
      var name = segs.pop();
      var dir = await dirFor(this.root, segs, true);
      var fh = await dir.getFileHandle(name, { create: true });

      var old = null;
      try { old = await (await fh.getFile()).text(); } catch (e) { old = null; }

      var ranged = opts.startLine != null;
      var finalContent = content;
      if (ranged) {
        if (old === null && opts.startLine > 1) {
          throw new Error('文件不存在，无法在第 ' + opts.startLine + ' 行写入');
        }
        finalContent = applyRange(old || '', content, opts.startLine, opts.endLine);
      }

      var backup = null;
      if (opts.backup !== false && old !== null) {
        try {
          var bak = await dir.getFileHandle(name + '.yfa.bak', { create: true });
          var bw = await bak.createWritable();
          await bw.write(old);
          await bw.close();
          backup = name + '.yfa.bak';
        } catch (e) {
          backup = null; // 备份失败不阻断写入
        }
      }

      var w = await fh.createWritable();
      await w.write(finalContent);
      await w.close(); // close() resolve 之后才真正落盘
      return {
        path: rel, bytes: new Blob([finalContent]).size, backup: backup,
        ranged: ranged, startLine: opts.startLine, endLine: opts.endLine,
        totalLines: splitLines(finalContent).length
      };
    },

    /* 删除文件（或空目录）。文件删除前默认备份为 .yfa.bak。 */
    async remove(rel, opts) {
      if (!this.root) throw new Error('尚未授权目录');
      opts = opts || {};
      var segs = normalize(rel);
      if (!segs.length) throw new Error('path 不能为空（不能删除根目录）');
      var name = segs.pop();
      var dir = await dirFor(this.root, segs, false);

      var fh = null;
      try { fh = await dir.getFileHandle(name); } catch (e) { fh = null; }

      if (fh) {
        var backup = null;
        if (opts.backup !== false) {
          try {
            var old = await (await fh.getFile()).text();
            var bak = await dir.getFileHandle(name + '.yfa.bak', { create: true });
            var bw = await bak.createWritable();
            await bw.write(old);
            await bw.close();
            backup = name + '.yfa.bak';
          } catch (e2) { backup = null; }
        }
        await dir.removeEntry(name);
        return { path: rel, kind: 'file', backup: backup };
      }

      var dh = await dir.getDirectoryHandle(name);
      for await (var _ of dh.entries()) {
        throw new Error('目录非空，已拒绝删除（不支持递归删除）：' + rel);
      }
      await dir.removeEntry(name);
      return { path: rel, kind: 'directory', backup: null };
    },

    /* 移动 / 重命名文件。File System Access 没有 move，用「复制 + 删除」实现；
       目标已存在时直接拒绝，避免静默覆盖。目录不支持。 */
    async move(rel, newRel) {
      if (!this.root) throw new Error('尚未授权目录');
      var src = normalize(rel), dst = normalize(newRel);
      if (!src.length || !dst.length) throw new Error('path / new_path 不能为空');
      if (src.join('/') === dst.join('/')) throw new Error('源路径与目标路径相同');

      var sname = src.pop(), dname = dst.pop();
      var sdir = await dirFor(this.root, src, false);
      var sfh;
      try { sfh = await sdir.getFileHandle(sname); }
      catch (e) { throw new Error('move / rename 只支持文件，不支持目录：' + rel); }
      var file = await sfh.getFile();
      var ddir = await dirFor(this.root, dst, true);

      if (await existsIn(ddir, dname)) {
        throw new Error('目标已存在，已拒绝覆盖：' + newRel);
      }
      var dfh = await ddir.getFileHandle(dname, { create: true });
      var w = await dfh.createWritable();
      await w.write(await file.arrayBuffer());
      await w.close();
      await sdir.removeEntry(sname);
      return { from: rel, to: newRel, bytes: file.size };
    },

    async list(rel, max) {
      if (!this.root) throw new Error('尚未授权目录');
      max = max || 200;
      var segs = normalize(rel || '');
      var dir = await dirFor(this.root, segs, false);
      var out = [];
      for await (var pair of dir.entries()) {
        out.push({ name: pair[0], kind: pair[1].kind });
        if (out.length >= max) break;
      }
      return out;
    }
  };

  root.YFA.fs = LocalFS;
})(window);
