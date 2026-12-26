const userIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="8" r="3.3"/><path d="M5 20v-2a7 7 0 0 1 14 0v2"/></svg>';
const chevron = '<svg class="auth-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';

function passwordField(id, label, autocomplete) {
  return `<div class="auth-field"><label for="${id}">${label}</label>
    <div class="auth-password"><input id="${id}" name="${id}" type="password" minlength="8" required autocomplete="${autocomplete}">
    <button type="button" data-password="${id}" aria-label="Show ${label.toLowerCase()}">Show</button></div></div>`;
}

// The store owns the session. The editor may detach and reattach avatarHost on redraw.
export function mountAuthUI({avatarHost, store, transferWarehouseName}) {
  avatarHost.classList.add('auth-avatar-host');
  avatarHost.innerHTML = `<button type="button" class="auth-avatar"><span class="auth-initial" aria-hidden="true"></span><span class="auth-name"></span>${chevron}</button>
    <div class="auth-dropdown" hidden><strong class="auth-account-name"></strong><span class="auth-email"></span>
      <div role="menu" aria-label="Account actions"><button type="button" role="menuitem">Log out</button></div>
      <p role="alert" class="auth-error" hidden></p></div>`;
  const avatar = avatarHost.querySelector('.auth-avatar');
  const menu = avatarHost.querySelector('.auth-dropdown');
  const logout = menu.querySelector('button');
  menu.id = 'auth-account-menu';

  const dialog = document.createElement('dialog');
  dialog.id = 'studio-auth-dialog';
  dialog.className = 'auth-dialog';
  dialog.setAttribute('role','dialog');
  dialog.setAttribute('aria-modal','true');
  dialog.setAttribute('aria-labelledby','auth-heading');
  dialog.innerHTML = `<header><h2 id="auth-heading"></h2>
    <button type="button" class="auth-close" aria-label="Close account dialog">×</button></header>
    <div class="auth-body"></div>
    <p class="auth-note">Prototype mode: accounts are stored only in this browser. Do not use a real password.</p>`;
  document.body.append(dialog);
  const heading = dialog.querySelector('h2');
  const body = dialog.querySelector('.auth-body');
  const listeners = new AbortController();
  let mode = 'login', busy = false, generation = 0, pendingChoice = null, request = null;

  function closeMenu(restoreFocus = false) {
    menu.hidden = true;
    if (store.currentUser) avatar.setAttribute('aria-expanded','false');
    if (restoreFocus) avatar.focus({preventScroll:true});
  }

  function updateAvatar() {
    const user = store.currentUser;
    closeMenu();
    const name = user?.displayName || 'Guest User';
    const badge = avatar.querySelector('.auth-initial');
    if (user) badge.textContent = Array.from(name.trim())[0]?.toLocaleUpperCase() || '?';
    else badge.innerHTML = userIcon;
    avatar.querySelector('.auth-name').textContent = name;
    avatar.querySelector('.auth-chevron').hidden = !user;
    avatar.setAttribute('aria-haspopup',user ? 'menu' : 'dialog');
    avatar.setAttribute('aria-controls',user ? menu.id : dialog.id);
    if (!user) avatar.removeAttribute('aria-expanded');
    menu.querySelector('.auth-account-name').textContent = user?.displayName || '';
    menu.querySelector('.auth-email').textContent = user?.email || '';
    menu.querySelector('.auth-error').hidden = true;
    // Local sign-in closes after the store finishes reattaching the editor header.
    if (dialog.open && user && (!busy || pendingChoice)) closeDialog();
  }

  function showForm(nextMode, email = '') {
    mode = nextMode;
    busy = false;
    const signup = mode === 'signup';
    heading.textContent = signup ? 'Sign up' : 'Log in';
    body.innerHTML = `<form novalidate>
      ${signup ? '<div class="auth-field"><label for="auth-display-name">Display name</label><input id="auth-display-name" name="displayName" autocomplete="nickname" required></div>' : ''}
      <div class="auth-field"><label for="auth-email">Email</label><input id="auth-email" name="email" type="email" autocomplete="email" required></div>
      ${passwordField('auth-password','Password',signup ? 'new-password' : 'current-password')}
      ${signup ? passwordField('auth-confirm','Confirm password','new-password') : ''}
      <button class="primary auth-submit" type="submit">${signup ? 'Sign up' : 'Log in'}</button>
      <p class="auth-error" role="alert" hidden></p></form>
      <p class="auth-switch">${signup ? 'Already have an account?' : "Don't have an account?"}
        <a href="#auth" data-auth-switch>${signup ? 'Log in' : 'Sign up'}</a></p>`;
    body.querySelector('[name=email]').value = email;
    const first = body.querySelector('input');
    first.autofocus = true;
    if (dialog.open) first.focus();
  }

  function closeDialog() {
    generation++;
    request?.abort();
    request = null;
    if (pendingChoice) {
      pendingChoice('cancel');
      pendingChoice = null;
    }
    busy = false;
    dialog.close();
    body.replaceChildren(); // Release password fields on dismissal.
    avatar.focus({preventScroll:true});
  }

  function askGuestTransfer(token, warehouseName) {
    if (!dialog.open || token !== generation) return Promise.resolve('cancel');
    heading.textContent = 'Move your current layout to your account?';
    body.innerHTML = `<p class="auth-transfer-help">Move keeps your guest layout in your account. Discard removes the guest layout. Cancel returns you to Guest.</p>
      <div class="auth-transfer-actions"><button class="primary" type="button" data-choice="move">Move</button>
      <button class="secondary" type="button" data-choice="discard">Discard</button>
      <button class="secondary" type="button" data-choice="cancel">Cancel</button></div><p class="auth-error" role="alert" hidden></p>`;
    if (warehouseName) {
      const label = document.createElement('strong');
      label.textContent = warehouseName;
      body.prepend(label);
    }
    body.querySelector('[data-choice=move]').focus();
    return new Promise(resolve => { pendingChoice = resolve; });
  }

  function showError(message, field) {
    const error = body.querySelector('.auth-error');
    if (!error) return;
    error.id = 'auth-form-error';
    error.textContent = message;
    error.hidden = false;
    if (field) {
      field.setAttribute('aria-invalid','true');
      field.setAttribute('aria-describedby',error.id);
      field.focus();
    }
  }

  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    if (busy) return;
    const fields = form.elements;
    const email = fields.email.value.trim(), password = fields['auth-password'].value;
    const signup = mode === 'signup', displayName = fields.displayName?.value.trim();
    const generic = 'Incorrect email or password';
    if (signup && !displayName) return showError('Enter a display name.',fields.displayName);
    if (!email || fields.email.validity.typeMismatch || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return showError(signup ? 'Enter a valid email address.' : generic,fields.email);
    if (password.length < 8) return showError(signup ? 'Use at least 8 characters for your password.' : generic,fields['auth-password']);
    if (signup && password !== fields['auth-confirm'].value) return showError('Passwords do not match.',fields['auth-confirm']);
    const token = generation;
    request = new AbortController();
    busy = true;
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    submit.textContent = signup ? 'Signing up…' : 'Logging in…';
    form.setAttribute('aria-busy','true');
    form.querySelector('.auth-error').hidden = true;
    try {
      const warehouseName = transferWarehouseName?.();
      const choose = () => askGuestTransfer(token, warehouseName);
      if (signup) await store.signUp({displayName,email,password}, choose, request.signal);
      else await store.logIn({email,password}, choose, request.signal);
      if (token === generation && dialog.open) closeDialog();
    } catch (err) {
      if (token !== generation || !dialog.open) return;
      if (err.code === 'CANCELLED') return closeDialog();
      if (!form.isConnected) showForm(mode,email);
      showError(err.message || 'Could not complete this request. Please try again.');
    } finally {
      if (token === generation) {
        request = null;
        busy = false;
        submit.disabled = false;
        submit.textContent = signup ? 'Sign up' : 'Log in';
        form.removeAttribute('aria-busy');
      }
    }
  });

  dialog.addEventListener('input', () => {
    for (const field of body.querySelectorAll('[aria-invalid]')) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
    const error = body.querySelector('.auth-error');
    if (error) error.hidden = true;
  });

  let backdropPress = false;
  function onBackdrop(event) {
    if (event.target !== dialog) return false;
    const b = dialog.getBoundingClientRect();
    return event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom;
  }
  dialog.addEventListener('pointerdown', e => { backdropPress = onBackdrop(e); });
  dialog.addEventListener('click', e => {
    if (e.target.closest('.auth-close') || (backdropPress && onBackdrop(e))) return closeDialog();
    const choice = e.target.closest('[data-choice]');
    if (choice && pendingChoice) {
      if (choice.dataset.choice === 'cancel') return closeDialog();
      pendingChoice(choice.dataset.choice);
      pendingChoice = null;
      for (const b of body.querySelectorAll('[data-choice]')) b.disabled = true;
      return;
    }
    if (e.target.closest('[data-auth-switch]')) {
      e.preventDefault();
      if (!busy) showForm(mode === 'login' ? 'signup' : 'login', body.querySelector('[name=email]').value);
      return;
    }
    const toggle = e.target.closest('[data-password]');
    if (toggle) {
      const input = body.querySelector('#'+toggle.dataset.password);
      input.type = input.type === 'password' ? 'text' : 'password';
      const visible = input.type === 'text';
      toggle.textContent = visible ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label',toggle.textContent+' '+input.labels[0].textContent.toLowerCase());
    }
  });
  dialog.addEventListener('cancel', e => { e.preventDefault(); closeDialog(); });
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll('input,button,a[href]')].filter(el => !el.disabled);
    const target = e.shiftKey ? controls[0] : controls.at(-1);
    if (document.activeElement === target) {
      e.preventDefault();
      (e.shiftKey ? controls.at(-1) : controls[0]).focus();
    }
  });

  avatar.addEventListener('click', () => {
    if (!store.currentUser) {
      showForm('login');
      dialog.showModal();
      body.querySelector('input').focus();
    } else if (menu.hidden) {
      menu.hidden = false;
      avatar.setAttribute('aria-expanded','true');
      logout.focus();
    } else closeMenu();
  });
  avatarHost.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape' && !menu.hidden) {
      e.preventDefault();
      closeMenu(true);
    } else if (e.key === 'ArrowDown' && menu.hidden && store.currentUser) {
      e.preventDefault();
      avatar.click();
    }
  },{signal:listeners.signal});
  document.addEventListener('pointerdown', e => {
    if (!menu.hidden && !avatarHost.contains(e.target)) closeMenu();
  },{signal:listeners.signal});
  avatarHost.addEventListener('focusout', e => {
    if (e.relatedTarget && !avatarHost.contains(e.relatedTarget)) closeMenu();
  },{signal:listeners.signal});
  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      await store.logOut();
      closeMenu(true);
    } catch (err) {
      const error = menu.querySelector('.auth-error');
      error.textContent = err.message || 'Could not log out. Please try again.';
      error.hidden = false;
    } finally {
      logout.disabled = false;
    }
  });
  const unsubscribe = store.subscribe(updateAvatar);
  updateAvatar();
  return () => {
    if (dialog.open) closeDialog();
    listeners.abort();
    unsubscribe?.();
    dialog.remove();
    avatarHost.replaceChildren();
  };
}
