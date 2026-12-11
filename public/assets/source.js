fetch('/source/manifest.json').then(response => {
  if (!response.ok) throw new Error();
  return response.json();
}).then(info => {
  const details = document.getElementById('source-details');
  for (const [label, value] of Object.entries({
    '插件版本': info.plugin.version,
    '插件提交': info.plugin.revision,
    'Server 提交': (info.serverRevision || '未提供') + (info.modified ? '（含本地改动）' : ''),
    '源码包 SHA-256': info.archiveSha256,
  })) {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    details.append(dt, dd);
  }
}).catch(() => { document.getElementById('source-status').textContent = '源码清单暂未生成。'; });
