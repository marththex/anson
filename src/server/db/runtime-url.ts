import { APP_ROLE } from './roles.js';

/**
 * The connection URL the server uses (design 17.1). `runtimeUrl` is used as given, except that a
 * missing user becomes `anson_app` and a missing password becomes the secrets-file password.
 * Without it, the owner URL is reused with `anson_app` and that password.
 */
export function runtimeDatabaseUrl(
  runtimeUrl: string | undefined,
  ownerUrl: string | undefined,
  appPassword: string,
): string | undefined {
  const source = runtimeUrl ?? ownerUrl;
  if (source === undefined) return undefined;
  const url = new URL(source);
  if (runtimeUrl === undefined) {
    url.username = APP_ROLE;
    url.password = encodeURIComponent(appPassword);
  } else {
    if (url.username === '') url.username = APP_ROLE;
    if (url.password === '') url.password = encodeURIComponent(appPassword);
  }
  return url.toString();
}
