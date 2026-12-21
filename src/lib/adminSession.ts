// After an admin login the password stays in this tab's sessionStorage, so the
// monitoring pages can ask for real machine names. Closing the tab forgets it.
const KEY = "hpclab-admin";

export function rememberAdmin(password: string) {
  try { sessionStorage.setItem(KEY, password); } catch { /* storage blocked: stay anonymous */ }
}

export function adminHeaders(): Record<string, string> {
  try {
    const password = sessionStorage.getItem(KEY);
    return password ? { "X-Admin-Password": password } : {};
  } catch {
    return {};
  }
}
