// Operational confirmations only. Credentials and session tokens never go here.
export function createOfflineStore(indexedDB = globalThis.indexedDB) {
  let opening;
  function database() {
    if (!indexedDB) throw new Error('Offline storage is unavailable. Enable browser storage before confirming work.');
    return opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('oms-staff-v1', 2);
      request.onupgradeneeded = () => {
        const db=request.result;
        if(!db.objectStoreNames.contains('queue'))db.createObjectStore('queue', {keyPath:'id'});
        if(!db.objectStoreNames.contains('cache'))db.createObjectStore('cache', {keyPath:'id'});
        if(!db.objectStoreNames.contains('profiles'))db.createObjectStore('profiles', {keyPath:'id'});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function run(name, mode, operation) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode), store = tx.objectStore(name);
      let value;
      operation(store, result => { value = result; });
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error || new Error('Could not save this confirmation on the device.'));
      tx.onabort = tx.onerror;
    });
  }
  return {
    addOnce(row) {
      return run('queue', 'readwrite', (store, done) => {
        const get = store.get(row.id);
        get.onsuccess = () => {
          if (get.result) done(get.result);
          else { store.add(row); done(row); }
        };
      });
    },
    list(userId, warehouseId) {
      return run('queue', 'readonly', (store, done) => {
        const req = store.getAll();
        req.onsuccess = () => done(req.result.filter(row => row.userId === String(userId) && row.warehouseId === warehouseId).sort((a,b)=>a.createdAt-b.createdAt));
      });
    },
    update(row) { return run('queue','readwrite', (store) => { store.put(row); }); },
    remove(id) { return run('queue','readwrite', store => { store.delete(id); }); },
    saveCache(userId, warehouseId, data) {
      return run('cache', 'readwrite', store => { store.put({id:`${userId}:${warehouseId}`, data, savedAt:Date.now()}); });
    },
    loadCache(userId, warehouseId) {
      return run('cache', 'readonly', (store, done) => { const req=store.get(`${userId}:${warehouseId}`); req.onsuccess=()=>done(req.result); });
    },
    saveProfile(user) { return run('profiles','readwrite',store=>{store.put({id:'last',user});}); },
    loadProfile() { return run('profiles','readonly',(store,done)=>{const req=store.get('last');req.onsuccess=()=>done(req.result?.user||null);}); }
  };
}
