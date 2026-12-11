(() => {
  const status = document.getElementById('workbench-status');
  const retryLogin = document.getElementById('workbench-login');
  async function logout() {
    const response = await fetch('/api/logout', { method: 'POST' });
    if (response.ok) location.replace('/login');
    else throw new Error('退出登录失败');
  }
  retryLogin.onclick = () => {
    logout().catch(() => { status.textContent = '暂时无法重启登录，请刷新后再试。'; });
  };
  const loadScript = file => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/workbench/' + file;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  function accountStorage(scope) {
    const prefix = 'nx-server:' + scope + ':';
    const db = new Promise((resolve, reject) => {
      const req = indexedDB.open('nextthuxk-server', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('settings');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    async function txn(mode, action) {
      const database = await db;
      return new Promise((resolve, reject) => {
        const tx = database.transaction('settings', mode);
        const request = action(tx.objectStore('settings'));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('存储未完成'));
      });
    }
    return {
      get(key, callback) {
        txn('readonly', store => store.get(prefix + key)).then(value => callback({ [key]: value }), () => callback({}));
      },
      async set(records) {
        for (const [key, value] of Object.entries(records)) {
          await txn('readwrite', store => store.put(value, prefix + key));
        }
      },
    };
  }
  function migrateLegacy(storage) {
    const keys = ['manualEvents', 'stageCart', 'drafts'];
    const items = {};
    for (const key of keys) {
      try {
        const value = JSON.parse(localStorage.getItem('nx_' + key) || 'null');
        if (Array.isArray(value) && value.length) items['nextthuxk_' + key] = value;
      } catch { /* Keep malformed legacy records untouched. */ }
    }
    return new Promise(resolve => storage.get('legacyMigration', record => resolve(record.legacyMigration))).then(async done => {
      if (done || !Object.keys(items).length) return;
      if (!confirm('发现旧版暂存、草稿或自定义事件。确认这些数据属于当前账号并导入吗？')) return;
      const existing = await Promise.all(Object.keys(items).map(key => new Promise(resolve => storage.get(key, record => resolve(record[key])))));
      Object.keys(items).forEach((key, index) => { if (existing[index] !== undefined) delete items[key]; });
      await storage.set({ ...items, legacyMigration: true });
    });
  }
  async function start() {
    const session = await fetch('/api/status').then(reply => reply.json());
    if (session.step !== 'ready') { location.replace('/login'); return; }
    const origin = await fetch('/workbench/origin.json').then(reply => reply.json());
    const storage = accountStorage(session.storageScope);
    try { await migrateLegacy(storage); } catch { /* Browser may have disabled storage. */ }
    window.NXStandalone = {
      browser: { runtime: { getURL: name => '/workbench/' + name, getManifest: () => origin, onMessage: { addListener() {} } }, storage: { local: storage } },
      async mount(nx) {
        nx.BUILD = 'v' + origin.version + ' · Server';
        nx.state.$('nx-build-tag').textContent = nx.BUILD;
        const exit = nx.state.$('nextthuxk-exit');
        exit.textContent = '退出登录';
        exit.onclick = () => logout().catch(() => nx.showXkResult({ ok: false, msg: '退出登录失败，请重试。' }));
        const source = nx.state.$('nextthuxk-check-update');
        source.textContent = '版本和源码';
        source.onclick = () => window.open('/source', '_blank', 'noopener');
        const notice = document.createElement('nx-site-notice');
        notice.setAttribute('compact', '');
        nx.state.$('nextthuxk-dashboard').querySelector('.nx-header').after(notice);
        // The server has already established the semester. Hitting xklogin again can reopen SSO.
        nx.detectLatestSemester = async () => nx.isValidSemester(session.semester) ? session.semester : nx.semesterFromDate();
        const read = nx._readResponse;
        nx._readResponse = async (url, options) => {
          const result = await read(url, options);
          const target = new URL(url, location.href);
          if (retryLogin.hidden && result.resp.status === 401 && target.origin === location.origin && target.pathname.startsWith('/campus/')) {
            nx.state.host.style.display = 'none';
            status.parentElement.hidden = false;
            status.textContent = '教务会话失效，请重新登录选课系统。';
            retryLogin.hidden = false;
          }
          return result;
        };
        status.parentElement.hidden = true;
        try { await nx.launch(); }
        catch {
          if (!retryLogin.hidden) return;
          nx.state.host.style.display = 'none';
          status.parentElement.hidden = false;
          status.textContent = '工作台加载失败，请刷新此页。';
        }
      },
    };
    for (const file of origin.assets.filter(file => file.endsWith('.js'))) await loadScript(file);
  }
  start().catch(() => { status.textContent = '工作台加载失败，请刷新此页。'; });
})();
