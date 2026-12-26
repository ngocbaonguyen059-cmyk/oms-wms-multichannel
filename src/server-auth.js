export class AccountError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
    this.status = status;
  }
}

// Session credentials stay in Django's HttpOnly cookie. JavaScript retains only
// the current public user and a CSRF token, and always asks the API for access.
export function createServerAccount({retainOnNetworkError=false} = {}) {
  let currentUser = null;
  let csrfToken = '';
  let snapshot;
  let refreshPromise;
  let mutationVersion = 0;
  const listeners = new Set();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('oms-server-session') : null;

  function publish(user) {
    currentUser = user;
    const next = JSON.stringify(user);
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener(user);
  }

  async function request(path, {method = 'GET', data} = {}) {
    let response;
    const formData = typeof FormData !== 'undefined' && data instanceof FormData;
    try {
      response = await fetch('/api/v1/' + path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
        headers: {Accept:'application/json', ...(currentUser ? {'X-OMS-User':String(currentUser.id)} : {}), ...(data ? {'X-CSRFToken':csrfToken} : {}), ...(data && !formData ? {'Content-Type':'application/json'} : {})},
        body: data ? (formData ? data : JSON.stringify(data)) : undefined
      });
    } catch {
      throw new AccountError('NETWORK', 'The server could not be reached. Check your connection and try again.');
    }
    let body;
    try { body = await response.json(); }
    catch { throw new AccountError('RESPONSE', 'The server returned an unexpected response.', response.status); }
    if (!response.ok) {
      if (response.status === 401) publish(null);
      throw new AccountError(body.code || 'REQUEST_FAILED', body.message || 'This request could not be completed.', response.status);
    }
    return body;
  }

  async function refresh() {
    if (refreshPromise) return refreshPromise;
    const version = mutationVersion;
    refreshPromise = request('auth/session').then(body => {
      if (version === mutationVersion) {
        csrfToken = body.csrfToken;
        publish(body.user);
      }
      return currentUser;
    }).catch(error => {
      if (version === mutationVersion && !(retainOnNetworkError && error.code === 'NETWORK')) publish(null);
      throw error;
    }).finally(() => { refreshPromise = null; });
    return refreshPromise;
  }

  async function authenticate(path, data) {
    await refresh();
    const body = await request(path, {method:'POST', data});
    mutationVersion++;
    csrfToken = body.csrfToken;
    publish(body.user);
    channel?.postMessage('changed');
    return currentUser;
  }

  return {
    get currentUser() { return currentUser; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh,
    request,
    initialize(onError) {
      const recheck = () => { if (!document.hidden) refresh().catch(onError); };
      channel?.addEventListener('message', recheck);
      window.addEventListener('focus', recheck);
      window.addEventListener('pageshow', recheck);
      document.addEventListener('visibilitychange', recheck);
      setInterval(recheck, 20000);
      return refresh();
    },
    logIn: data => authenticate('auth/login', data),
    acceptInvitation: data => authenticate('auth/accept-invitation', data),
    logOut: () => authenticate('auth/logout', {}),
    demoSwitch: email => authenticate('auth/demo-switch', {email}),
    warehouse: id => request('warehouses/' + encodeURIComponent(id)),
    async renameWarehouse(id, name) {
      const expectedUser = currentUser?.id;
      await refresh();
      if (!expectedUser || expectedUser !== currentUser?.id) {
        throw new AccountError('SESSION_CHANGED', 'Your account changed. Open the warehouse again before saving.');
      }
      const result = await request('warehouses/' + encodeURIComponent(id), {method:'PATCH', data:{name}});
      await refresh();
      return result;
    }
  };
}
