import path from 'node:path';

export function redactProbeText(output: string, home: string, user: string): string {
  for (const variant of [home, home.split(path.sep).join('/'), home.split(path.sep).join('\\\\')]) {
    if (variant) output = output.split(variant).join('<HOME>');
  }
  output = output.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
  if (user.length > 1) {
    const escapedUser = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    output = output.replace(new RegExp(escapedUser, 'gi'), '<USER>');
  }
  return output;
}

export function redactClaudeStatus(output: string, home: string, user: string): string {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return '';
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return '';

  const { loggedIn, authMethod, apiProvider } = json as Record<string, unknown>;
  return JSON.stringify({
    loggedIn: typeof loggedIn === 'boolean' ? loggedIn : undefined,
    authMethod: typeof authMethod === 'string' ? redactProbeText(authMethod, home, user) : undefined,
    apiProvider: typeof apiProvider === 'string' ? redactProbeText(apiProvider, home, user) : undefined,
  }, null, 2);
}
