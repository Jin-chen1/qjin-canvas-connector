// Cache a successful desktop login import so later ready()/initialize()
// can re-check passport and launch without spawning uv or reading the keychain.
export function cacheImportedDesktopSession(session) {
  if (!session?.jar) return false;
  const snapshot = {
    profile: session.profile,
    jar: session.jar,
    clientVersion: session.clientVersion,
    clientInfo: session.clientInfo,
  };
  session.importer = async () => snapshot;
  return true;
}

export async function ensureDesktopSession(session, signal) {
  await session.ready(signal);
  cacheImportedDesktopSession(session);
  return session;
}
