(() => {
  const byId = id => document.getElementById(id);
  const form = byId('login-form');
  const verification = byId('verify-form');
  const status = byId('status');
  const method = byId('method');
  const names = { wechat: '微信验证码', mobile: '手机验证码', totp: '动态口令' };
  let password = '';
  async function post(path, data) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '请求失败，请稍后再试。');
    return result;
  }
  function restart(message) {
    password = '';
    verification.hidden = true;
    form.hidden = false;
    status.textContent = message;
  }
  async function advance(state) {
    if (state.step === 'password') {
      if (!password || !state.challenge || !window.sm2?.doEncrypt) throw new Error('认证已中断，请重新登录。');
      const ciphertext = '04' + window.sm2.doEncrypt(password, state.challenge.publicKey);
      return advance(await post('/api/login', { challengeId: state.challenge.id, ciphertext }));
    }
    if (state.step === 'ready') {
      password = '';
      location.replace('/app');
      return;
    }
    if (state.step !== 'verify') throw new Error('校园认证未完成，请重新登录。');
    method.replaceChildren(...state.methods.map(value => new Option(names[value] || value, value)));
    byId('send-code').hidden = method.value === 'totp';
    form.hidden = true;
    verification.hidden = false;
    status.textContent = '请选择验证方式并输入验证码。';
    byId('code').focus();
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const button = byId('sign-in');
    button.disabled = true;
    password = byId('password').value;
    byId('password').value = '';
    status.textContent = '正在连接清华认证…';
    try { await advance(await post('/api/login/start', { userId: byId('account').value.trim() })); }
    catch (error) { restart(error.message); }
    finally { button.disabled = false; }
  };
  method.onchange = () => { byId('send-code').hidden = method.value === 'totp'; };
  byId('send-code').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await post('/api/2fa/send', { method: method.value });
      status.textContent = '验证码已发送。';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };
  verification.onsubmit = async event => {
    event.preventDefault();
    const button = byId('verify');
    button.disabled = true;
    const code = byId('code').value.trim();
    byId('code').value = '';
    try { await advance(await post('/api/2fa', { method: method.value, code })); }
    catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };
  byId('restart').onclick = async () => {
    restart('');
    try { await post('/api/logout', {}); } catch { /* The next sign-in starts a new session. */ }
  };
})();
