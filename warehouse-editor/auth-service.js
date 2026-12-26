import { warehouses } from '../src/data.js';
import { binKey, BIN_PREFIX, reconcileRegister } from '../src/bin-store.js';
import { validateProject, STORAGE_KEY } from './model.js';
import { defaultLayout, layoutKey, loadWarehouseLayout, LAYOUT_PREFIX } from './repository.js';

const PREFIX = 'oms-wms-mock-auth-v1:';
const USERS = PREFIX + 'users';
const SESSION = PREFIX + 'session';
const OWNER = PREFIX + 'owner:';
const SAVED = PREFIX + 'explicit-save:';
const LEGACY_RETIRED = PREFIX + 'legacy-retired';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normalizeEmail = email => typeof email === 'string' ? email.trim().toLowerCase() : '';
const publicUser = ({ id, email, displayName }) => ({ id, email, displayName });

export class AuthError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'AuthError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new AuthError(code, message); };
const sessionChanged = () => fail('SESSION_CHANGED', 'The active account changed. Reopen the layout before editing.');
const layoutChanged = () => fail('CONFLICT', 'This warehouse layout changed in another tab. Reload the latest layout before saving.');
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
// This salted hash avoids keeping plain-text passwords. Client-only storage is NOT real security.
async function hashPassword(password, salt) {
  const bytes = new TextEncoder().encode(salt + ':' + password);
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}
function scopedKey(key, userId) {
  return userId === null ? key : OWNER + userId + ':' + key;
}
export const currentLayoutKey = (id, userId = null) => scopedKey(layoutKey(id), userId);

function equivalentToSample(raw, id) {
  // Older versions seeded projects on read with unique IDs and timestamps.
  const comparable = p => JSON.stringify(validateProject(p), (k,v) => k === 'id' || k === 'updatedAt' ? undefined : v);
  return comparable(JSON.parse(raw)) === comparable(defaultLayout(id));
}
function safeProject(project) {
  try { return validateProject(project); }
  catch (cause) { throw new AuthError('INVALID_LAYOUT', cause.message, cause); }
}

export function createAuthService(injectedStorage) {
  // Resolve lazily: browsers denying storage should produce a typed error at call time.
  const database = () => injectedStorage ?? globalThis.localStorage;
  const get = key => database().getItem(key);
  const readUsers = () => {
    const list = JSON.parse(get(USERS) ?? '[]');
    if (!Array.isArray(list)) fail('STORAGE', 'Browser account records could not be read.');
    return list;
  };
  function current() {
    const id = get(SESSION);
    if (id === null) return null;
    const user = readUsers().find(u => u.id === id);
    if (!user) fail('SESSION_CHANGED', 'The browser session refers to a missing account. Log out and try again.');
    return user;
  }
  function owner(expected) {
    const id = current()?.id ?? null;
    if (expected !== undefined && expected !== id) sessionChanged();
    return id;
  }
  function writeBatch(entries) {
    const storage = database(), applied = [];
    try {
      for (const [key,value] of entries) {
        const previous = storage.getItem(key);
        if (previous === value) continue;
        if (value === null) storage.removeItem(key);
        else storage.setItem(key,value);
        applied.push([key,previous]);
      }
    } catch (cause) {
      for (const [key,value] of applied.reverse()) {
        if (value === null) storage.removeItem(key);
        else storage.setItem(key,value);
      }
      throw new AuthError('STORAGE', 'Could not save changes in browser storage.', cause);
    }
  }
  function getWarehouseStorage(expectedUserId) {
    const userId = owner(expectedUserId);
    const projectKey = key => {
      if (get(SESSION) !== userId) sessionChanged();
      if (key !== STORAGE_KEY && !warehouses.some(w => key === layoutKey(w.id) || key === binKey(w.id)))
        fail('INVALID_KEY', 'Unknown warehouse storage key.');
      return scopedKey(key, userId);
    };
    return {
      userId,
      getItem: key => {
        const scoped = projectKey(key);
        if (key === STORAGE_KEY && userId === null && get(LEGACY_RETIRED)) return null;
        return database().getItem(scoped);
      },
      setItem: (key,value) => database().setItem(projectKey(key),value)
    };
  }
  function loadOne(id, expected) {
    const store = getWarehouseStorage(expected);
    const raw = store.getItem(layoutKey(id));
    try { return { id, ...loadWarehouseLayout(store,id) }; }
    catch (cause) {
      const error = new AuthError('LOAD_FAILED', 'The saved warehouse layout could not be opened.', cause);
      error.raw = raw;
      throw error;
    }
  }
  function content(id, userId, raw, bins) {
    if (raw !== null && (get(scopedKey(SAVED + id,userId)) || !equivalentToSample(raw,id))) return true;
    if (!bins) return false;
    // Only the guest's current drawing is offered for transfer. Protect any
    // existing account stock, including archived positions, from replacement.
    const register = JSON.parse(bins);
    const {racks,positions} = raw && userId===null ? reconcileRegister(register,JSON.parse(raw),id) : register;
    const edited = record => record.revision>0 && (userId!==null || record.active);
    return racks.some(edited) || positions.some(edited);
  }
  async function authenticate(input, options = {}, registering) {
    const checkCancelled = () => {
      if (options.signal?.aborted) fail('CANCELLED','Sign-in cancelled.');
    };
    checkCancelled();
    if (owner() !== null) sessionChanged();
    const email = normalizeEmail(input?.email);
    const password = input?.password;
    let user;
    if (registering) {
      const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
      if (!displayName) fail('INVALID_NAME','Enter your display name.');
      if (!emailPattern.test(email)) fail('INVALID_EMAIL','Enter a valid email address.');
      if (typeof password !== 'string' || password.length < 8) fail('INVALID_PASSWORD','Use at least 8 characters for your password.');
      const salt = hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
      user = {id:globalThis.crypto.randomUUID(), displayName, email, salt, hash:await hashPassword(password,salt), handled:[]};
    } else {
      user = readUsers().find(u => u.email === email);
      if (!user || typeof password !== 'string' || await hashPassword(password,user.salt) !== user.hash)
        fail('INVALID_CREDENTIALS','Incorrect email or password');
    }
    const recordsBefore = get(USERS);
    const records = readUsers();
    if (registering && records.some(u => u.email === email)) fail('DUPLICATE_EMAIL','This email is already registered');
    const changes = [];
    const id = options.warehouseId;
    checkCancelled();
    owner(null);
    const {guestDraft,expectedGuestRaw} = (id && options.getGuestDraft)
      ? (await options.getGuestDraft()) ?? {}
      : options;
    checkCancelled();
    owner(null);
    // A returning user has already settled the transfer for this warehouse.
    // Save any unapplied editor fields in the Guest slot before switching views.
    if (id && user.handled.includes(id) && guestDraft) {
      const drawing=layoutKey(id);
      if (expectedGuestRaw !== undefined && expectedGuestRaw !== get(drawing)) layoutChanged();
      changes.push([drawing,JSON.stringify(safeProject(guestDraft))],[SAVED+id,'1']);
    }
    if (id && !user.handled.includes(id)) {
      const drawing = layoutKey(id), stock = binKey(id);
      const guestRaw = get(drawing), guestBins = get(stock);
      const draft = guestDraft ? JSON.stringify(safeProject(guestDraft)) : guestRaw;
      if (draft && (guestDraft || content(id,null,guestRaw,guestBins))) {
        const result = await options.chooseGuestAction?.();
        checkCancelled();
        if (result !== 'move' && result !== 'discard') fail('CANCELLED','Sign-in cancelled.');
        if (guestRaw !== get(drawing) || guestBins !== get(stock)) layoutChanged();
        const staleDraft = expectedGuestRaw !== undefined && expectedGuestRaw !== guestRaw;
        if (result === 'move') {
          if (staleDraft) layoutChanged();
          const toDrawing = scopedKey(drawing,user.id), toStock = scopedKey(stock,user.id);
          if (content(id,user.id,get(toDrawing),get(toStock))) {
            fail('DESTINATION_OCCUPIED','This account already has a saved layout here. Choose Discard to open it, or Cancel to keep the guest layout.');
          }
          safeProject(JSON.parse(draft));
          changes.push([toDrawing,draft],[toStock,guestBins],[scopedKey(SAVED+id,user.id),'1']);
        }
        // Write a fresh guest project so an old standalone backup cannot migrate back.
        if (!staleDraft) changes.push([drawing,JSON.stringify(defaultLayout(id))],[SAVED+id,null]);
        // Guest stock stays in the guest register on Discard; its old positions are
        // archived when reconciled with the fresh floor. On Move it follows its racks.
        if (result === 'move') changes.push([stock,null]);
        user = {...user,handled:[...user.handled,id]};
      }
    }
    if (get(SESSION) !== null || get(USERS) !== recordsBefore) sessionChanged();
    checkCancelled();
    const nextUsers = registering ? [...records,user] : records.map(u=>u.id===user.id ? user : u);
    // Publish the session last, after all drawings are in their final slots.
    changes.push([USERS,JSON.stringify(nextUsers)],[SESSION,user.id]);
    writeBatch(changes);
    return publicUser(user);
  }
  const wrap = fn => async (...args) => {
    try { return await fn(...args); }
    catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError('SERVICE_ERROR',error.message || 'Browser storage is unavailable.',error);
    }
  };
  return {
    getWarehouseStorage,
    getCurrentUser:wrap(()=>{const user=current(); return user ? publicUser(user) : null;}),
    signUp:wrap((input,opts)=>authenticate(input,opts,true)),
    logIn:wrap((input,opts)=>authenticate(input,opts,false)),
    logOut:wrap(expected=>{if (expected !== undefined && get(SESSION)!==expected) sessionChanged();writeBatch([[SESSION,null]]);}),
    loadLayout:wrap(loadOne),
    loadLayouts:wrap(()=>{
      const userId=owner();
      return warehouses.filter(w=>get(currentLayoutKey(w.id,userId))!==null).map(w=>loadOne(w.id,userId));
    }),
    saveLayout:wrap(({id,project,expectedRaw,expectedUserId})=>{
      const userId=owner(expectedUserId), key=currentLayoutKey(id,userId);
      if (expectedRaw!==undefined && get(key)!==expectedRaw) layoutChanged();
      const checked=safeProject(project), raw=JSON.stringify(checked);
      writeBatch([[key,raw],[scopedKey(SAVED+id,userId),'1']]);
      return {id,project:checked,raw};
    }),
    deleteLayout:wrap((id,expectedUserId)=>{
      const userId=owner(expectedUserId);
      const entries=[[currentLayoutKey(id,userId),null],[scopedKey(SAVED+id,userId),null]];
      if (userId===null && id==='hcm' && get(STORAGE_KEY)) entries.push([LEGACY_RETIRED,'1']);
      writeBatch(entries);
    })
  };
}

export const {getCurrentUser,signUp,logIn,logOut,saveLayout,loadLayouts,deleteLayout,loadLayout,getWarehouseStorage} = createAuthService();
export function isWarehouseStorageEvent({key}) {
  return key===null || key===SESSION || key?.startsWith(LAYOUT_PREFIX) || key?.startsWith(BIN_PREFIX) || key?.startsWith(OWNER);
}
// Native storage notifications are external-tab only; the calling store publishes
// successful local sign-in/sign-out to its subscribers itself.
export function watchChanges(callback) {
  const listen = ({key}) => {
    if (key===null || key===SESSION) { callback({type:'session'}); return; }
    const match = key.startsWith(OWNER) ? key.slice(OWNER.length).split(':') : null;
    const userId = match ? match.shift() : null;
    const logical = match ? match.join(':') : key;
    if (logical.startsWith(LAYOUT_PREFIX)) callback({type:'layout',id:logical.slice(LAYOUT_PREFIX.length),userId});
  };
  window.addEventListener('storage',listen);
  return ()=>window.removeEventListener('storage',listen);
}
