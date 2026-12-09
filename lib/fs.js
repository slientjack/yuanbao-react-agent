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

    async read(rel, limitBytes) {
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
      return { path: rel, size: file.size, truncated: truncated, content: text };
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

      var backup = null;
      if (opts.backup !== false) {
        try {
          var old = await (await fh.getFile()).text();
          var bak = await dir.getFileHandle(name + '.yfa.bak', { create: true });
          var bw = await bak.createWritable();
          await bw.write(old);
          await bw.close();
          backup = name + '.yfa.bak';
        } catch (e) {
          backup = null; // 新文件或备份失败不阻断写入
        }
      }

      var w = await fh.createWritable();
      await w.write(content);
      await w.close(); // close() resolve 之后才真正落盘
      return { path: rel, bytes: new Blob([content]).size, backup: backup };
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
