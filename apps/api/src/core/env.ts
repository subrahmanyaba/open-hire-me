/** Loads apps/api/.env (or the repo-root .env) when present. Node >= 20.12 provides process.loadEnvFile. */
export function loadDotEnv(files: string[] = ['.env', '../../.env']): void {
  for (const file of files) {
    try {
      process.loadEnvFile(file);
      return;
    } catch {
      /* file absent */
    }
  }
}
