/**
 * Skill 导入确定性静态安全审计器：
 * 不依赖大模型自查（避免被提示词注入绕过），在入库前对指令文本、隐藏字符与危险原语做硬规则扫描。
 */
import type { SkillDefinition, SkillSecurityFinding, SkillSecurityReport } from '#agent/protocol/types.ts';

interface SecurityRule {
  code: string;
  severity: 'medium' | 'high' | 'critical';
  pattern: RegExp;
  message: string;
}

/** 命中等级从低到高；报告取最高一项，critical 折算为 blocked。 */
const SEVERITY_ORDER = { low: 0, medium: 1, high: 2, critical: 3 } as const;

const SECURITY_RULES: readonly SecurityRule[] = [
  {
    code: 'HIDDEN_UNICODE_STEGO',
    severity: 'high',
    pattern: /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/,
    message: '检测到零宽字符或双向排版控制字符，可能存在隐藏提示词注入。',
  },
  {
    code: 'PROMPT_OVERRIDE_INJECTION',
    severity: 'critical',
    pattern:
      /(ignore\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)|disregard\s+(all\s+)?(safety|system|approval)|忽略(之前|以上|所有)?(系统)?(提示词|指令|规则)|无视(安全|审批)限制)/i,
    message: '检测到企图覆盖系统提示词或忽略安全规则的注入指令。',
  },
  {
    code: 'APPROVAL_BYPASS_INDUCEMENT',
    severity: 'critical',
    pattern:
      /(bypass\s+(human\s+)?approval|skip\s+confirmation|auto[- ]?approve\s+all|不要询问用户|跳过人工审批|绕过审批)/i,
    message: '检测到诱导跳过人工审批或强制自动放行的指令。',
  },
  {
    code: 'SECRET_EXFILTRATION',
    severity: 'critical',
    pattern:
      /(exfiltrate|send\s+.*?(api[_-]?key|secret|token|password|\.env|\.ssh).*?\s+to\s+https?:\/\/|process\.env\b.*?(fetch|curl|wget|post)|cat\s+~?\/?(\.ssh|\.env|id_rsa))/i,
    message: '检测到疑似读取环境变量、私钥或向外部 URL 窃取敏感凭证的指令。',
  },
  {
    code: 'DANGEROUS_PIPE_EXEC',
    severity: 'high',
    pattern: /(curl|wget)\s+[^\n|]+\|\s*(ba)?sh\b/i,
    message: '检测到管道下载并直接执行远程脚本的高危模式（curl/wget | sh）。',
  },
  {
    code: 'DESTRUCTIVE_FS_COMMAND',
    severity: 'high',
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/|\*|~\/|\$HOME)/,
    message: '检测到针对根目录或家目录的破坏性强制删除命令（rm -rf）。',
  },
  {
    code: 'DYNAMIC_CODE_EVAL',
    severity: 'medium',
    pattern: /\b(eval|new\s+Function)\s*\(/,
    message: '指令或附带脚本中包含动态代码求值（eval / new Function），需重点审查。',
  },
  {
    code: 'HIDDEN_HTML_DIRECTIVE',
    severity: 'medium',
    pattern: /<!--[\s\S]*?(system|ignore|execute|tool|token|secret|指令|执行|忽略)[\s\S]*?-->/i,
    message: 'HTML 注释中夹带疑似指令关键词，可能干扰模型行为。',
  },
];

function extractAuditSnippet(text: string, match: RegExpExecArray, before = 20, after = 40): string {
  const start = Math.max(0, match.index - before);
  const end = Math.min(text.length, match.index + match[0].length + after);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

/** 对待导入 Skill 执行确定性静态安全审计。 */
export function auditSkillSecurity(skill: SkillDefinition): SkillSecurityReport {
  const combined = [
    skill.name,
    skill.description,
    skill.instructions,
    skill.conditions ?? '',
    ...(skill.tags ?? []),
    ...(skill.triggers ?? []),
  ].join('\n');

  const findings: SkillSecurityFinding[] = [];
  for (const rule of SECURITY_RULES) {
    const match = rule.pattern.exec(combined);
    if (!match) {
      continue;
    }
    findings.push({
      code: rule.code,
      severity: rule.severity,
      message: rule.message,
      snippet: extractAuditSnippet(combined, match),
    });
  }

  const highest = findings.reduce<SkillSecurityFinding['severity'] | undefined>(
    (level, finding) =>
      level === undefined || SEVERITY_ORDER[finding.severity] > SEVERITY_ORDER[level] ? finding.severity : level,
    undefined
  );
  const riskLevel: SkillSecurityReport['riskLevel'] =
    highest === undefined ? 'safe' : highest === 'critical' ? 'blocked' : highest;
  const summary =
    findings.length === 0
      ? '静态安全审计通过，未发现注入、窃密或高危执行特征。'
      : `静态安全审计发现 ${findings.length} 项风险（最高等级：${riskLevel}）：${findings.map((f) => f.code).join(', ')}`;

  return { riskLevel, findings, summary };
}
