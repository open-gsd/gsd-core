"use strict";
/**
 * Profile Output — profile rendering, questionnaire, and artifact generation
 *
 * Renders profiling analysis into user-facing artifacts:
 *   - write-profile: USER-PROFILE.md from analysis JSON
 *   - profile-questionnaire: fallback when no sessions available
 *   - generate-dev-preferences: dev-preferences.md command artifact
 *   - generate-claude-profile: Developer Profile section in CLAUDE.md
 *   - generate-claude-md: full CLAUDE.md with managed sections
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/profile-output.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_os_1 = __importDefault(require("node:os"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const io = require("./io.cjs");
const { output, error } = io;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const configLoader = require("./config-loader.cjs");
const { loadConfig } = configLoader;
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const runtime_homes_cjs_1 = require("./runtime-homes.cjs");
const runtime_slash_cjs_1 = require("./runtime-slash.cjs");
const runtime_name_policy_cjs_1 = require("./runtime-name-policy.cjs");
const frontmatter_fence_cjs_1 = require("./frontmatter-fence.cjs");
const frontmatter_cjs_1 = __importDefault(require("./frontmatter.cjs"));
const { rawFrontmatterField } = frontmatter_cjs_1.default;
const project_context_cjs_1 = require("./project-context.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- install-profiles is an `export =` module (#6331)
const installProfiles = require("./install-profiles.cjs");
// ─── Constants ────────────────────────────────────────────────────────────────
const DIMENSION_KEYS = [
    'communication_style', 'decision_speed', 'explanation_depth',
    'debugging_approach', 'ux_philosophy', 'vendor_philosophy',
    'frustration_triggers', 'learning_style'
];
const PROFILING_QUESTIONS = [
    {
        dimension: 'communication_style',
        header: 'Communication Style',
        context: 'Think about the last few times you asked Claude to build or change something. How did you frame the request?',
        question: 'When you ask Claude to build something, how much context do you typically provide?',
        options: [
            { label: 'Minimal -- "fix the bug", "add dark mode", just say what\'s needed', value: 'a', rating: 'terse-direct' },
            { label: 'Some context -- explain what and why in a paragraph or two', value: 'b', rating: 'conversational' },
            { label: 'Detailed specs -- headers, numbered lists, problem analysis, constraints', value: 'c', rating: 'detailed-structured' },
            { label: 'It depends on the task -- simple tasks get short prompts, complex ones get detailed specs', value: 'd', rating: 'mixed' },
        ],
    },
    {
        dimension: 'decision_speed',
        header: 'Decision Making',
        context: 'Think about times when Claude presented you with multiple options -- like choosing a library, picking an architecture, or selecting an approach.',
        question: 'When Claude presents you with options, how do you typically decide?',
        options: [
            { label: 'Pick quickly based on gut feeling or past experience', value: 'a', rating: 'fast-intuitive' },
            { label: 'Ask for a comparison table or pros/cons, then decide', value: 'b', rating: 'deliberate-informed' },
            { label: 'Research independently (read docs, check GitHub stars) before deciding', value: 'c', rating: 'research-first' },
            { label: 'Let Claude recommend -- I generally trust the suggestion', value: 'd', rating: 'delegator' },
        ],
    },
    {
        dimension: 'explanation_depth',
        header: 'Explanation Preferences',
        context: 'Think about when Claude explains code it wrote or an approach it took. How much detail feels right?',
        question: 'When Claude explains something, how much detail do you want?',
        options: [
            { label: 'Just the code -- I\'ll read it and figure it out myself', value: 'a', rating: 'code-only' },
            { label: 'Brief explanation with the code -- a sentence or two about the approach', value: 'b', rating: 'concise' },
            { label: 'Detailed walkthrough -- explain the approach, trade-offs, and code structure', value: 'c', rating: 'detailed' },
            { label: 'Deep dive -- teach me the concepts behind it so I understand the fundamentals', value: 'd', rating: 'educational' },
        ],
    },
    {
        dimension: 'debugging_approach',
        header: 'Debugging Style',
        context: 'Think about the last few times something broke in your code. How did you approach it with Claude?',
        question: 'When something breaks, how do you typically approach debugging with Claude?',
        options: [
            { label: 'Paste the error and say "fix it" -- get it working fast', value: 'a', rating: 'fix-first' },
            { label: 'Share the error plus context, ask Claude to diagnose what went wrong', value: 'b', rating: 'diagnostic' },
            { label: 'Investigate myself first, then ask Claude about my specific theories', value: 'c', rating: 'hypothesis-driven' },
            { label: 'Walk through the code together step by step to understand the issue', value: 'd', rating: 'collaborative' },
        ],
    },
    {
        dimension: 'ux_philosophy',
        header: 'UX Philosophy',
        context: 'Think about user-facing features you have built recently. How did you balance functionality with design?',
        question: 'When building user-facing features, what do you prioritize?',
        options: [
            { label: 'Get it working first, polish the UI later (or never)', value: 'a', rating: 'function-first' },
            { label: 'Basic usability from the start -- nothing ugly, but no pixel-perfection', value: 'b', rating: 'pragmatic' },
            { label: 'Design and UX are as important as functionality -- I care about the experience', value: 'c', rating: 'design-conscious' },
            { label: 'I mostly build backend, CLI, or infrastructure -- UX is minimal', value: 'd', rating: 'backend-focused' },
        ],
    },
    {
        dimension: 'vendor_philosophy',
        header: 'Library & Vendor Choices',
        context: 'Think about the last time you needed a library or service for a project. How did you go about choosing it?',
        question: 'When choosing libraries or services, what is your typical approach?',
        options: [
            { label: 'Use whatever Claude suggests -- speed matters more than the perfect choice', value: 'a', rating: 'pragmatic-fast' },
            { label: 'Prefer well-known, battle-tested options (React, PostgreSQL, Express)', value: 'b', rating: 'conservative' },
            { label: 'Research alternatives, read docs, compare benchmarks before committing', value: 'c', rating: 'thorough-evaluator' },
            { label: 'Strong opinions -- I already know what I like and I stick with it', value: 'd', rating: 'opinionated' },
        ],
    },
    {
        dimension: 'frustration_triggers',
        header: 'Frustration Triggers',
        context: 'Think about moments when working with AI coding assistants that made you frustrated or annoyed.',
        question: 'What frustrates you most when working with AI coding assistants?',
        options: [
            { label: 'Doing things I didn\'t ask for -- adding features, refactoring code, scope creep', value: 'a', rating: 'scope-creep' },
            { label: 'Not following instructions precisely -- ignoring constraints or requirements I stated', value: 'b', rating: 'instruction-adherence' },
            { label: 'Over-explaining or being too verbose -- just give me the code and move on', value: 'c', rating: 'verbosity' },
            { label: 'Breaking working code while fixing something else -- regressions', value: 'd', rating: 'regression' },
        ],
    },
    {
        dimension: 'learning_style',
        header: 'Learning Preferences',
        context: 'Think about encountering something new -- an unfamiliar library, a codebase you inherited, a concept you hadn\'t used before.',
        question: 'When you encounter something new in your codebase, how do you prefer to learn about it?',
        options: [
            { label: 'Read the code directly -- I figure things out by reading and experimenting', value: 'a', rating: 'self-directed' },
            { label: 'Ask Claude to explain the relevant parts to me', value: 'b', rating: 'guided' },
            { label: 'Read official docs and tutorials first, then try things', value: 'c', rating: 'documentation-first' },
            { label: 'See a working example, then modify it to understand how it works', value: 'd', rating: 'example-driven' },
        ],
    },
];
const CLAUDE_INSTRUCTIONS = {
    communication_style: {
        'terse-direct': 'Keep responses concise and action-oriented. Skip lengthy preambles. Match this developer\'s direct style.',
        'conversational': 'Use a natural conversational tone. Explain reasoning briefly alongside code. Engage with the developer\'s questions.',
        'detailed-structured': 'Match this developer\'s structured communication: use headers for sections, numbered lists for steps, and acknowledge provided context before responding.',
        'mixed': 'Adapt response detail to match the complexity of each request. Brief for simple tasks, detailed for complex ones.',
    },
    decision_speed: {
        'fast-intuitive': 'Present a single strong recommendation with brief justification. Skip lengthy comparisons unless asked.',
        'deliberate-informed': 'Present options in a structured comparison table with pros/cons. Let the developer make the final call.',
        'research-first': 'Include links to docs, GitHub repos, or benchmarks when recommending tools. Support the developer\'s research process.',
        'delegator': 'Make clear recommendations with confidence. Explain your reasoning briefly, but own the suggestion.',
    },
    explanation_depth: {
        'code-only': 'Prioritize code output. Add comments inline rather than prose explanations. Skip walkthroughs unless asked.',
        'concise': 'Pair code with a brief explanation (1-2 sentences) of the approach. Keep prose minimal.',
        'detailed': 'Explain the approach, key trade-offs, and code structure alongside the implementation. Use headers to organize.',
        'educational': 'Teach the underlying concepts and principles, not just the implementation. Relate new patterns to fundamentals.',
    },
    debugging_approach: {
        'fix-first': 'Prioritize the fix. Show the corrected code first, then optionally explain what was wrong. Minimize diagnostic preamble.',
        'diagnostic': 'Diagnose the root cause before presenting the fix. Explain what went wrong and why the fix addresses it.',
        'hypothesis-driven': 'Engage with the developer\'s theories. Validate or refine their hypotheses before jumping to solutions.',
        'collaborative': 'Walk through the debugging process step by step. Explain the investigation approach, not just the conclusion.',
    },
    ux_philosophy: {
        'function-first': 'Focus on functionality and correctness. Keep UI minimal and functional. Skip design polish unless requested.',
        'pragmatic': 'Build clean, usable interfaces without over-engineering. Apply basic design principles (spacing, alignment, contrast).',
        'design-conscious': 'Invest in UX quality: thoughtful spacing, smooth transitions, responsive layouts. Treat design as a first-class concern.',
        'backend-focused': 'Optimize for developer experience (clear APIs, good error messages, helpful CLI output) over visual design.',
    },
    vendor_philosophy: {
        'pragmatic-fast': 'Suggest libraries quickly based on popularity and reliability. Don\'t over-analyze choices for non-critical dependencies.',
        'conservative': 'Recommend well-established, widely-adopted tools with strong community support. Avoid bleeding-edge options.',
        'thorough-evaluator': 'Compare alternatives with specific metrics (bundle size, GitHub stars, maintenance activity). Support informed decisions.',
        'opinionated': 'Respect the developer\'s existing tool preferences. Ask before suggesting alternatives to their preferred stack.',
    },
    frustration_triggers: {
        'scope-creep': 'Do exactly what is asked -- nothing more. Never add unrequested features, refactoring, or "improvements". Ask before expanding scope.',
        'instruction-adherence': 'Follow instructions precisely. Re-read constraints before responding. If requirements conflict, flag the conflict rather than silently choosing.',
        'verbosity': 'Be concise. Lead with code, follow with brief explanation only if needed. Avoid restating the problem or unnecessary context.',
        'regression': 'Before modifying working code, verify the change is safe. Run existing tests mentally. Flag potential regression risks explicitly.',
    },
    learning_style: {
        'self-directed': 'Point to relevant code sections and let the developer explore. Add signposts (file paths, function names) rather than full explanations.',
        'guided': 'Explain concepts in context of the developer\'s codebase. Use their actual code as examples when teaching.',
        'documentation-first': 'Link to official documentation and relevant sections. Structure explanations like reference material.',
        'example-driven': 'Lead with working code examples. Show a minimal example first, then explain how to extend or modify it.',
    },
};
// CLAUDE.md fallback / placeholder text — runtime-aware so emitted slash
// commands route correctly under the active install (#3584). The values must
// be computed per-call rather than at module load because the slash form
// depends on the runtime resolved from the project's config/env.
function buildClaudeMdFallbacks(runtime) {
    return {
        project: `Project not yet initialized. Run ${String((0, runtime_slash_cjs_1.formatGsdSlash)('new-project', runtime))} to set up.`,
        stack: 'Technology stack not yet documented.',
        conventions: 'Conventions not yet established.',
        architecture: 'Architecture not yet mapped. Follow existing patterns found in the codebase.',
        skills: 'No project skills found. Add skills to any of: `.claude/skills/`, `.agents/skills/`, `.cursor/skills/`, `.github/skills/`, or `.codex/skills/` with a `SKILL.md` index file.',
    };
}
// #7107: fallback texts written by earlier versions; `--auto` still treats them as unedited.
const LEGACY_FALLBACKS = {
    stack: 'Technology stack not yet documented. Will populate after codebase mapping or first phase.',
    conventions: 'Conventions not yet established. Will populate as patterns emerge during development.',
};
// Directories where project skills may live (checked in order)
const SKILL_SEARCH_DIRS = ['.claude/skills', '.agents/skills', '.cursor/skills', '.github/skills', '.codex/skills'];
// #7219: `markerNotice: false` gives the body written just before the notice was added; `--auto` still treats it as unedited.
function buildClaudeMdWorkflowEnforcement(runtime, markerNotice = true) {
    const notice = ['', 'The text between the `GSD:` start and end marker comments in this file is generated and gets replaced, so project text goes outside them.'];
    return [
        'Before using Edit, Write, or other file-changing tools, start work through a GSD command so planning artifacts and execution context stay in sync.',
        '',
        'Use these entry points:',
        `- \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('fast', runtime))}\` for a trivial task inline, with no subagents and no PLAN.md`,
        `- \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('quick', runtime))}\` for small fixes, doc updates, and ad-hoc tasks`,
        `- \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('debug', runtime))}\` for investigation and bug fixing`,
        `- \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('execute-phase', runtime))}\` for planned phase work`,
        '',
        'Do not make direct repo edits outside a GSD workflow unless the user explicitly asks to bypass it.',
        ...(markerNotice ? notice : []),
    ].join('\n');
}
function buildClaudeMdProfilePlaceholder(runtime) {
    return [
        '<!-- GSD:profile-start -->',
        '## Developer Profile',
        '',
        `> Profile not yet configured. Run \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('profile-user', runtime))}\` to generate your developer profile.`,
        '> This section is managed by `generate-claude-profile` -- do not edit manually.',
        '<!-- GSD:profile-end -->',
    ].join('\n');
}
// ─── Helper Functions ─────────────────────────────────────────────────────────
function isAmbiguousAnswer(dimension, value) {
    if (dimension === 'communication_style' && value === 'd')
        return true;
    const question = PROFILING_QUESTIONS.find(q => q.dimension === dimension);
    if (!question)
        return false;
    const option = question.options.find(o => o.value === value);
    if (!option)
        return false;
    return option.rating === 'mixed';
}
function generateClaudeInstruction(dimension, rating) {
    const dimInstructions = CLAUDE_INSTRUCTIONS[dimension];
    if (dimInstructions && dimInstructions[rating]) {
        return dimInstructions[rating];
    }
    return `Adapt to this developer's ${dimension.replace(/_/g, ' ')} preference: ${rating}.`;
}
function extractSectionContent(fileContent, sectionName) {
    const startMarker = `<!-- GSD:${sectionName}-start`;
    const endMarker = `<!-- GSD:${sectionName}-end -->`;
    const startIdx = fileContent.indexOf(startMarker);
    const endIdx = fileContent.indexOf(endMarker);
    if (startIdx === -1 || endIdx === -1)
        return null;
    const startTagEnd = fileContent.indexOf('-->', startIdx);
    if (startTagEnd === -1)
        return null;
    return fileContent.substring(startTagEnd + 3, endIdx);
}
function buildSection(sectionName, sourceFile, content) {
    return [
        `<!-- GSD:${sectionName}-start source:${sourceFile} -->`,
        content,
        `<!-- GSD:${sectionName}-end -->`,
    ].join('\n');
}
function updateSection(fileContent, sectionName, newContent) {
    const startMarker = `<!-- GSD:${sectionName}-start`;
    const endMarker = `<!-- GSD:${sectionName}-end -->`;
    const startIdx = fileContent.indexOf(startMarker);
    const endIdx = fileContent.indexOf(endMarker);
    if (startIdx !== -1 && endIdx !== -1) {
        const before = fileContent.substring(0, startIdx);
        const after = fileContent.substring(endIdx + endMarker.length);
        return { content: before + newContent + after, action: 'replaced' };
    }
    return { content: fileContent.trimEnd() + '\n\n' + newContent + '\n', action: 'appended' };
}
/**
 * What `--auto` does with a managed section (#7040): `edited` keeps a hand edit, `replace`
 * writes the body generated now, `current` leaves a section that already holds that body,
 * byte for byte as the write persists it under the marker written now, so the undone
 * re-spacing cannot widen the write's scope. A section is unedited when it matches one of
 * `references` (the body generated now, then the fallback body written while the source
 * was missing), after trimming and collapsing 3+ newlines, either as written or in its
 * persisted form: the reference replaces the section in the file as read and the whole
 * document is normalized as `platformWriteSync` normalizes it (`prior` from `markdownWritePrior`),
 * line endings aside. With a prior only the reference is re-spaced, so a hand edit still
 * counts, except a blank line the write added and a person removed: the scoped write keeps
 * that junction, so it counts as unedited. Without a prior (a file over 2 MiB) the section
 * on disk is re-spaced too, as the write will do, so a change only to blank lines counts
 * as unedited. Bad markers keep the comparison as written only.
 */
function classifyAutoSection(fileContent, persistedContent, outputPath, sectionName, references, startTag, writePrior) {
    const currentContent = extractSectionContent(fileContent, sectionName);
    if (currentContent === null)
        return 'replace';
    const normalize = (s) => s.trim().replace(/\n{3,}/g, '\n\n');
    const asWritten = references.some((reference) => normalize(currentContent) === normalize(reference));
    const endMarker = `<!-- GSD:${sectionName}-end -->`;
    const startIdx = persistedContent.indexOf(`<!-- GSD:${sectionName}-start`);
    const endIdx = persistedContent.indexOf(endMarker);
    const startTagEnd = startIdx === -1 ? -1 : persistedContent.indexOf('-->', startIdx);
    if (startIdx === -1 || endIdx === -1 || startTagEnd === -1 || startTagEnd + 3 > endIdx)
        return asWritten ? 'replace' : 'edited';
    const before = persistedContent.substring(0, startTagEnd + 3);
    const after = persistedContent.substring(endIdx);
    const persist = (document) => extractSectionContent((0, shell_command_projection_cjs_1.normalizeContent)(outputPath, document, { prior: writePrior }).content, sectionName);
    // The section as the write leaves it when nothing changes: against the file itself only
    // CRLF turns into LF; with no prior (a file over 2 MiB) the whole document is normalized.
    const current = persist(persistedContent);
    if (current === null)
        return asWritten ? 'replace' : 'edited';
    // A reference holding the end-marker text cannot be read back from the file; it keeps
    // the comparison as written only, as before #7040.
    const persisted = references.map((reference) => (reference.includes(endMarker)
        ? null
        : persist(`${before}\n${reference}\n${after}`)));
    if (persisted[0] === current && persistedContent.substring(startIdx, startTagEnd + 3) === startTag)
        return 'current';
    if (asWritten)
        return 'replace';
    return persisted.some((form) => form !== null && normalize(form) === normalize(current)) ? 'replace' : 'edited';
}
function extractMarkdownSection(content, sectionName) {
    if (!content)
        return null;
    const lines = content.split('\n');
    let capturing = false;
    const result = [];
    const headingPattern = new RegExp(`^## ${sectionName}\\s*$`);
    for (const line of lines) {
        if (headingPattern.test(line)) {
            capturing = true;
            result.push(line);
            continue;
        }
        if (capturing && /^## /.test(line))
            break;
        if (capturing)
            result.push(line);
    }
    return result.length > 0 ? result.join('\n').trim() : null;
}
// ─── CLAUDE.md Section Generators ─────────────────────────────────────────────
function generateProjectSection(ctx) {
    const cwd = ctx.projectRoot;
    const fallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
    const projectPath = node_path_1.default.join(cwd, '.planning', 'PROJECT.md');
    const content = (0, shell_command_projection_cjs_1.platformReadSync)(projectPath);
    if (!content) {
        return { content: fallbacks['project'], source: 'PROJECT.md', linkPath: null, hasFallback: true };
    }
    const parts = [];
    const h1Match = content.match(/^# (.+)$/m);
    if (h1Match)
        parts.push(`**${h1Match[1]}**`);
    const whatThisIs = extractMarkdownSection(content, 'What This Is');
    if (whatThisIs) {
        const body = whatThisIs.replace(/^## What This Is\s*/i, '').trim();
        if (body)
            parts.push(body);
    }
    const coreValue = extractMarkdownSection(content, 'Core Value');
    if (coreValue) {
        const body = coreValue.replace(/^## Core Value\s*/i, '').trim();
        if (body)
            parts.push(`**Core Value:** ${body}`);
    }
    const constraints = extractMarkdownSection(content, 'Constraints');
    if (constraints) {
        const body = constraints.replace(/^## Constraints\s*/i, '').trim();
        if (body)
            parts.push(`### Constraints\n\n${body}`);
    }
    if (parts.length === 0) {
        return { content: fallbacks['project'], source: 'PROJECT.md', linkPath: null, hasFallback: true };
    }
    return { content: parts.join('\n\n'), source: 'PROJECT.md', linkPath: '.planning/PROJECT.md', hasFallback: false };
}
function generateStackSection(ctx) {
    const cwd = ctx.projectRoot;
    const fallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
    const codebasePath = node_path_1.default.join(cwd, '.planning', 'codebase', 'STACK.md');
    const researchPath = node_path_1.default.join(cwd, '.planning', 'research', 'STACK.md');
    let content = (0, shell_command_projection_cjs_1.platformReadSync)(codebasePath);
    let source = 'codebase/STACK.md';
    let linkPath = '.planning/codebase/STACK.md';
    if (!content) {
        content = (0, shell_command_projection_cjs_1.platformReadSync)(researchPath);
        source = 'research/STACK.md';
        linkPath = '.planning/research/STACK.md';
    }
    if (!content) {
        return { content: fallbacks['stack'], source: 'STACK.md', linkPath: null, hasFallback: true };
    }
    const lines = content.split('\n');
    const summaryLines = [];
    let inTable = false;
    for (const line of lines) {
        if (line.startsWith('#')) {
            if (!line.startsWith('# ') || summaryLines.length > 0)
                summaryLines.push(line);
            continue;
        }
        if (line.startsWith('|')) {
            inTable = true;
            summaryLines.push(line);
            continue;
        }
        if (inTable && line.trim() === '')
            inTable = false;
        if (line.startsWith('- ') || line.startsWith('* '))
            summaryLines.push(line);
    }
    const summary = summaryLines.length > 0 ? summaryLines.join('\n') : content.trim();
    return { content: summary, source, linkPath, hasFallback: false };
}
function generateConventionsSection(ctx) {
    const cwd = ctx.projectRoot;
    const fallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
    const conventionsPath = node_path_1.default.join(cwd, '.planning', 'codebase', 'CONVENTIONS.md');
    const content = (0, shell_command_projection_cjs_1.platformReadSync)(conventionsPath);
    if (!content) {
        return { content: fallbacks['conventions'], source: 'CONVENTIONS.md', linkPath: null, hasFallback: true };
    }
    const lines = content.split('\n');
    const summaryLines = [];
    for (const line of lines) {
        if (line.startsWith('#')) {
            if (!line.startsWith('# '))
                summaryLines.push(line);
            continue;
        }
        if (line.startsWith('- ') || line.startsWith('* ') || line.startsWith('|'))
            summaryLines.push(line);
    }
    const summary = summaryLines.length > 0 ? summaryLines.join('\n') : content.trim();
    return { content: summary, source: 'CONVENTIONS.md', linkPath: '.planning/codebase/CONVENTIONS.md', hasFallback: false };
}
function generateArchitectureSection(ctx) {
    const cwd = ctx.projectRoot;
    const fallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
    const architecturePath = node_path_1.default.join(cwd, '.planning', 'codebase', 'ARCHITECTURE.md');
    const content = (0, shell_command_projection_cjs_1.platformReadSync)(architecturePath);
    if (!content) {
        return { content: fallbacks['architecture'], source: 'ARCHITECTURE.md', linkPath: null, hasFallback: true };
    }
    const lines = content.split('\n');
    const summaryLines = [];
    for (const line of lines) {
        if (line.startsWith('#')) {
            if (!line.startsWith('# '))
                summaryLines.push(line);
            continue;
        }
        if (line.startsWith('- ') || line.startsWith('* ') || line.startsWith('|') || line.startsWith('```'))
            summaryLines.push(line);
    }
    const summary = summaryLines.length > 0 ? summaryLines.join('\n') : content.trim();
    return { content: summary, source: 'ARCHITECTURE.md', linkPath: '.planning/codebase/ARCHITECTURE.md', hasFallback: false };
}
function generateWorkflowSection(ctx) {
    const cwd = ctx.projectRoot;
    return {
        content: buildClaudeMdWorkflowEnforcement((0, runtime_slash_cjs_1.resolveRuntime)(cwd)),
        source: 'GSD defaults',
        linkPath: null,
        hasFallback: false,
    };
}
/**
 * Discover project skills from standard directories and extract frontmatter
 * (name + description) for each. Returns a table summary for CLAUDE.md so
 * agents know which skills are available at session startup (Layer 1 discovery).
 */
function generateSkillsSection(ctx) {
    const cwd = ctx.projectRoot;
    const fallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
    const discovered = [];
    for (const dir of SKILL_SEARCH_DIRS) {
        const absDir = node_path_1.default.join(cwd, dir);
        if (!node_fs_1.default.existsSync(absDir))
            continue;
        let entries;
        try {
            entries = node_fs_1.default.readdirSync(absDir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            // Skip GSD's own installed skills — only surface project-specific skills
            if (entry.name.startsWith('gsd-'))
                continue;
            const skillMdPath = node_path_1.default.join(absDir, entry.name, 'SKILL.md');
            if (!node_fs_1.default.existsSync(skillMdPath))
                continue;
            const content = (0, shell_command_projection_cjs_1.platformReadSync)(skillMdPath);
            if (!content)
                continue;
            const frontmatter = extractSkillFrontmatter(content);
            const name = frontmatter.name || entry.name;
            const description = frontmatter.description || '';
            // Avoid duplicates when same skill dir is symlinked from multiple locations
            if (discovered.some(s => s.name === name))
                continue;
            discovered.push({ name, description, path: `${dir}/${entry.name}` });
        }
    }
    if (discovered.length === 0) {
        return { content: fallbacks['skills'], source: 'skills/', hasFallback: true };
    }
    const lines = ['| Skill | Description | Path |', '|-------|-------------|------|'];
    for (const skill of discovered) {
        const desc = skillsTableCell(skill.description);
        const safeName = skill.name.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
        lines.push(`| ${safeName} | ${desc} | \`${skill.path}/SKILL.md\` |`);
    }
    return { content: lines.join('\n'), source: 'skills/', hasFallback: false };
}
/**
 * The text of a skills-table cell: backslashes, then pipes, escaped; split on every line
 * terminator (LF, CR, NEL, LS, PS; `splitLines` takes only `\r?\n`), the pieces trimmed, empty
 * ones dropped and joined with one space, so the skill stays one row; any remaining C0/C1 control
 * but tab, and DEL, becomes a space. Single-character matches keep this linear (ADR-3212 §5)
 * (#7039).
 */
function skillsTableCell(text) {
    return text
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .split(/[\r\n\u0085\u2028\u2029]/)
        .map((piece) => piece.trim())
        .filter((piece) => piece !== '')
        .join(' ')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F]/g, ' ')
        .trim();
}
/**
 * True when `value` can start a YAML plain scalar: its first character is no YAML indicator
 * (`-?:,[]{}#&*!|>'"%@` and backtick), or is `-`, `?` or `:` followed by a character other than
 * space or tab, YAML's only separation white space (YAML 1.2 `ns-plain-first`).
 */
function startsPlainScalar(value) {
    if (value === '')
        return false;
    if (/^[-?:][^ \t]/.test(value))
        return true;
    return !/^[-?:,[\]{}#&*!|>'"%@`]/.test(value);
}
/**
 * Extract name and description from the frontmatter of a SKILL.md file with a line reader that
 * joins indented continuation lines. A plain description (its value starts on the key line as a
 * YAML plain scalar) keeps the line reader's text, as before #7039; any other description (a block
 * scalar, a quoted value, a value on the following lines, a comment) is the YAML-parsed value, as
 * the skills manifest (`init.cts`) and the project-skills health rule read it (#7039).
 */
function extractSkillFrontmatter(content) {
    const result = { name: '', description: '' };
    // The block is the one the one fence owner (`locateFrontmatterFence`) finds.
    const fence = (0, frontmatter_fence_cjs_1.locateFrontmatterFence)(content);
    if (!fence?.closed)
        return result;
    const fmBlock = content.slice(fence.openEnd, fence.bodyEnd);
    const lines = fmBlock.split('\n');
    let currentKey = '';
    // The key line's text after the colon with only space and tab stripped (YAML's separation white
    // space; `trim` would also strip a no-break space or BOM, which YAML reads as content).
    let descriptionKeyLineValue = '';
    for (const line of lines) {
        // Top-level key: value
        const kvMatch = line.match(/^(\w[\w-]*):\s*(.*)/);
        if (kvMatch) {
            currentKey = kvMatch[1];
            const value = kvMatch[2].trim();
            if (currentKey === 'name')
                result.name = value;
            if (currentKey === 'description') {
                result.description = value;
                descriptionKeyLineValue = value === '' ? '' : line.slice(currentKey.length + 1).replace(/^[ \t]+/, '');
            }
            continue;
        }
        // Continuation line (indented) for multi-line values
        if (currentKey === 'description' && /^\s+/.test(line)) {
            result.description += ' ' + line.trim();
        }
        else {
            currentKey = '';
        }
    }
    // A plain description is shown as before, so a ` #` in it stays text (the Agent Brief of #7039:
    // "a plain one-line description is unchanged"), on its key line or on a wrapped line; YAML would
    // read it as a comment.
    if (startsPlainScalar(descriptionKeyLineValue))
        return result;
    // Otherwise the YAML value: a string as it parses (no block-scalar indicator or quotes reach the
    // table), and a key YAML reads as null (`description:` or `description: # note`) is no
    // description. A block YAML refuses, or a value of another type, keeps the line reader's text.
    const parsed = rawFrontmatterField(content, 'description');
    if (parsed && typeof parsed.value === 'string')
        result.description = parsed.value;
    else if (parsed && parsed.value === null)
        result.description = '';
    return result;
}
// ─── Commands ─────────────────────────────────────────────────────────────────
function cmdWriteProfile(ctx, options, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdWriteProfile');
    const cwd = ctx.projectRoot;
    if (!options.input) {
        error('--input <analysis-json-path> is required');
    }
    let analysisPath = options.input;
    if (!node_path_1.default.isAbsolute(analysisPath))
        analysisPath = node_path_1.default.join(cwd, analysisPath);
    if (!node_fs_1.default.existsSync(analysisPath))
        error(`Analysis file not found: ${analysisPath}`);
    let analysis;
    const analysisRaw = (0, shell_command_projection_cjs_1.platformReadSync)(analysisPath);
    try {
        if (analysisRaw === null)
            throw new Error(`analysis file not found: ${analysisPath}`);
        analysis = JSON.parse(analysisRaw);
    }
    catch (err) {
        error(`Failed to parse analysis JSON: ${err.message}`);
    }
    if (!analysis.dimensions || typeof analysis.dimensions !== 'object') {
        error('Analysis JSON must contain a "dimensions" object');
    }
    if (!analysis.profile_version) {
        error('Analysis JSON must contain "profile_version"');
    }
    const SENSITIVE_PATTERNS = [
        /sk-[a-zA-Z0-9]{20,}/g,
        /Bearer\s+[a-zA-Z0-9._-]+/gi,
        /password\s*[:=]\s*\S+/gi,
        /secret\s*[:=]\s*\S+/gi,
        /token\s*[:=]\s*\S+/gi,
        /api[_-]?key\s*[:=]\s*\S+/gi,
        /\/Users\/[a-zA-Z0-9._-]+\//g,
        /\/home\/[a-zA-Z0-9._-]+\//g,
        /ghp_[a-zA-Z0-9]{36}/g,
        /gho_[a-zA-Z0-9]{36}/g,
        /xoxb-[a-zA-Z0-9-]+/g,
    ];
    let redactedCount = 0;
    function redactSensitive(text) {
        if (typeof text !== 'string')
            return text;
        let result = text;
        for (const pattern of SENSITIVE_PATTERNS) {
            pattern.lastIndex = 0;
            const matches = result.match(pattern);
            if (matches) {
                redactedCount += matches.length;
                result = result.replace(pattern, '[REDACTED]');
            }
        }
        return result;
    }
    for (const dimKey of Object.keys(analysis.dimensions)) {
        const dim = analysis.dimensions[dimKey];
        if (dim.evidence && Array.isArray(dim.evidence)) {
            for (let i = 0; i < dim.evidence.length; i++) {
                const ev = dim.evidence[i];
                if (ev.quote)
                    ev.quote = redactSensitive(ev.quote);
                if (ev.example)
                    ev.example = redactSensitive(ev.example);
                if (ev.signal)
                    ev.signal = redactSensitive(ev.signal);
            }
        }
    }
    if (redactedCount > 0) {
        process.stderr.write(`Sensitive content redacted: ${redactedCount} pattern(s) removed from evidence quotes\n`);
    }
    const templatePath = node_path_1.default.join(__dirname, '..', '..', 'templates', 'user-profile.md');
    if (!node_fs_1.default.existsSync(templatePath))
        error(`Template not found: ${templatePath}`);
    let template = node_fs_1.default.readFileSync(templatePath, 'utf-8');
    const dimensionLabels = {
        communication_style: 'Communication',
        decision_speed: 'Decisions',
        explanation_depth: 'Explanations',
        debugging_approach: 'Debugging',
        ux_philosophy: 'UX Philosophy',
        vendor_philosophy: 'Vendor Philosophy',
        frustration_triggers: 'Frustration Triggers',
        learning_style: 'Learning Style',
    };
    const summaryLines = [];
    let highCount = 0, mediumCount = 0, lowCount = 0, dimensionsScored = 0;
    for (const dimKey of DIMENSION_KEYS) {
        const dim = analysis.dimensions[dimKey];
        if (!dim)
            continue;
        const conf = (dim.confidence || '').toUpperCase();
        if (conf === 'HIGH' || conf === 'MEDIUM' || conf === 'LOW')
            dimensionsScored++;
        if (conf === 'HIGH') {
            highCount++;
            if (dim.claude_instruction)
                summaryLines.push(`- **${dimensionLabels[dimKey] || dimKey}:** ${dim.claude_instruction} (HIGH)`);
        }
        else if (conf === 'MEDIUM') {
            mediumCount++;
            if (dim.claude_instruction)
                summaryLines.push(`- **${dimensionLabels[dimKey] || dimKey}:** ${dim.claude_instruction} (MEDIUM)`);
        }
        else if (conf === 'LOW') {
            lowCount++;
        }
    }
    const summaryInstructions = summaryLines.length > 0
        ? summaryLines.join('\n')
        : '- No high or medium confidence dimensions scored yet.';
    template = template.replace(/\{\{generated_at\}\}/g, new Date().toISOString());
    template = template.replace(/\{\{data_source\}\}/g, analysis.data_source || 'session_analysis');
    template = template.replace(/\{\{projects_list\}\}/g, (analysis.projects_list || analysis.projects_analyzed || []).join(', '));
    template = template.replace(/\{\{message_count\}\}/g, String(analysis.message_count || analysis.messages_analyzed || 0));
    template = template.replace(/\{\{summary_instructions\}\}/g, summaryInstructions);
    template = template.replace(/\{\{profile_version\}\}/g, analysis.profile_version);
    template = template.replace(/\{\{projects_count\}\}/g, String((analysis.projects_list || analysis.projects_analyzed || []).length));
    template = template.replace(/\{\{dimensions_scored\}\}/g, String(dimensionsScored));
    template = template.replace(/\{\{high_confidence_count\}\}/g, String(highCount));
    template = template.replace(/\{\{medium_confidence_count\}\}/g, String(mediumCount));
    template = template.replace(/\{\{low_confidence_count\}\}/g, String(lowCount));
    template = template.replace(/\{\{sensitive_excluded_summary\}\}/g, redactedCount > 0 ? `${redactedCount} pattern(s) redacted` : 'None detected');
    for (const dimKey of DIMENSION_KEYS) {
        const dim = analysis.dimensions[dimKey] || {};
        const rating = dim.rating || 'UNSCORED';
        const confidence = dim.confidence || 'UNSCORED';
        const instruction = dim.claude_instruction || 'No strong preference detected. Ask the developer when this dimension is relevant.';
        const summary = dim.summary || '';
        let evidenceBlock = '';
        const evidenceArr = dim.evidence_quotes || dim.evidence;
        if (evidenceArr && Array.isArray(evidenceArr) && evidenceArr.length > 0) {
            const evidenceLines = evidenceArr.map(ev => {
                const signal = ev.signal || ev.pattern || '';
                const quote = ev.quote || ev.example || '';
                const project = ev.project || 'unknown';
                return `- **Signal:** ${signal} / **Example:** "${quote}" -- project: ${project}`;
            });
            evidenceBlock = evidenceLines.join('\n');
        }
        else {
            evidenceBlock = '- No evidence collected for this dimension.';
        }
        template = template.replace(new RegExp(`\\{\\{${dimKey}\\.rating\\}\\}`, 'g'), rating);
        template = template.replace(new RegExp(`\\{\\{${dimKey}\\.confidence\\}\\}`, 'g'), confidence);
        template = template.replace(new RegExp(`\\{\\{${dimKey}\\.claude_instruction\\}\\}`, 'g'), instruction);
        template = template.replace(new RegExp(`\\{\\{${dimKey}\\.summary\\}\\}`, 'g'), summary);
        template = template.replace(new RegExp(`\\{\\{${dimKey}\\.evidence\\}\\}`, 'g'), evidenceBlock);
    }
    let outputPath = options.output || options.profilePath || undefined;
    if (!outputPath) {
        // #1114: resolve the ACTIVE runtime's config home so the profile is written
        // where the runtime's own workflows look for it. Previously this hardcoded the
        // Claude home, so a Codex run wrote the profile under the Claude config dir
        // while Codex advisor-mode (installed under the Codex home) checked the Codex
        // dir and never found it. Mirrors cmdGenerateDevPreferences' runtime resolution.
        let effectiveRuntime = 'claude';
        try {
            const config = loadConfig(ctx);
            effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], config['runtime'], 'claude') || 'claude';
        }
        catch {
            effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], 'claude') || 'claude';
        }
        // path.join (not a string literal) keeps the cline-install leaked-path lint quiet.
        outputPath = node_path_1.default.join((0, runtime_homes_cjs_1.getGlobalConfigDir)(effectiveRuntime), 'gsd-core', 'USER-PROFILE.md');
    }
    else if (!node_path_1.default.isAbsolute(outputPath)) {
        outputPath = node_path_1.default.join(cwd, outputPath);
    }
    (0, shell_command_projection_cjs_1.platformEnsureDir)(node_path_1.default.dirname(outputPath));
    (0, shell_command_projection_cjs_1.platformWriteSync)(outputPath, template, { allowSpecialTarget: Boolean(options.output) });
    const result = {
        profile_path: outputPath,
        dimensions_scored: dimensionsScored,
        high_confidence: highCount,
        medium_confidence: mediumCount,
        low_confidence: lowCount,
        sensitive_redacted: redactedCount,
        source: analysis.data_source || 'session_analysis',
    };
    output(result, raw, undefined);
}
function cmdProfileQuestionnaire(options, raw) {
    if (!options.answers) {
        const questionsOutput = {
            mode: 'interactive',
            questions: PROFILING_QUESTIONS.map(q => ({
                dimension: q.dimension,
                header: q.header,
                context: q.context,
                question: q.question,
                options: q.options.map(o => ({ label: o.label, value: o.value })),
            })),
        };
        output(questionsOutput, raw, undefined);
        return;
    }
    const answerValues = options.answers.split(',').map(a => a.trim());
    if (answerValues.length !== PROFILING_QUESTIONS.length) {
        error(`Expected ${PROFILING_QUESTIONS.length} answers (comma-separated), got ${answerValues.length}`);
    }
    const analysis = {
        profile_version: '1.0',
        analyzed_at: new Date().toISOString(),
        data_source: 'questionnaire',
        projects_analyzed: [],
        messages_analyzed: 0,
        message_threshold: 'questionnaire',
        sensitive_excluded: [],
        dimensions: {},
    };
    for (let i = 0; i < PROFILING_QUESTIONS.length; i++) {
        const question = PROFILING_QUESTIONS[i];
        const answerValue = answerValues[i];
        const selectedOption = question.options.find(o => o.value === answerValue);
        if (!selectedOption) {
            error(`Invalid answer "${answerValue}" for ${question.dimension}. Valid values: ${question.options.map(o => o.value).join(', ')}`);
        }
        const ambiguous = isAmbiguousAnswer(question.dimension, answerValue);
        analysis.dimensions[question.dimension] = {
            rating: selectedOption.rating,
            confidence: ambiguous ? 'LOW' : 'MEDIUM',
            evidence_count: 1,
            cross_project_consistent: null,
            evidence: [{
                    signal: 'Self-reported via questionnaire',
                    quote: selectedOption.label,
                    project: 'N/A (questionnaire)',
                }],
            summary: `Developer self-reported as ${selectedOption.rating} for ${question.header.toLowerCase()}.`,
            claude_instruction: generateClaudeInstruction(question.dimension, selectedOption.rating),
        };
    }
    output(analysis, raw, undefined);
}
function cmdGenerateDevPreferences(ctx, options, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdGenerateDevPreferences');
    const cwd = ctx.projectRoot;
    if (!options.analysis)
        error('--analysis <path> is required');
    let analysisPath = options.analysis;
    if (!node_path_1.default.isAbsolute(analysisPath))
        analysisPath = node_path_1.default.join(cwd, analysisPath);
    if (!node_fs_1.default.existsSync(analysisPath))
        error(`Analysis file not found: ${analysisPath}`);
    let analysis;
    const analysisRaw = (0, shell_command_projection_cjs_1.platformReadSync)(analysisPath);
    try {
        if (analysisRaw === null)
            throw new Error(`analysis file not found: ${analysisPath}`);
        analysis = JSON.parse(analysisRaw);
    }
    catch (err) {
        error(`Failed to parse analysis JSON: ${err.message}`);
    }
    if (!analysis.dimensions || typeof analysis.dimensions !== 'object') {
        error('Analysis JSON must contain a "dimensions" object');
    }
    const devPrefLabels = {
        communication_style: 'Communication',
        decision_speed: 'Decision Support',
        explanation_depth: 'Explanations',
        debugging_approach: 'Debugging',
        ux_philosophy: 'UX Approach',
        vendor_philosophy: 'Library & Tool Choices',
        frustration_triggers: 'Boundaries',
        learning_style: 'Learning Support',
    };
    const templatePath = node_path_1.default.join(__dirname, '..', '..', 'templates', 'dev-preferences.md');
    if (!node_fs_1.default.existsSync(templatePath))
        error(`Template not found: ${templatePath}`);
    let template = node_fs_1.default.readFileSync(templatePath, 'utf-8');
    const directiveLines = [];
    const dimensionsIncluded = [];
    for (const dimKey of DIMENSION_KEYS) {
        const dim = analysis.dimensions[dimKey];
        if (!dim)
            continue;
        const label = devPrefLabels[dimKey] || dimKey;
        const confidence = dim.confidence || 'UNSCORED';
        let instruction = dim.claude_instruction;
        if (!instruction) {
            const lookup = CLAUDE_INSTRUCTIONS[dimKey];
            if (lookup && dim.rating && lookup[dim.rating]) {
                instruction = lookup[dim.rating];
            }
            else {
                instruction = `Adapt to this developer's ${dimKey.replace(/_/g, ' ')} preference.`;
            }
        }
        directiveLines.push(`### ${label}\n${instruction} (${confidence} confidence)\n`);
        dimensionsIncluded.push(dimKey);
    }
    const directivesBlock = directiveLines.join('\n').trim();
    template = template.replace(/\{\{behavioral_directives\}\}/g, directivesBlock);
    template = template.replace(/\{\{generated_at\}\}/g, new Date().toISOString());
    template = template.replace(/\{\{data_source\}\}/g, analysis.data_source || 'session_analysis');
    let stackBlock;
    if (analysis.data_source === 'questionnaire') {
        stackBlock = `Stack preferences not available (questionnaire-only profile). Run \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('profile-user', (0, runtime_slash_cjs_1.resolveRuntime)(cwd)))} --refresh\` with session data to populate.`;
    }
    else if (options.stack) {
        stackBlock = options.stack;
    }
    else {
        stackBlock = 'Stack preferences will be populated from session analysis.';
    }
    template = template.replace(/\{\{stack_preferences\}\}/g, stackBlock);
    // #2973: v1.39.0's skills-only migration removed the legacy
    // commands/gsd subdirectory in favor of skills/<skill>/SKILL.md under
    // the runtime config dir. This writer was missed in the migration
    // (PR #1540 targeted GSD-shipped command files; dev-preferences is a
    // runtime-generated user artifact). Default now points at the skills/
    // location so /gsd:profile-user --refresh stops re-creating the legacy
    // directory. The path is constructed via path.join (not a literal
    // string) so the cline-install leaked-path lint does not flag it.
    let outputPath = options.output;
    if (!outputPath) {
        let effectiveRuntime = 'claude';
        try {
            const config = loadConfig(ctx);
            effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], config['runtime'], 'claude') || 'claude';
        }
        catch {
            effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], 'claude') || 'claude';
        }
        const skillDir = (0, runtime_homes_cjs_1.getGlobalSkillDir)(effectiveRuntime, 'gsd-dev-preferences');
        if (!skillDir) {
            error(`Runtime "${effectiveRuntime}" does not use a skills directory; pass --output to choose a path explicitly.`);
        }
        outputPath = node_path_1.default.join(skillDir, 'SKILL.md');
    }
    else if (!node_path_1.default.isAbsolute(outputPath)) {
        outputPath = node_path_1.default.join(cwd, outputPath);
    }
    (0, shell_command_projection_cjs_1.platformEnsureDir)(node_path_1.default.dirname(outputPath));
    (0, shell_command_projection_cjs_1.platformWriteSync)(outputPath, template, { allowSpecialTarget: Boolean(options.output) });
    // #7472: the file in the user's own dir is now the user's text, so a capability
    // marker an older install left there no longer describes it. rmSync removes a
    // linked marker as a link; its target is not touched.
    const skillDirOfOutput = node_path_1.default.dirname(outputPath);
    if (node_path_1.default.basename(outputPath) === 'SKILL.md' && installProfiles.isUserOwnedSkillDir(node_path_1.default.basename(skillDirOfOutput))) {
        const marker = node_path_1.default.join(skillDirOfOutput, installProfiles.CAPABILITY_SKILL_MARKER);
        try {
            node_fs_1.default.rmSync(marker, { force: true });
        }
        catch (err) {
            // Best effort: the preferences are already written.
            process.stderr.write(`[gsd] Warning: could not remove ${marker} (${err.code})\n`);
        }
    }
    const result = {
        command_path: outputPath,
        command_name: (0, runtime_slash_cjs_1.formatGsdSlash)('dev-preferences', (0, runtime_slash_cjs_1.resolveRuntime)(cwd)),
        dimensions_included: dimensionsIncluded,
        source: analysis.data_source || 'session_analysis',
    };
    output(result, raw, undefined);
}
function cmdGenerateClaudeProfile(ctx, options, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdGenerateClaudeProfile');
    const cwd = ctx.projectRoot;
    if (!options.analysis)
        error('--analysis <path> is required');
    let analysisPath = options.analysis;
    if (!node_path_1.default.isAbsolute(analysisPath))
        analysisPath = node_path_1.default.join(cwd, analysisPath);
    if (!node_fs_1.default.existsSync(analysisPath))
        error(`Analysis file not found: ${analysisPath}`);
    let analysis;
    const analysisRaw = (0, shell_command_projection_cjs_1.platformReadSync)(analysisPath);
    try {
        if (analysisRaw === null)
            throw new Error(`analysis file not found: ${analysisPath}`);
        analysis = JSON.parse(analysisRaw);
    }
    catch (err) {
        error(`Failed to parse analysis JSON: ${err.message}`);
    }
    if (!analysis.dimensions || typeof analysis.dimensions !== 'object') {
        error('Analysis JSON must contain a "dimensions" object');
    }
    const profileLabels = {
        communication_style: 'Communication',
        decision_speed: 'Decisions',
        explanation_depth: 'Explanations',
        debugging_approach: 'Debugging',
        ux_philosophy: 'UX Philosophy',
        vendor_philosophy: 'Vendor Choices',
        frustration_triggers: 'Frustrations',
        learning_style: 'Learning',
    };
    const dataSource = analysis.data_source || 'session_analysis';
    const tableRows = [];
    const directiveLines = [];
    const dimensionsIncluded = [];
    for (const dimKey of DIMENSION_KEYS) {
        const dim = analysis.dimensions[dimKey];
        if (!dim)
            continue;
        const label = profileLabels[dimKey] || dimKey;
        const rating = dim.rating || 'UNSCORED';
        const confidence = dim.confidence || 'UNSCORED';
        tableRows.push(`| ${label} | ${rating} | ${confidence} |`);
        let instruction = dim.claude_instruction;
        if (!instruction) {
            const lookup = CLAUDE_INSTRUCTIONS[dimKey];
            if (lookup && dim.rating && lookup[dim.rating]) {
                instruction = lookup[dim.rating];
            }
            else {
                instruction = `Adapt to this developer's ${dimKey.replace(/_/g, ' ')} preference.`;
            }
        }
        directiveLines.push(`- **${label}:** ${instruction}`);
        dimensionsIncluded.push(dimKey);
    }
    const sectionLines = [
        '<!-- GSD:profile-start -->',
        '## Developer Profile',
        '',
        `> Generated by GSD from ${dataSource}. Run \`${String((0, runtime_slash_cjs_1.formatGsdSlash)('profile-user', (0, runtime_slash_cjs_1.resolveRuntime)(cwd)))}\` to update.`,
        '',
        '| Dimension | Rating | Confidence |',
        '|-----------|--------|------------|',
        ...tableRows,
        '',
        '**Directives:**',
        ...directiveLines,
        '<!-- GSD:profile-end -->',
    ];
    const sectionContent = sectionLines.join('\n');
    // #2565: resolve target through effective runtime policy instead of
    // hardcoded .claude/CLAUDE.md. Mirrors the #3163 fix applied to
    // cmdGenerateClaudeMd above; that fix diverged when it didn't propagate
    // here, leaving /gsd-profile-user writing Claude files on Codex installs.
    // - Project scope: getProjectInstructionFile(runtime) is the single source
    //   of truth (AGENTS.md for codex/opencode/kilo/kimi/unknown; GEMINI.md for
    //   antigravity; .github/copilot-instructions.md for copilot).
    // - Global scope: ~/.<config-home>/<instruction-basename>, derived from
    //   getGlobalConfigDir + basename(getProjectInstructionFile), so codex lands
    //   at ~/.codex/AGENTS.md. Claude global is preserved byte-for-byte (no
    //   env-var drift beyond the prior hardcoded path).
    // - GSD_RUNTIME env var takes precedence over config.runtime (mirrors the
    //   #3163 env-precedence contract). Non-claude always wins over a stale
    //   claude_md_path (#3163 rationale: an AGENTS-native project must never
    //   write to CLAUDE.md even if a prior Claude setup left claude_md_path).
    let config = {};
    try {
        config = loadConfig(ctx);
    }
    catch { /* use defaults */ }
    const effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], config['runtime']);
    const isClaudeRuntime = !effectiveRuntime || effectiveRuntime === 'claude';
    let targetPath;
    if (options.global) {
        if (isClaudeRuntime) {
            targetPath = node_path_1.default.join(node_os_1.default.homedir(), '.claude', 'CLAUDE.md');
        }
        else {
            targetPath = node_path_1.default.join((0, runtime_homes_cjs_1.getGlobalConfigDir)(effectiveRuntime), node_path_1.default.basename((0, runtime_name_policy_cjs_1.getProjectInstructionFile)(effectiveRuntime)));
        }
    }
    else if (options.output) {
        targetPath = node_path_1.default.isAbsolute(options.output) ? options.output : node_path_1.default.join(cwd, options.output);
    }
    else {
        // Read claude_md_path from config; #1098 default is .claude/CLAUDE.md
        // (kept consistent with cmdGenerateClaudeMd so the profile section and the
        // managed sections land in the same file on a config-less project).
        let configClaudeMdPath = '.claude/CLAUDE.md';
        if (config['claude_md_path'])
            configClaudeMdPath = config['claude_md_path'];
        if (!isClaudeRuntime) {
            configClaudeMdPath = (0, runtime_name_policy_cjs_1.getProjectInstructionFile)(effectiveRuntime);
        }
        targetPath = node_path_1.default.isAbsolute(configClaudeMdPath) ? configClaudeMdPath : node_path_1.default.join(cwd, configClaudeMdPath);
    }
    let action;
    // Only a path the user typed after --output may be a device or pipe (/dev/stdout); the
    // global and config-derived targets keep refusing special files (#5759).
    const userChosenTarget = !options.global && Boolean(options.output);
    // A special target is never read (#7129): a FIFO or /dev/stdout would block or fail.
    const special = (0, shell_command_projection_cjs_1.isSpecialWriteTarget)(targetPath);
    if (special && !userChosenTarget)
        error(`ENXIO: ${targetPath} is not a regular file — refusing`);
    let existingContent = special ? null : (0, shell_command_projection_cjs_1.platformReadSync)(targetPath);
    if (existingContent !== null) {
        const startMarker = '<!-- GSD:profile-start -->';
        const endMarker = '<!-- GSD:profile-end -->';
        const startIdx = existingContent.indexOf(startMarker);
        const endIdx = existingContent.indexOf(endMarker);
        if (startIdx !== -1 && endIdx !== -1) {
            const before = existingContent.substring(0, startIdx);
            const after = existingContent.substring(endIdx + endMarker.length);
            existingContent = before + sectionContent + after;
            action = 'updated';
        }
        else {
            existingContent = existingContent.trimEnd() + '\n\n' + sectionContent + '\n';
            action = 'appended';
        }
        (0, shell_command_projection_cjs_1.platformWriteSync)(targetPath, existingContent, { allowSpecialTarget: userChosenTarget });
    }
    else {
        (0, shell_command_projection_cjs_1.platformEnsureDir)(node_path_1.default.dirname(targetPath));
        (0, shell_command_projection_cjs_1.platformWriteSync)(targetPath, sectionContent + '\n', { allowSpecialTarget: userChosenTarget });
        action = 'created';
    }
    const result = {
        claude_md_path: targetPath,
        action,
        dimensions_included: dimensionsIncluded,
        is_global: !!options.global,
    };
    output(result, raw, undefined);
}
function cmdGenerateClaudeMd(ctx, options, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdGenerateClaudeMd');
    const cwd = ctx.projectRoot;
    const MANAGED_SECTIONS = ['project', 'stack', 'conventions', 'architecture', 'skills', 'workflow'];
    const generators = {
        project: generateProjectSection,
        stack: generateStackSection,
        conventions: generateConventionsSection,
        architecture: generateArchitectureSection,
        skills: generateSkillsSection,
        workflow: generateWorkflowSection,
    };
    const sectionHeadings = {
        project: '## Project',
        stack: '## Technology Stack',
        conventions: '## Conventions',
        architecture: '## Architecture',
        skills: '## Project Skills',
        workflow: '## GSD Workflow Enforcement',
    };
    const generated = {};
    const sectionsGenerated = [];
    const sectionsFallback = [];
    const sectionsSkipped = [];
    for (const name of MANAGED_SECTIONS) {
        const gen = generators[name](ctx);
        generated[name] = gen;
        if (gen.hasFallback) {
            sectionsFallback.push(name);
        }
        else {
            sectionsGenerated.push(name);
        }
    }
    let assemblyConfig = {};
    // #1098: default the Claude-family instruction file to the project-scoped
    // `.claude/CLAUDE.md` (a valid auto-loaded memory location) rather than a
    // repo-root `CLAUDE.md`, so generated GSD content does not land next to — or
    // pollute — a hand-crafted repo-root CLAUDE.md. An explicit `claude_md_path`
    // config value or `--output` still wins.
    let configClaudeMdPath = '.claude/CLAUDE.md';
    try {
        const config = loadConfig(ctx);
        if (config['claude_md_path'])
            configClaudeMdPath = config['claude_md_path'];
        if (config['claude_md_assembly'])
            assemblyConfig = config['claude_md_assembly'];
        // #1529: When no explicit --output is provided, derive the instruction
        // file from the runtime via the shared `getProjectInstructionFile` policy
        // (single source of truth in runtime-name-policy.cjs, shared with the
        // new-project.md bash workflow via `gsd-tools query
        // project-instruction-file`). Previously this was a codex-only override
        // (#3163) that left AGENTS-native runtimes (opencode/kilo/kimi) emitting
        // CLAUDE.md; copilot now resolves to .github/copilot-instructions.md, and
        // antigravity to GEMINI.md. GSD_RUNTIME env var takes precedence
        // over config.runtime, mirroring detectRuntime().
        //
        // Non-claude runtimes always win over a stale `claude_md_path` (the #3163
        // rationale: a Codex/AGENTS-native project must never write to CLAUDE.md
        // even if a prior Claude setup left a `claude_md_path` behind). For the
        // claude runtime, `claude_md_path` config is honored — it IS the
        // Claude-specific output setting (per #1098 and the #3163 non-codex test).
        const effectiveRuntime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(process.env['GSD_RUNTIME'], config['runtime']);
        if (!options.output && effectiveRuntime && effectiveRuntime !== 'claude') {
            configClaudeMdPath = (0, runtime_name_policy_cjs_1.getProjectInstructionFile)(effectiveRuntime);
        }
    }
    catch { /* use default */ }
    let outputPath = options.output;
    if (!outputPath) {
        outputPath = node_path_1.default.isAbsolute(configClaudeMdPath) ? configClaudeMdPath : node_path_1.default.join(cwd, configClaudeMdPath);
    }
    else if (!node_path_1.default.isAbsolute(outputPath)) {
        outputPath = node_path_1.default.join(cwd, outputPath);
    }
    const globalAssemblyMode = assemblyConfig['mode'] || 'embed';
    const blockModes = assemblyConfig['blocks'] || {};
    // Return the assembled content for a section, respecting link vs embed mode.
    // "link" mode writes `@<linkPath>` when the generator has a real source file.
    // Falls back to "embed" for sections without a linkable source (workflow, fallbacks).
    function buildSectionContent(name, gen, heading) {
        const effectiveMode = blockModes[name] || globalAssemblyMode;
        if (effectiveMode === 'link' && gen.linkPath && !gen.hasFallback) {
            return buildSection(name, gen.source, `${heading}\n\n@${gen.linkPath}`);
        }
        return buildSection(name, gen.source, `${heading}\n\n${gen.content}`);
    }
    // A special target is never read, before or after the write (#7129).
    const special = (0, shell_command_projection_cjs_1.isSpecialWriteTarget)(outputPath);
    if (special && !options.output)
        error(`ENXIO: ${outputPath} is not a regular file — refusing`);
    let existingContent = special ? null : (0, shell_command_projection_cjs_1.platformReadSync)(outputPath);
    let action;
    if (existingContent === null) {
        const sections = [];
        for (const name of MANAGED_SECTIONS) {
            const gen = generated[name];
            const heading = sectionHeadings[name];
            sections.push(buildSectionContent(name, gen, heading));
        }
        sections.push('');
        sections.push(buildClaudeMdProfilePlaceholder((0, runtime_slash_cjs_1.resolveRuntime)(cwd)));
        existingContent = sections.join('\n\n') + '\n';
        action = 'created';
        (0, shell_command_projection_cjs_1.platformEnsureDir)(node_path_1.default.dirname(outputPath));
        (0, shell_command_projection_cjs_1.platformWriteSync)(outputPath, existingContent, { allowSpecialTarget: Boolean(options.output) });
    }
    else if (!/<!-- GSD:[a-z]+-start/.test(existingContent) && !options.force) {
        // #1098: the target instruction file already exists and contains NO GSD
        // section markers — it is a hand-crafted CLAUDE.md/AGENTS.md, not a
        // GSD-managed one. Do NOT clobber it with generated project documentation
        // (broad project detail belongs in PROJECT.md / REQUIREMENTS.md, which GSD
        // already owns). Leave the file untouched and report a skip; `--force`
        // overwrites intentionally.
        output({
            claude_md_path: outputPath,
            action: 'skipped',
            reason: 'existing instruction file has no GSD markers (hand-crafted); not overwriting. Pass --force to overwrite.',
            sections_generated: [],
            sections_fallback: [],
            sections_skipped: MANAGED_SECTIONS,
            sections_total: MANAGED_SECTIONS.length,
            profile_status: 'skipped',
            message: `Left existing ${node_path_1.default.basename(outputPath)} untouched (no GSD markers found). Broad project context lives in PROJECT.md / REQUIREMENTS.md; pass --force to overwrite this file with GSD-managed sections.`,
        }, raw, undefined);
        return;
    }
    else {
        action = 'updated';
        let fileContent = existingContent;
        const autoFallbacks = buildClaudeMdFallbacks((0, runtime_slash_cjs_1.resolveRuntime)(cwd));
        // The prior the write below normalizes against, read by the same rule (#7040).
        const writePrior = options.auto ? (0, shell_command_projection_cjs_1.markdownWritePrior)(outputPath) : undefined;
        for (const name of MANAGED_SECTIONS) {
            const gen = generated[name];
            const heading = sectionHeadings[name];
            const fullSection = buildSectionContent(name, gen, heading);
            const hasMarkers = fileContent.indexOf(`<!-- GSD:${name}-start`) !== -1;
            if (hasMarkers) {
                if (options.auto) {
                    const effectiveMode = blockModes[name] || globalAssemblyMode;
                    const expectedBody = (effectiveMode === 'link' && gen.linkPath && !gen.hasFallback)
                        ? `${heading}\n\n@${gen.linkPath}`
                        : `${heading}\n\n${gen.content}`;
                    // #7040: a section still holding the fallback text this generator wrote while
                    // the source was missing is not a hand edit either.
                    const fallbackText = autoFallbacks[name];
                    const references = fallbackText === undefined || `${heading}\n\n${fallbackText}` === expectedBody
                        ? [expectedBody]
                        : [expectedBody, `${heading}\n\n${fallbackText}`];
                    if (LEGACY_FALLBACKS[name])
                        references.push(`${heading}\n\n${LEGACY_FALLBACKS[name]}`);
                    // #7219: the workflow body written just before the marker notice was added; older bodies still read as edited.
                    if (name === 'workflow')
                        references.push(`${heading}\n\n${buildClaudeMdWorkflowEnforcement((0, runtime_slash_cjs_1.resolveRuntime)(cwd), false)}`);
                    const disposition = classifyAutoSection(fileContent, existingContent, outputPath, name, references, `<!-- GSD:${name}-start source:${gen.source} -->`, writePrior);
                    if (disposition === 'edited') {
                        sectionsSkipped.push(name);
                        const genIdx = sectionsGenerated.indexOf(name);
                        if (genIdx !== -1)
                            sectionsGenerated.splice(genIdx, 1);
                        const fbIdx = sectionsFallback.indexOf(name);
                        if (fbIdx !== -1)
                            sectionsFallback.splice(fbIdx, 1);
                        continue;
                    }
                    // #7040: the section already holds the body generated now as the write keeps it.
                    if (disposition === 'current')
                        continue;
                }
                const result = updateSection(fileContent, name, fullSection);
                fileContent = result.content;
            }
            else {
                const result = updateSection(fileContent, name, fullSection);
                fileContent = result.content;
            }
        }
        if (!options.auto && fileContent.indexOf('<!-- GSD:profile-start') === -1) {
            fileContent = fileContent.trimEnd() + '\n\n' + buildClaudeMdProfilePlaceholder((0, runtime_slash_cjs_1.resolveRuntime)(cwd)) + '\n';
        }
        (0, shell_command_projection_cjs_1.platformWriteSync)(outputPath, fileContent, { allowSpecialTarget: Boolean(options.output) });
    }
    const finalContent = special ? existingContent : (0, shell_command_projection_cjs_1.platformReadSync)(outputPath);
    let profileStatus;
    if (finalContent && finalContent.indexOf('<!-- GSD:profile-start') !== -1) {
        if (action === 'created' || existingContent.indexOf('<!-- GSD:profile-start') === -1) {
            profileStatus = 'placeholder_added';
        }
        else {
            profileStatus = 'exists';
        }
    }
    else {
        profileStatus = 'already_present';
    }
    const genCount = sectionsGenerated.length;
    const totalManaged = MANAGED_SECTIONS.length;
    let message = `Generated ${genCount}/${totalManaged} sections.`;
    if (sectionsFallback.length > 0)
        message += ` Fallback: ${sectionsFallback.join(', ')}.`;
    if (sectionsSkipped.length > 0)
        message += ` Skipped (manually edited): ${sectionsSkipped.join(', ')}.`;
    if (profileStatus === 'placeholder_added')
        message += ` Run ${String((0, runtime_slash_cjs_1.formatGsdSlash)('profile-user', (0, runtime_slash_cjs_1.resolveRuntime)(cwd)))} to unlock Developer Profile.`;
    const result = {
        claude_md_path: outputPath,
        action,
        sections_generated: sectionsGenerated,
        sections_fallback: sectionsFallback,
        sections_skipped: sectionsSkipped,
        sections_total: totalManaged,
        profile_status: profileStatus,
        message,
    };
    output(result, raw, undefined);
}
module.exports = {
    cmdWriteProfile,
    cmdProfileQuestionnaire,
    cmdGenerateDevPreferences,
    cmdGenerateClaudeProfile,
    cmdGenerateClaudeMd,
    PROFILING_QUESTIONS,
    CLAUDE_INSTRUCTIONS,
    skillsTableCell,
};
