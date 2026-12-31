import { describe, it, expect } from 'vitest';
import {
  formatArgvCliCommand,
  formatChecksHandoffCommands,
  formatCochangeCliCommand,
  quotePosixShellArg,
  quotePowerShellArg,
} from '../cliCommand';
import { formatAgentHandoffMarkdown } from '../agentHandoff';
import type { AiRequestResult } from '../../types/ai';

describe('Work Item F: shell-safe CLI command formatting & handoff rendering', () => {
  it('single-quotes spaces, quotes, metacharacters, and leading hyphens safely on POSIX and PowerShell', () => {
    const weirdPath = "src/-bad $(touch /tmp/pwn) `id` 'quoted' & name.ts";
    const posix = formatCochangeCliCommand(weirdPath, 'abc1234', 'posix');
    expect(posix.isStructuredJsonFallback).toBe(false);
    expect(posix.command).toBe(
      `prebase --json cochange --rev 'abc1234' -- ${quotePosixShellArg(weirdPath)}`
    );
    expect(posix.command).not.toContain('"src/');

    const pwsh = formatCochangeCliCommand(weirdPath, 'abc1234', 'powershell');
    expect(pwsh.isStructuredJsonFallback).toBe(false);
    expect(pwsh.command).toBe(
      `prebase --json cochange --rev 'abc1234' -- ${quotePowerShellArg(weirdPath)}`
    );
    expect(pwsh.command).toContain("''quoted''");
  });

  it('falls back to structured no-shell JSON argv on control chars or PowerShell curly quotes', () => {
    const ctrlPath = 'src/bad\nrm -rf /';
    const res = formatCochangeCliCommand(ctrlPath, 'abc1234', 'posix');
    expect(res.isStructuredJsonFallback).toBe(true);
    expect(JSON.parse(res.command)).toEqual(['prebase', '--json', 'cochange', '--rev', 'abc1234', '--', ctrlPath]);

    const curlyPath = 'src/it\u2019s.ts';
    const pwshCurly = formatCochangeCliCommand(curlyPath, 'abc1234', 'powershell');
    expect(pwshCurly.isStructuredJsonFallback).toBe(true);
    expect(JSON.parse(pwshCurly.command)).toEqual(['prebase', '--json', 'cochange', '--rev', 'abc1234', '--', curlyPath]);

    const argvRes = formatArgvCliCommand(['cargo', 'test', 'my target'], 'posix');
    expect(argvRes.isStructuredJsonFallback).toBe(false);
    expect(argvRes.command).toBe("cargo test 'my target'");

    const checks = formatChecksHandoffCommands(ctrlPath);
    expect(checks.posixShell).toBeNull();
    expect(JSON.parse(checks.argvJson)).toEqual(['prebase', '--json', 'checks', '--', ctrlPath, '.']);
  });

  it('renders structured argv JSON and lossless multi-backtick POSIX inline span in Agent Handoff Markdown', () => {
    const sampleResult: AiRequestResult = {
      request_id: 'req-f1',
      cached: false,
      ai_generated: true,
      manifest: {} as AiRequestResult['manifest'],
      usage: { estimated_input_tokens: 50, attempts_used: 1 },
      provenance: {
        schema_version: '1',
        provider: 'gemini',
        model_id: 'gemini-3.5-flash-lite',
        repo_id: 'prebase-cli',
        task_kind: 'analysis_issue_advice',
        mode: 'evidence',
        context: { kind: 'working_tree', published_revision: 1 },
        context_label: 'Working tree r1',
        payload_digest: 'sha256:abc',
        captured_at_unix: 1000,
      },
      cited_items: [],
      output: {
        task_kind: 'analysis_issue_advice',
        schema_version: 'prebase.analysis_issue_advice.v1',
        likely_cause: 'Missing file.',
        suggestions: [],
        how_to_verify: [],
        limitations: [],
        insufficient_evidence: false,
        agent_handoff: {
          mode: 'investigate_first',
          objective: 'Investigate warning',
          investigation_steps: ['Check import'],
          conditional_fix_steps: [],
          verification_steps: [],
          acceptance_criteria: [],
          uncertainties: [],
          evidence_ids: [],
        },
      },
    };

    const weirdFile = 'src/dir with spaces/$HOME/`uname`.ts';
    const md = formatAgentHandoffMarkdown({
      result: sampleResult,
      includeExcerpts: false,
      fallbackIssue: {
        file_path: weirdFile,
        issue_kind: 'ImportWarning',
        line: 10,
      },
    })!;

    expect(md).toContain('```json\n["prebase","--json","checks","--","src/dir with spaces/$HOME/`uname`.ts","."]\n```');
    expect(md).toContain('``prebase --json checks -- \'src/dir with spaces/$HOME/`uname`.ts\' .``');
    expect(md).not.toContain(`prebase --json checks ${weirdFile} .`);
  });
});
