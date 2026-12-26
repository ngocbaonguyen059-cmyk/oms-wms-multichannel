export function mountServerAccount({host, account, onError}) {
  host.className = 'auth-avatar-host';
  host.innerHTML = `<button class="auth-avatar" type="button" aria-haspopup="dialog"><span class="auth-initial" aria-hidden="true">?</span><span class="auth-name">Log in</span></button>
    <div class="auth-dropdown" hidden><strong class="auth-account-name"></strong><span class="auth-email"></span>
      <div role="menu" aria-label="Account actions"><button type="button" role="menuitem" data-logout>Log out</button></div></div>`;
  const avatar = host.querySelector('.auth-avatar');
  const menu = host.querySelector('.auth-dropdown');
  menu.id = 'server-account-menu';
  const logout = menu.querySelector('[data-logout]');
  const dialog = document.createElement('dialog');
  dialog.id = 'server-account-dialog';
  dialog.className = 'auth-dialog';
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-labelledby', 'server-auth-heading');
  document.body.append(dialog);
  let mode = 'login', busy = false;

  function closeMenu() {
    menu.hidden = true;
    avatar.setAttribute('aria-expanded', 'false');
  }

  function close() {
    dialog.close();
    dialog.replaceChildren();
    avatar.focus({preventScroll:true});
  }

  function showForm(nextMode, token = '') {
    mode = nextMode;
    const invitation = mode === 'invitation';
    dialog.innerHTML = `<header><h2 id="server-auth-heading">${invitation ? 'Accept invitation' : 'Log in'}</h2><button class="auth-close" aria-label="Close account dialog" type="button">×</button></header>
      <div class="auth-body"><form>
      ${invitation ? '<div class="auth-field"><label for="server-token">Invitation code</label><input id="server-token" name="token" autocomplete="off" required></div><div class="auth-field"><label for="server-name">Display name</label><input id="server-name" name="displayName" autocomplete="name" maxlength="100" required></div>' : ''}
      <div class="auth-field"><label for="server-email">Email</label><input id="server-email" name="email" type="email" autocomplete="username" maxlength="254" required></div>
      <div class="auth-field"><label for="server-password">Password</label><div class="auth-password"><input id="server-password" name="password" type="password" autocomplete="${invitation ? 'new-password' : 'current-password'}" required><button type="button" data-password aria-label="Show password">Show</button></div></div>
      ${invitation ? '<div class="auth-field"><label for="server-confirm">Confirm password</label><input id="server-confirm" name="confirmPassword" type="password" autocomplete="new-password" required></div>' : ''}
      <button type="submit" class="primary auth-submit">${invitation ? 'Accept invitation' : 'Log in'}</button><p class="auth-error" role="alert" hidden></p></form>
      <p class="auth-switch"><button type="button" class="server-link" data-mode>${invitation ? 'Already have access? Log in' : 'Have an invitation? Activate your account'}</button></p></div>
      <p class="auth-note">${invitation ? 'Use the email on your invitation. Create a password for a new account, or enter your current password for an existing account.' : 'Use the account provided by your workspace administrator.'}</p>`;
    if (invitation) dialog.querySelector('[name=token]').value = token;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector(token ? '[name=displayName]' : 'input').focus();
  }

  function open(nextMode = 'login', token = '') {
    if (busy) return;
    closeMenu();
    showForm(nextMode, token);
  }

  account.subscribe(user => {
    closeMenu();
    avatar.querySelector('.auth-name').textContent = user?.displayName || 'Log in';
    avatar.querySelector('.auth-initial').textContent = user ? Array.from(user.displayName)[0].toLocaleUpperCase() : '?';
    avatar.setAttribute('aria-haspopup', user ? 'menu' : 'dialog');
    avatar.setAttribute('aria-controls', user ? menu.id : dialog.id);
    menu.querySelector('.auth-account-name').textContent = user?.displayName || '';
    menu.querySelector('.auth-email').textContent = user?.email || '';
    if (user && dialog.open && !busy) close();
  });
  avatar.addEventListener('click', () => {
    if (!account.currentUser) return open();
    menu.hidden = !menu.hidden;
    avatar.setAttribute('aria-expanded', String(!menu.hidden));
    if (!menu.hidden) logout.focus();
  });
  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try { await account.logOut(); closeMenu(); avatar.focus(); }
    catch (error) { onError(error); }
    finally { logout.disabled = false; }
  });
  host.addEventListener('keydown', event => {
    if (event.key === 'Escape') { closeMenu(); avatar.focus(); }
  });
  document.addEventListener('pointerdown', event => { if (!host.contains(event.target)) closeMenu(); });
  host.addEventListener('focusout', event => { if (event.relatedTarget && !host.contains(event.relatedTarget)) closeMenu(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll('input,button')].filter(control => !control.disabled);
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  let backdropDown = false;
  function isBackdrop(event) {
    const box = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
  }
  dialog.addEventListener('pointerdown', event => { backdropDown = isBackdrop(event); });
  dialog.addEventListener('click', event => {
    if (event.target.closest('.auth-close') || (backdropDown && isBackdrop(event))) return close();
    if (event.target.closest('[data-mode]') && !busy) return showForm(mode === 'login' ? 'invitation' : 'login');
    const toggle = event.target.closest('[data-password]');
    if (toggle) {
      const input = dialog.querySelector('[name=password]');
      input.type = input.type === 'password' ? 'text' : 'password';
      toggle.textContent = input.type === 'password' ? 'Show' : 'Hide';
      toggle.setAttribute('aria-label', toggle.textContent + ' password');
    }
  });
  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const form = event.target;
    const data = Object.fromEntries(new FormData(form));
    data.email = data.email.trim();
    const errorBox = form.querySelector('.auth-error');
    if (mode === 'invitation' && data.password !== data.confirmPassword) {
      errorBox.textContent = 'Passwords do not match.';
      errorBox.hidden = false;
      form.elements.confirmPassword.focus();
      return;
    }
    delete data.confirmPassword;
    busy = true;
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    errorBox.hidden = true;
    try {
      if (mode === 'invitation') await account.acceptInvitation(data);
      else await account.logIn(data);
      if (dialog.open) close();
    } catch (error) {
      if (form.isConnected) { errorBox.textContent = error.message; errorBox.hidden = false; }
      else onError(error);
    } finally {
      busy = false;
      submit.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
  return {open};
}
