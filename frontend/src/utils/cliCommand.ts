export type CliShellKind = 'posix' | 'powershell';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const POWERSHELL_CURLY_SINGLE_RE = /[\u2018\u2019\u201a\u201b]/;
const BARE_SAFE_TOKEN_RE = /^[A-Za-z0-9._:/=-]+$/;

/** Validates that a value can be safely formatted as a single shell literal token. */
export function isShellRepresentableArg(value: string, shell: CliShellKind = 'posix'): boolean {
  if (value.length === 0 || CONTROL_CHAR_RE.test(value)) return false;
  if (shell === 'powershell' && POWERSHELL_CURLY_SINGLE_RE.test(value)) return false;
  return true;
}

/** Single-quotes an arbitrary value as a literal POSIX shell (`sh`/`bash`/`zsh`) argument. */
export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Single-quotes an arbitrary value as a literal PowerShell argument (even `$` and backticks remain literal). */
export function quotePowerShellArg(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function detectPreferredShellPlatform(): CliShellKind {
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    if (ua.includes('win')) {
      return 'powershell';
    }
  }
  return 'posix';
}

export function quoteForShell(value: string, shell: CliShellKind): string {
  return shell === 'powershell' ? quotePowerShellArg(value) : quotePosixShellArg(value);
}

export interface FormattedCliCommand {
  argv: string[];
  command: string;
  isStructuredJsonFallback: boolean;
  shellLabel: string;
}

export function formatArgvCliCommand(
  rawArgv: readonly string[],
  shell: CliShellKind = detectPreferredShellPlatform()
): FormattedCliCommand {
  const argv = [...rawArgv];
  if (argv.length === 0 || argv.some((arg) => !isShellRepresentableArg(arg, shell))) {
    return {
      argv,
      command: JSON.stringify(argv),
      isStructuredJsonFallback: true,
      shellLabel: 'JSON argv (no shell)',
    };
  }
  const command = argv
    .map((arg) => (BARE_SAFE_TOKEN_RE.test(arg) ? arg : quoteForShell(arg, shell)))
    .join(' ');
  return {
    argv,
    command,
    isStructuredJsonFallback: false,
    shellLabel: shell === 'powershell' ? 'PowerShell literal' : 'POSIX shell literal',
  };
}

export function buildCochangeCliArgs(filePath: string, anchorCommit: string): string[] {
  return ['prebase', '--json', 'cochange', '--rev', anchorCommit, '--', filePath];
}

export function formatCochangeCliCommand(
  filePath: string,
  anchorCommit: string,
  shell: CliShellKind = detectPreferredShellPlatform()
): FormattedCliCommand {
  const argv = buildCochangeCliArgs(filePath, anchorCommit);
  if (!isShellRepresentableArg(filePath, shell) || !isShellRepresentableArg(anchorCommit, shell)) {
    return {
      argv,
      command: JSON.stringify(argv),
      isStructuredJsonFallback: true,
      shellLabel: 'JSON argv (no shell)',
    };
  }
  return {
    argv,
    command: `prebase --json cochange --rev ${quoteForShell(anchorCommit, shell)} -- ${quoteForShell(filePath, shell)}`,
    isStructuredJsonFallback: false,
    shellLabel: shell === 'powershell' ? 'PowerShell literal' : 'POSIX shell literal',
  };
}

export function buildChecksCliArgs(filePath: string): string[] {
  return ['prebase', '--json', 'checks', '--', filePath, '.'];
}

export function formatChecksHandoffCommands(filePath: string): {
  argv: string[];
  argvJson: string;
  posixShell: string | null;
} {
  const argv = buildChecksCliArgs(filePath);
  const argvJson = JSON.stringify(argv);
  const posixShell = isShellRepresentableArg(filePath)
    ? `prebase --json checks -- ${quotePosixShellArg(filePath)} .`
    : null;
  return { argv, argvJson, posixShell };
}
