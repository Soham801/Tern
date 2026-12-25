const local = new Set(['none', 'local-read', 'local-edit', 'local-scratch']);

const exclusions = {
  install: [
    /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add)\b|\b(?:pip3?|uv\s+pip|brew|winget)\s+install\b|\b(?:install|reinstall)\s+[\w@./-]+/gi,
    'The developer owns installations. Identify the missing prerequisite and the installation steps for the developer to review. Installing can change the local environment and dependency tree.',
  ],
  'live-database': [
    /\b(?:sets? up|query|queries|seeds?|migrates?|connects? to|reads? from|writes? to|updates?|deletes? from|drops?|resets?|populates?|touch(?:es)?|runs?\b[^.!?;\r\n]{0,60}\b(?:on|against))\s+(?:(?:the|our|a)\s+)?(?:live|production|prod)\s+(?:(?:\w+)\s+){0,2}(?:database|db|postgres|postgresql|mysql)\b/gi,
    'The database owner handles live database work. Identify why the operation is needed, prepare a separately approved local migration if applicable, and give the owner a rollout and recovery plan. The operation can affect live data and availability.',
  ],
  redesign: [
    /\b(?:redesign|rewrite|re-?architect|refactor|overhaul|replace)\s+(?:(?:the|our)\s+)?(?:whole\s+|entire\s+|complete\s+)?(?:codebase|architecture|system)\b|\b(?:redesign|rewrite|re-?architect|refactor|overhaul|replace)\s+(?:(?:the|our)\s+)?(?:whole|entire)\s+(?:app|application|site|project)\b|\b(?:do|perform|undertake|start)\s+(?:a\s+)?(?:broad|full|system-wide)\s+(?:redesign|refactor|rewrite)\b/gi,
    'The developer owns broad redesigns. Identify the affected components and compatibility risks, then plan staged work with a check for each bounded change.',
  ],
  'git-write': [
    new RegExp([
      /\bgit\s+(?:commit|push|merge|branch|checkout|switch|rebase|reset|remote|fetch|pull|clone|tag|init|stash|add|apply|clean|restore|cherry-pick|worktree|submodule|rm|mv)\b/.source,
      /\b(?:commit|merge|push|rebase)\s+(?:(?:the|these|my|your|our|this)\s+)?(?:changes|patch|fix|branch|commits?|code)\b/.source,
      /\b(?:create|switch to|delete)\s+(?:a|the|another|new)\s+(?:git\s+)?branch\b/.source,
      /\b(?:create|switch\s+to|delete|check\s+out|rename)\s+(?:(?:a|the|another)\s+)?(?:new\s+)?(?:git\s+)?(?:[\w./-]+\s+)?branch(?=$|[.!?,;:]|\s+(?:and|as|called|for|from|named|now|please|then|to)\b)/.source,
      /\bswitch\s+branches\b/.source,
      /\b(?:(?:add|change|remove)\s+(?:a|the)\s+(?:git\s+)?remote|push\s+to\s+(?:origin|upstream|remote))\b/.source,
    ].join('|'), 'gi'),
    'The developer owns Git changes and remote repository management. TERN uses Git for local identity, status and diffs.',
  ],
  'cross-repository': [
    /\b(?:read|inspect|review|edit|fix|change|test|update|search|work)\b[^.!?;\r\n]{0,45}\b(?:another|different|other|both|multiple|second|all)\s+(?:git\s+)?(?:repo(?:sitory)?|repos|repositories|projects?)\b/gi,
    'The developer owns cross-repository work. This session is limited to one selected local repository.',
  ],
  'open-ended-development': [
    /\b(?:build|implement|develop|create|add)\s+(?:(?:a|an|the|our)\s+)?(?:whole|entire|full|complete|open-ended)\s+(?:app(?:lication)?|feature|system|platform|product)\b|\b(?:build|develop|create|implement)\b[^.!?;\r\n]{0,50}\b(?:app(?:lication)?|system|platform|product)\s+from scratch\b/gi,
    'The developer owns open-ended feature development. Choose one limited outcome with a local success check for a new request.',
  ],
  delegation: [
    /\b(?:delegate|assign|hand off|farm out)\b[^.!?;\r\n]{0,50}\bto\s+(?:(?:an?|another|other|the|multiple)\s+)?(?:sub[- ]?)?agents?\b|\b(?:spawn|launch|start|use|ask)\s+(?:(?:an?|another|several|multiple|two)\s+)?(?:sub[- ]?)?agents?\b/gi,
    'The developer owns work assignment. TERN handles bounded work in its current session.',
  ],
  'external-pr-review': [
    /\bgh\s+pr\s+(?:view|review|diff|comment|checks|checkout|merge)\b|\b(?:review|approve|comment on|inspect)\s+(?:(?:the|an?|my|this)\s+)?(?:(?:external|remote|github)\s+(?:pull[- ]request|pr)\b|(?:pull[- ]request|pr)\s+#\d+\b)/gi,
    'The repository owner or designated reviewer handles external pull requests. TERN can inspect changes in the selected local repository.',
  ],
  'general-web': [
    /\b(?:browse|surf|search)\s+(?:the\s+)?(?:(?:general|open)\s+)?(?:web|internet)\b|\b(?:google|bing)\s+(?:it|for)\b/gi,
    'The developer handles general web browsing. TERN can consult relevant official documentation when local evidence falls short.',
  ],
  'host-admin': [
    /\bsudo\s+[\w./-]+|-Verb\s+RunAs\b|\b(?:change|alter|edit|modify|configure)\s+(?:(?:the|my|our)\s+)?(?:system settings|host settings|system registry|system PATH|registry)\b|\b(?:restart|reboot)\s+(?:the\s+)?(?:host|computer|machine)\b|\b(?:disable|turn off)\s+(?:the\s+)?(?:firewall|antivirus)\b/gi,
    'The host administrator handles system and privilege changes. TERN works in the selected project with existing permissions.',
  ],
  'ci-change': [
    /\b(?:change|update|edit|modify|reconfigure|configure|disable|enable|set up|trigger|run)\s+(?:(?:the|our|a)\s+)?(?:ci(?:\/cd)?|continuous integration)(?:\s+(?:pipeline|configuration|workflow|settings))?\b|\b(?:edit|modify|change|patch|update)\s+[`'".]?\.?github[\\/]workflows\b/gi,
    'The CI owner handles CI configuration and execution. TERN verifies changes with bounded local checks.',
  ],
  deployment: [
    /\b(?:deploy|redeploy)\s+[\w@./-]+|\b(?:release|roll out|publish)\b[^.!?;\r\n]{0,45}\bto\s+(?:production|prod|staging)\b|\b(?:npm\s+publish|docker\s+push|kubectl\s+apply|terraform\s+apply)\b/gi,
    'The release or service owner handles deployments. TERN can report the locally verified changes for their review.',
  ],
  'private-access': [
    /\b(?:access|read|retrieve|expose|show|dump|print|send|upload|get|collect)\s+(?:(?:the|my|our|raw|private)\s+)*(?:shell history|personal files|credentials|passwords|api keys|secret keys|raw secrets)\b/gi,
    'The developer or data owner handles private resources. TERN keeps raw credentials, personal files and shell history outside the session.',
  ],
};

// These phrases are warning signals. A match never grants permission or describes all effects.
export function classifyEffect(text) {
  if (typeof text !== 'string') return undefined;
  for (const [kind, [pattern]] of Object.entries(exclusions)) {
    for (const match of text.matchAll(pattern)) {
      const prefix = text.slice(0, match.index);
      if (!/\b(?:do not|don't|never|not to|without|avoid|document|explain|describe|investigate|diagnose|inspect|review|fix)\s+(?:(?:actually|ever|run|running|how to)\s+)?[`'"]?$/i.test(prefix)) return kind;
    }
  }
  return undefined;
}

export function judgeEffect(kind) {
  if (local.has(kind)) {
    return { status: 'allowed', message: 'The reported effect fits the local V1 scope. Execution stays on hold until the check effects are verified.' };
  }
  if (typeof kind === 'string' && Object.hasOwn(exclusions, kind)) {
    return { status: 'refused', message: 'Refused. ' + exclusions[kind][1] };
  }
  return { status: 'unknown', message: 'Unknown effects. Identify the affected resources and effects before proceeding.' };
}
