import * as authService from './auth-service.js';

// One session for the avatar, editor and other tabs. A provider can be injected
// here without teaching the editor or the account forms about persistence.
export function createAuthStore({warehouseId, beforeTransition, getGuestDraft, onLayoutChanged, onError}, service = authService) {
  const listeners = new Set();
  let currentUser = null;
  let initialized = false;
  let reading = 0;

  function currentWarehouseId() {
    const selected = typeof warehouseId === 'function' ? warehouseId() : warehouseId;
    return selected === 'all' ? null : selected;
  }

  async function refresh() {
    const sequence = ++reading;
    const user = await service.getCurrentUser();
    if (sequence !== reading || (initialized && currentUser?.id === user?.id)) return;
    currentUser = user;
    initialized = true;
    await Promise.all([...listeners].map(listener => listener(user)));
  }

  async function authenticate(method, credentials, chooseGuestAction, signal) {
    const selectedWarehouse = currentWarehouseId();
    await beforeTransition?.();
    try {
      await service[method](credentials, {warehouseId:selectedWarehouse, chooseGuestAction, getGuestDraft, signal});
    } catch (error) {
      if (error.code === 'CANCELLED') return null;
      throw error;
    }
    await refresh();
    return currentUser;
  }

  return {
    get currentUser() { return currentUser; },
    refresh,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async initialize() {
      service.watchChanges(event => {
        if (event.type === 'session') refresh().catch(onError);
        if (event.type === 'layout' && event.id === currentWarehouseId() && event.userId === (currentUser?.id ?? null)) onLayoutChanged?.();
      });
      await refresh();
    },
    signUp: (credentials, decide, signal) => authenticate('signUp', credentials, decide, signal),
    logIn: (credentials, decide, signal) => authenticate('logIn', credentials, decide, signal),
    async logOut() {
      await beforeTransition?.();
      await service.logOut(currentUser?.id ?? null);
      await refresh();
    }
  };
}
