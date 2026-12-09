/* 极简 IndexedDB KV，用于持久化 FileSystemDirectoryHandle。
   FileSystemHandle 可通过结构化克隆存入 IDB，但无法存进 chrome.storage，
   也无法通过 postMessage 传递，所以必须用 IDB。 */
(function (root) {
  'use strict';
  var DB_NAME = 'yuanbao-file-agent';
  var STORE = 'kv';

  function open() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function run(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode);
        var store = tx.objectStore(STORE);
        var req;
        try {
          req = fn(store);
        } catch (e) {
          reject(e);
          return;
        }
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
        tx.oncomplete = function () { db.close(); };
        tx.onerror = function () { db.close(); };
      });
    });
  }

  function get(key) { return run('readonly', function (s) { return s.get(key); }); }
  function set(key, value) { return run('readwrite', function (s) { return s.put(value, key); }); }
  function del(key) { return run('readwrite', function (s) { return s.delete(key); }); }

  root.YFA = root.YFA || {};
  root.YFA.idb = { get: get, set: set, del: del };
})(window);
