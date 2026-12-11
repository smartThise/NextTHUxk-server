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
  const names = { wechat: '微信验证码', mobile: '手机验证码', totp: '动态口令' };
  const sent = new Set();
  let password = '';
  let method = '';
  let available = [];
  let service = 'selection';
  let verifiedService = '';
  let busy = false;

  function message(id, text = '') {
    const target = byId(id);
    target.textContent = text;
    target.hidden = !text;
  }

  function show(page, title, description) {
    form.hidden = page !== form;
    picker.hidden = page !== picker;
    verification.hidden = page !== verification;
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
    passwordInput.value = '';
    setPasswordVisible(false);
    codeInput.value = '';
    show(form, '登录选课工作台', '使用清华电子身份账号登录。');
    message('error', error);
    (byId('account').value ? passwordInput : byId('account')).focus();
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
    throw error;
  }

  function showCode(chosen) {
    method = chosen;
    const instruction = method === 'totp' ? '输入身份验证器中的当前动态口令。' : '发送验证码后，输入收到的验证码。';
    show(verification, names[method], verificationNote() + instruction);
    sendCode.hidden = method === 'totp';
    sendCode.textContent = sent.has(method) ? '重新发送' : '发送验证码';
    codeInput.value = '';
    codeInput.focus();
  }

  function verificationNote() {
    if (service === 'vpn') return '正在验证 WebVPN 登录。';
    if (verifiedService === 'vpn') return 'WebVPN 已验证。选课系统还需要单独验证一次。';
    return '';
  }

  function showMethods() {
    const title = service === 'vpn' ? 'WebVPN 二次认证' : '选课二次认证';
    show(picker, title, verificationNote() + '请选择验证方式。');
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
    if (state.step === 'password') {
      if (!password || !state.challenge || !window.sm2?.doEncrypt) throw new Error('认证已中断，请重新登录。');
      if (continuing) message('status', '校园身份已验证，正在连接选课系统…');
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
    busy = true;
    for (const control of [button, sendCode, byId('verify'), restartButton, backMethods]) control.disabled = true;
    button.textContent = loading;
    message('error');
    message('status', progress);
    try { await action(); }
    catch (error) {
      message('status');
      onError(error);
    } finally {
      for (const control of [button, sendCode, byId('verify'), restartButton, backMethods]) control.disabled = false;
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

  form.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    password = passwordInput.value;
    passwordInput.value = '';
    setPasswordVisible(false);
    void run(byId('sign-in'), '登录中…', '正在连接清华电子身份服务…', async () => {
      await advance(await post('/api/login/start', { userId: byId('account').value.trim() }));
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
      sendCode.textContent = '重新发送';
      message('status', '验证码已发送。');
      codeInput.focus();
    }, error => {
      if (error.restart) restart(error.message);
      else message('error', error.message);
    });
  };

  verification.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    void run(byId('verify'), '验证中…', '正在验证并连接选课系统…', async () => {
      const state = await post('/api/2fa', { method, code: codeInput.value.trim() });
      verifiedService = service;
      codeInput.value = '';
      try { await advance(state, true); }
      catch (error) { restart('验证码已通过。' + error.message); }
    }, error => {
      if (error.restart) restart(error.message);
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
})();
