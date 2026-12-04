let sessionToken: string | undefined;
let sessionPromise: Promise<string> | undefined;
export async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {signal});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data as T;
}
async function token() {
  if (sessionToken) return sessionToken;
  sessionPromise ||= get<{token: string}>('/api/session').then(data => sessionToken = data.token).finally(() => {sessionPromise = undefined;});
  return sessionPromise;
}
export async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-DynamicX-UI': await token()}, body: JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) { if (response.status === 403) sessionToken = undefined; throw new Error(data.error || `请求失败 (${response.status})`); }
  return data as T;
}
export function tool<T = unknown>(name: string, args: Record<string, unknown>) { return post<{result: T; project?: import('./types').Project}>('/api/tools/' + name, args); }
