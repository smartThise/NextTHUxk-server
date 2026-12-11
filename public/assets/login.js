(() => {
  const byId = id => document.getElementById(id);
  const form = byId('login-form');
  const picker = byId('methods-form');
  const verification = byId('verify-form');
  const fields = byId('methods');
  const passwordInput = byId('password');
  const passwordToggle = byId('show-password');
  const codeInput = byId('code');
  const sendCode = byId('send-code');
  const backMethods = byId('back-methods');
  const restartButton = byId('restart');
  const reconnectButton = byId('reconnect');
  const signInButton = byId('sign-in');
  const webvpnButton = byId('sign-in-webvpn');
  const trustInput = byId('trust-device');
  const names = { wechat: '微信验证码', mobile: '手机验证码', totp: '动态口令' };
  const sent = new Set();
  let password = '';
  let method = '';
  let available = [];
  let service = 'selection';
  let unified = false;
  let verifiedService = '';
  let busy = false;
  let loginStarted = false;

  function message(id, text = '') {
    const target = byId(id);
    target.textContent = text;
    target.hidden = !text;
  }

  function show(page, title, description) {
    form.hidden = page !== form;
    picker.hidden = page !== picker;
    verification.hidden = page !== verification;
    reconnectButton.hidden = true;
    byId('verify-links').hidden = page === form;
    backMethods.hidden = page !== verification || available.length < 2;
    byId('title').textContent = title;
    byId('description').textContent = description;
    message('error');
    message('status');
  }

  function restart(error = '') {
    password = '';
    method = '';
    verifiedService = '';
    unified = false;
    if (trustInput) trustInput.checked = false;
    passwordInput.value = '';
    setPasswordVisible(false);
    codeInput.value = '';
    show(form, '登录选课工作台', '使用清华电子身份账号登录。');
    message('error', error);
    (byId('account').value ? passwordInput : byId('account')).focus();
  }

  function showReconnect(error = '') {
    password = '';
    codeInput.value = '';
    show(null, '重连教务选课', '校园验证码校验完成，可以用当前会话再连接一次教务。');
    reconnectButton.hidden = false;
    message('error', error);
    reconnectButton.focus();
  }

  async function post(path, data) {
    let response;
    try {
      response = await fetch(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
    } catch {
      throw new Error('与选课服务的连接中断，请重试。');
    }
    const result = await response.json().catch(() => ({}));
    if (response.ok) return result;
    const error = new Error(result.error || '请求失败，请稍后再试。');
    error.restart = result.restart;
    error.reconnect = result.reconnect;
    throw error;
  }

  function showCode(chosen) {
    method = chosen;
    const instruction = method === 'totp' ? '输入身份验证器里的当前动态口令。' : `通过${method === 'wechat' ? '微信' : '短信'}接收本轮验证码。`;
    show(verification, verificationTitle(), verificationNote() + instruction);
    sendCode.hidden = method === 'totp';
    sendCode.textContent = sendCodeLabel();
    byId('verify').textContent = service === 'vpn' && !unified ? '验证 WebVPN' : '验证并进入工作台';
    codeInput.value = '';
    codeInput.focus();
  }

  function verificationTitle() {
    if (unified) return '清华统一登录验证';
    if (service === 'vpn') return '第 1 步：验证 WebVPN';
    return verifiedService === 'vpn' ? '第 2 步：验证教务选课' : '验证教务选课';
  }

  function verificationNote() {
    if (!unified && service === 'selection' && verifiedService === 'vpn') return 'WebVPN 验证已通过。教务选课要求独立验证。';
    return '';
  }

  function sendCodeLabel() {
    const context = unified ? '清华' : service === 'vpn' ? ' WebVPN ' : '教务';
    return `${sent.has(method) ? '重新发送' : '发送'}${context}验证码`;
  }

  function showMethods() {
    show(picker, verificationTitle(), verificationNote() + '请选择验证方式。');
    fields.replaceChildren(...available.map(value => {
      const option = document.createElement('label');
      option.className = 'method-item';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'method';
      input.value = value;
      input.required = true;
      input.checked = value === method;
      option.append(input, names[value]);
      return option;
    }));
    (fields.querySelector(':checked') || fields.firstElementChild.firstElementChild).focus();
  }

  async function advance(state, continuing = false) {
    if (state.service) service = state.service;
    if (state.unified) unified = true;
    if (state.step === 'password') {
      if (!password || !state.challenge || !window.sm2?.doEncrypt) throw new Error('认证已中断，请重新登录。');
      if (continuing) message('status', '清华验证码已通过，正在连接教务选课系统…');
      const ciphertext = '04' + window.sm2.doEncrypt(password, state.challenge.publicKey);
      return advance(await post('/api/login', { challengeId: state.challenge.id, ciphertext }), continuing);
    }
    if (state.step === 'ready') {
      password = '';
      message('status', '已登录，正在打开选课工作台…');
      location.replace('/app');
      return;
    }
    if (state.step !== 'verify') throw new Error('校园认证未完成，请重新登录。');
    available = state.methods.filter(value => Object.hasOwn(names, value));
    if (!available.length) throw new Error('账号没有可用的二次认证方式。');
    sent.clear();
    if (service === 'selection' && verifiedService === 'vpn' && available.includes(method)) showCode(method);
    else if (available.length === 1) showCode(available[0]);
    else showMethods();
  }

  async function run(button, loading, progress, action, onError) {
    if (busy) return;
    const label = button.textContent;
    const controls = new Set([button, signInButton, webvpnButton, trustInput, sendCode, byId('verify'), restartButton, backMethods].filter(Boolean));
    busy = true;
    for (const control of controls) control.disabled = true;
    button.textContent = loading;
    message('error');
    message('status', progress);
    try { await action(); }
    catch (error) {
      message('status');
      onError(error);
    } finally {
      for (const control of controls) control.disabled = false;
      if (button.textContent === loading) button.textContent = label;
      busy = false;
    }
  }

  function setPasswordVisible(showing) {
    passwordInput.type = showing ? 'text' : 'password';
    passwordToggle.setAttribute('aria-label', showing ? '隐藏密码' : '显示密码');
    passwordToggle.setAttribute('aria-pressed', String(showing));
  }

  passwordToggle.onclick = () => setPasswordVisible(passwordInput.type === 'password');

  function getDeviceId() {
    const key = 'nx-login-device';
    try {
      const existing = localStorage.getItem(key);
      if (/^[a-f0-9]{32}$/.test(existing || '')) return existing;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(key, id);
      return id;
    } catch { return undefined; }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    loginStarted = true;
    password = passwordInput.value;
    passwordInput.value = '';
    setPasswordVisible(false);
    const viaWebVPN = webvpnButton && event.submitter === webvpnButton;
    const button = viaWebVPN ? webvpnButton : signInButton;
    const data = { userId: byId('account').value.trim() };
    if (viaWebVPN) data.route = 'webvpn';
    else if (trustInput) {
      data.route = 'unified';
      if (trustInput.checked) {
        data.trustDevice = true;
        data.deviceId = getDeviceId();
      }
    }
    void run(button, '登录中…', viaWebVPN ? '正在连接 WebVPN…' : '正在连接清华统一认证…', async () => {
      await advance(await post('/api/login/start', data));
    }, error => restart(error.message));
  };

  picker.onsubmit = event => {
    event.preventDefault();
    const chosen = new FormData(picker).get('method');
    if (!busy && available.includes(chosen)) showCode(chosen);
  };

  backMethods.onclick = showMethods;
  sendCode.onclick = () => {
    void run(sendCode, '发送中…', '正在发送验证码…', async () => {
      await post('/api/2fa/send', { method });
      sent.add(method);
      sendCode.textContent = sendCodeLabel();
      message('status', `${unified ? '清华' : service === 'vpn' ? 'WebVPN' : '教务'}验证码已发送。`);
      codeInput.focus();
    }, error => {
      if (error.restart) restart(error.message);
      else message('error', error.message);
    });
  };

  verification.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const submittedService = unified ? '清华' : service === 'vpn' ? 'WebVPN' : '教务';
    void run(byId('verify'), '验证中…', `已提交${submittedService}验证码，正在等学校校验…`, async () => {
      const state = await post('/api/2fa', { method, code: codeInput.value.trim() });
      verifiedService = service;
      codeInput.value = '';
      try { await advance(state, true); }
      catch (error) {
        if (error.reconnect) showReconnect(error.message);
        else restart(`${submittedService}验证码已通过。${error.message}`);
      }
    }, error => {
      if (error.reconnect) showReconnect(error.message.replace(/^验证码已通过。/, ''));
      else if (error.restart) restart(error.message.replace(/^验证码已通过/, `${submittedService}验证码已通过`));
      else {
        message('error', error.message);
        codeInput.select();
      }
    });
  };

  restartButton.onclick = async () => {
    if (busy) return;
    await run(restartButton, '返回中…', '', async () => {
      try { await post('/api/logout', {}); } finally { restart(); }
    }, () => {});
  };

  reconnectButton.onclick = () => {
    void run(reconnectButton, '正在重连…', '正在重新连接教务并检查已选课程…', async () => {
      await advance(await post('/api/selection/reconnect', {}));
    }, error => {
      if (error.reconnect) showReconnect(error.message);
      else restart(error.message);
    });
  };

  // Selection verification can finish without the password kept in this page.
  // Resume it after a reload if the server still holds the pending challenge.
  void fetch('/api/status').then(reply => reply.ok ? reply.json() : null).then(state => {
    if (loginStarted || !state) return;
    if (state.reconnect) { showReconnect(); return; }
    if (state.service !== 'selection' || state.step !== 'verify') return;
    if (state.webvpnVerified) verifiedService = 'vpn';
    return advance(state);
  }).catch(() => {});
})();
