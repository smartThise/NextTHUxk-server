customElements.define('nx-site-notice', class extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <link rel="stylesheet" href="/assets/site-notice.css">
      <aside class="notice" aria-label="隐私与使用声明">
        <details${this.hasAttribute('expanded') ? ' open' : ''}>
          <summary>隐私与使用声明</summary>
          <div class="copy">
            <p><strong>服务端不记录、留存或统计你的选课、退课、课表和培养方案数据。</strong> 本站不另外收集个人资料。登录所需的账号标识和校园会话会临时保留，退出或到期后失效。草稿与暂存保存在当前浏览器。</p>
            <p>本站与部署在清华校内域名的 <a href="https://lab.cs.tsinghua.edu.cn/se-projects/thutime/terms/" target="_blank" rel="noopener noreferrer">THUTime</a> 使用同类认证链路。密码在浏览器内加密，服务端向校方系统发起请求。本站独立开发，实际选课结果以清华教务系统为准。</p>
          </div>
        </details>
        <nav aria-label="相关工具">
          <a href="https://thuxk-monitor.pages.dev/" target="_blank" rel="noopener noreferrer">THUxk Monitor</a>
          <a href="https://github.com/smartThise/NextTHUxk" target="_blank" rel="noopener noreferrer">NextTHUxk 选课插件</a>
          <a href="https://onethu.github.io/" target="_blank" rel="noopener noreferrer">OneTHU</a>
        </nav>
      </aside>`;
  }
});
