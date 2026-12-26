const serverMode = document.querySelector('meta[name="oms-auth-mode"]')?.content === 'server';
const editorPage = location.pathname.includes('/warehouse-editor/');

if (serverMode && editorPage && new URLSearchParams(location.search).get('edit') === '1') {
  try { await import('../warehouse-editor/editor.js'); }
  catch(error) { document.querySelector('#editor').textContent = error.message; }
} else if (serverMode) {
  if (editorPage) {
    for (const sheet of document.querySelectorAll('link[rel="stylesheet"]')) {
      if (sheet.href.endsWith('/editor.css') || sheet.href.endsWith('/shape-editor.css')) sheet.remove();
    }
    const sharedStyle = document.createElement('link');
    sharedStyle.rel = 'stylesheet';
    sharedStyle.href = '/src/styles.css';
    document.head.prepend(sharedStyle);
    const workspaceStyle = document.createElement('link');
    workspaceStyle.rel = 'stylesheet';
    workspaceStyle.href = '/src/server-workspace.css';
    document.head.append(workspaceStyle);
    await import('./server-workspace.js');
  } else {
    const workspaceStyle = document.createElement('link');
    workspaceStyle.rel = 'stylesheet';
    workspaceStyle.href = '/src/server-workspace.css';
    document.head.append(workspaceStyle);
    await import('./backend-dashboard.js');
  }
} else {
  await import(editorPage ? '../warehouse-editor/editor.js' : './app.js');
}
