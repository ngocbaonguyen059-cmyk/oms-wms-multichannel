import { createServerAccount } from '../src/server-auth.js';
import { createProject, validateProject } from './model.js';
export const account = createServerAccount();
await account.refresh();
export const warehouse = await account.warehouse(new URLSearchParams(location.search).get('warehouse'));
if (warehouse.role !== 'manager') { location.replace('/'); throw new Error('Manager access required.'); }
const endpoint = `warehouses/${encodeURIComponent(warehouse.id)}/layout`;
const originalUser = account.currentUser.id;
export async function loadLayout() {
  const data = await account.request(endpoint);
  return {project:validateProject(data.draft || data.published || createProject('empty', warehouse.name)), raw:data.revision};
}
export async function saveLayout({project, expectedRaw}) {
  await account.refresh();
  if (account.currentUser?.id !== originalUser) throw new Error('Account changed. Reopen this warehouse.');
  const data = await account.request(endpoint, {method:'PUT', data:{project, expectedRevision:expectedRaw}});
  return {project:data.draft, raw:data.revision};
}
export function createAuthStore() {
  let listener;
  return {
    get currentUser() { return account.currentUser; },
    subscribe(fn) { listener = fn; },
    async initialize() {
      await listener(account.currentUser);
      account.subscribe(() => { location.replace('/'); });
      await account.initialize(() => location.replace('/'));
    },
    refresh:() => account.refresh()
  };
}
export function mountAuthUI({avatarHost}) {
  const back = document.createElement('a');
  back.className = 'auth-avatar';
  back.href = '/warehouse-editor/?warehouse=' + encodeURIComponent(warehouse.id);
  back.textContent = 'Draft · Review & publish';
  avatarHost.append(back);
}
