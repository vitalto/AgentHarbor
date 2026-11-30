import { execFile } from 'node:child_process';

const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

/**
 * Runs a Windows PowerShell script from WSL and returns its stdout, or '' on
 * failure. PowerShell writes in the console's OEM code page (cp866 here), so
 * non-ASCII text such as Cyrillic in a command line would reach Node as U+FFFD
 * unless the output is switched to UTF-8 first.
 * The providers history adapter passes its request over UTF-8 stdin.
 */
export function runWindowsPowerShell(
  script: string,
  timeoutMs = 15_000,
  options: { input?: string; maxBuffer?: number } = {},
): Promise<string> {
  const utf8Script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`;
  const command = options.input === undefined
    ? ['-Command', utf8Script]
    : ['-EncodedCommand', Buffer.from(`[Console]::InputEncoding = [System.Text.Encoding]::UTF8; ${utf8Script}`, 'utf16le').toString('base64')];
  return new Promise((resolve) => {
    const child = execFile(
      POWERSHELL, ['-NoProfile', '-NonInteractive', ...command],
      { timeout: timeoutMs, ...(options.maxBuffer !== undefined && { maxBuffer: options.maxBuffer }) },
      (error, stdout) => resolve(error ? '' : stdout),
    );
    if (options.input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input);
    }
  });
}
