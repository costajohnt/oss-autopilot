/**
 * The sentence patterns behind the two scans in anti-llm-policy.ts: what a ban
 * on AI-written contributions looks like (#2131), and what a request to
 * disclose AI use looks like (#2194).
 *
 * Every pattern reads one sentence, with Markdown emphasis removed and
 * whitespace collapsed to single spaces. The nouns the rules are about (AI,
 * a contribution, an image or a reply) come in many spellings, so
 * {@link withNouns} first turns each into one symbol of the same length: the
 * patterns stay small, which matters because they compile on first use, and
 * offsets into the sentence stay right. Gaps are a bounded number of words, so
 * a long sentence stays linear.
 *
 * The labelled sentences the patterns are held to are in
 * `__fixtures__/ai-policy-sentences.json`.
 */

import { affirmed, negated, SAME_CLAUSE } from './negation.js';

export type AntiLLMCategory = 'explicit_ban' | 'tool_ban' | 'reject_framing';
export type AIDisclosureCategory = 'mandatory' | 'recommended' | 'invited';

// ── Nouns as symbols ─────────────────────────────────────────────────────

/** Private-use characters: no document text collides with them, and none is a `\w`. */
const SYMBOL = {
  /** "AI", "LLMs", "large language models". */
  ai: '\u{E000}',
  /** "Copilot", "ChatGPT or Claude": named tools only. */
  tool: '\u{E001}',
  /** What a contributor sends in: "pull requests", "code". */
  work: '\u{E002}',
  /** Work that can also be prose: "content", "submissions". */
  vagueWork: '\u{E003}',
  /** What a rule can be about instead of code: images, prose, translations. */
  other: '\u{E004}',
  /** Fills a symbol up to the length of the noun it stands for. */
  rest: '\u{E00F}',
} as const;

function phrase(source: string, flags = 'i'): RegExp {
  return new RegExp(source, flags);
}

const GENERIC_AI =
  "(?:(?:generative |gen ?)?ai|llm'?s?|large languages? models?|(?:generative )?artificial intelligence)";
const ONE_AI = `(?:${GENERIC_AI}|copilot|chatgpt|claude|gpt)`;
const NAMES_GENERIC_AI = phrase(String.raw`\b${GENERIC_AI}\b`);
/** One AI noun or a list of them: "AI/LLM", "AI-/LLM", "ChatGPT, Copilot, or Claude". */
const AI_NOUNS = phrase(String.raw`\b${ONE_AI}(?:(?:-?/| / |, or |, and |, | or | and )${ONE_AI}){0,3}\b`, 'gi');
/** Not "PR description" or "code review": those are prose about the work. */
const WORK_NOUNS = phrase(
  String.raw`\b(?:(?:pull|merge) requests?|prs?|mrs?|contributions?|code|patch|patches|commits?|changes)\b(?! (?:of conduct|content|descriptions?|titles?|comments?|messages?|reviews?|body|bodies|summary|summaries|templates?)\b)`,
  'gi',
);
const VAGUE_WORK_NOUNS = /\b(?:contents?|submissions?)\b/gi;
const OTHER_NOUNS = phrase(
  String.raw`\b(?:images?|artwork|art|graphics|logos?|icons?|illustrations?|translations?|reply|replies|responses?|comments?|descriptions?|messages?|reviews?|issues?|reports?|discussions?|documentation|docs|prose|posts?|emails?)\b`,
  'gi',
);

function symbol(sign: string, noun: string): string {
  return sign + SYMBOL.rest.repeat(noun.length - 1);
}

/** `sentence` with its nouns as symbols; every character keeps its place. */
export function withNouns(sentence: string): string {
  return sentence
    .replaceAll(AI_NOUNS, (noun) => symbol(NAMES_GENERIC_AI.test(noun) ? SYMBOL.ai : SYMBOL.tool, noun))
    .replaceAll(WORK_NOUNS, (noun) => symbol(SYMBOL.work, noun))
    .replaceAll(VAGUE_WORK_NOUNS, (noun) => symbol(SYMBOL.vagueWork, noun))
    .replaceAll(OTHER_NOUNS, (noun) => symbol(SYMBOL.other, noun));
}

/** The rest of a symbol, all of it: a pattern must not stop halfway through a noun. */
const REST = `${SYMBOL.rest}*(?!${SYMBOL.rest})`;
const ANY_AI = `[${SYMBOL.ai}${SYMBOL.tool}]${REST}`;
const WORK = `[${SYMBOL.work}${SYMBOL.vagueWork}]${REST}`;
const OTHER = `${SYMBOL.other}${REST}`;

// ── Phrases ──────────────────────────────────────────────────────────────

const MADE =
  '(?:generated|authored|written|assisted|created|produced|made|coded|implemented|built|developed|aided|drafted|driven|sourced|modified)';
/** The rest of the tool's name: "AI coding assistants", "AI-powered tools (Copilot, ChatGPT)". */
const TOOLS = String.raw`(?:[ -](?:(?:coding|writing|based|powered|${WORK})[ -])?(?:tools?|tooling|assistants?|agents?|models?|bots?|chatbots?|systems?|programs?|software|technolog(?:y|ies)|assistance|help|usage|use)\b)?(?: such as ${ANY_AI})?(?: \([^()]{0,120}\))?`;
/** Words that open a new clause, so a gap must not run over them. */
const CLAUSE = 'is|are|was|were|will|which|who|if|unless|until|when|while|without|but|because|not|must|should|can|may';
/** The characters of a gap word: a plain word, "github.com/owner/repo" or a {@link WORK} symbol. */
const WORD_CHARS = String.raw`[\w%/'${SYMBOL.work}${SYMBOL.vagueWork}${SYMBOL.rest}-]+`;
const WORD = String.raw`${WORD_CHARS}(?:\.${WORD_CHARS})*`;

/** Up to `max` words of the same phrase: none of `stop`, and no image or prose noun, so what follows is the object. */
function filler(max: number, stop: string): string {
  return String.raw`(?:(?!-+ |(?:${stop})\b)${WORD},? ){0,${max}}`;
}

/** "AI-generated", "LLM (AI) written or assisted", "AI or agent assisted". */
const AI_MADE = `${ANY_AI}(?: \\(${ANY_AI}\\))?(?: or agent)?[ -]${MADE}(?:(?:/| or | and )(?:${ANY_AI}[ -])?${MADE})?`;
const ADJECTIVES = filler(2, 'in|for|to|on|that|with|' + CLAUSE);
/** "AI-generated issues or pull requests", "LLM contributions", "vibe-coded PRs". */
const AI_WORK = String.raw`(?:(?:${AI_MADE}|\bvibe[ -]coded) (?:${OTHER}(?:/|, or |, and |, | or | and )){0,3}${ADJECTIVES}${WORK}|${ANY_AI} ${WORK})`;
/** "by", "with the help of", "by or with extensive help of", "by, documented by, or otherwise aided by". */
const BY = String.raw`(?:by|with|using|via|from)(?:,? (?:\w+ by, )?or (?:\w+ )?${MADE} by| or (?:by|with|using))?(?: (?:the |\w+ )?(?:help|use|aid|assistance) of)?`;
/** "any", "Natural Language Processing": what may stand between {@link BY} and the AI noun. */
const KIND = String.raw`(?:(?!(?:and|or|in|for|to|on|by|with|using|of|${CLAUSE})\b)[\w-]+ ){0,3}`;
/** "entirely", "wholly or mostly", "100%": how much of the work AI made. */
const HOW_MUCH = String.raw`(?:\w+ly(?: or \w+ly)?|100%)`;
/** "found to be", "suspected of being", "flagged as": how sure they are does not change what they refuse. */
const FOUND_TO_BE = `(?:found|suspected|believed|deemed|determined|judged|considered|identified|detected|flagged|confirmed)(?: (?:to be|to have been|of being|as(?: being)?))?`;
/** "pull requests generated by AI", "code you generated with an LLM", "content created with large language models". The noun may be missing: a fragment, or the end of "any contribution ... which is made by AI". */
const WORK_BY_AI = String.raw`(?:${WORK}|${OTHER}|\b(?:anything|features?|fix|fixes|solutions?|material|those|these)\b|^(?:which\b)?)(?: (?:that|which))?(?: (?:is|are|was|were|has been|have been|you(?:'ve| have)?))?(?: ${FOUND_TO_BE})?(?: ${HOW_MUCH})? ?(?:${MADE}|(?<=\byou )wrote)(?:(?:/| or )${MADE})?(?: \w+ly|,? in whole or (?:in )?part,?)? ${BY} ${KIND}${ANY_AI}${TOOLS}`;
/** "code from AI tools", "contributions that arise from AI", "contributions for which AI was used". */
const WORK_FROM_AI = String.raw`${WORK} (?:(?:(?:that|which) (?:arises?|results?|comes?|stems?|derives?) )?from ${ANY_AI}${TOOLS}|based on ${ANY_AI} output|(?:for|in) which ${ANY_AI}${TOOLS} (?:is|was|were|has been) used)`;
/** "pull requests which contain any amount of AI-generated code", "contributions which are believed to include or derive from AI-generated content". */
const WORK_WITH_AI = String.raw`${WORK} (?:that|which) (?:are \w+ to )?(?:contain|include|use|incorporate)s?(?: or \w+(?: from)?)? ${filler(4, 'in|for|to|on|that|with|' + CLAUSE)}${AI_WORK}`;
/** "PRs that are AI-generated", "pull requests that appear to be AI-written", "any PR found to be AI-generated". */
const WORK_THAT_IS_AI = String.raw`${WORK} (?:(?:that|which) (?:(?:are|is|were|was)(?: ${FOUND_TO_BE})?|(?:appears?|seems?) to be|looks?)|${FOUND_TO_BE}) (?:(?:\w+|${HOW_MUCH}) )?${AI_MADE}`;
const AI_WORKS = `(?:${AI_WORK}|${WORK_BY_AI}|${WORK_THAT_IS_AI}|${WORK_FROM_AI}|${WORK_WITH_AI})`;
/** "the use of any LLM", "using generative tools such as AI", "tools like Copilot that produce output from an LLM". */
const USE_OF_AI = String.raw`\b(?:use|usage|using)(?: of)?(?: (?:an?|any|all|the))? (?:(?:\w+ ){0,2}tools (?:such as|like) )?${ANY_AI}${TOOLS}(?:,? etc)?(?: that (?:\w+ ){1,4}${ANY_AI}${TOOLS})?`;
/** "If your PR was generated by AI,", "if we suspect a PR is AI-generated,". */
const IF_AI_MADE_IT = String.raw`\b(?:if|when) (?:[\w']+ ){0,6}?(?:${WORK_BY_AI}|${WORK} (?:is|was|are|were|to be|(?:appears?|seems?) to be|looks?)(?: ${FOUND_TO_BE})? (?:(?:\w+|${HOW_MUCH}) )?${AI_MADE}),?`;
/** AI itself, or using it. Not the object of something else: "trailers from AI tools". */
const AI_ITSELF = `(?:${USE_OF_AI}|(?<!\\bfrom )${ANY_AI}${TOOLS})`;

// ── Bans ─────────────────────────────────────────────────────────────────

const BAN_WORD = String.raw`(?:ban(?:s|ned|ning)?|prohibit(?:s|ed|ing)?|forbid(?:s|den|ding)?|disallow(?:s|ed|ing)?|reject(?:s|ed|ing)?|refus(?:e|es|ed|ing)|declin(?:e|es|ed|ing)|clos(?:e|es|ed|ing))\b`;
/** "We do not reject AI contributions", "AI is not forbidden", "we do not have a strict no-AI policy". */
const NOT_BANNED = negated(String.raw`(?:${BAN_WORD}|no-(?:ai|llms?) (?:policy|rule)\b)`, SAME_CLAUSE);

/** "is strictly prohibited", "will be closed". Not "are closed to new comments" or "after 30 days". */
const PROHIBITED = String.raw`(?:is|are|will (?:(?!not\b)\w+ )?be|get)(?:, [\w ]{1,40},)? (?:\w+ ){0,2}?(?:prohibited|forbidden|banned|disallowed|rejected|refused|declined|unwelcome|unacceptable|closed)\b(?! (?:to|after|once)\b)`;
/** "will not be accepted", "aren't allowed". Not "is not allowed to push to main". */
const NOT_ACCEPTED = String.raw`(?:(?:is|are|will|must|should|shall|can|may)(?: \w+ly)? ?not|(?:is|are|wo|must|should|ca)n't)(?: be)?(?: \w+)? (?:accepted|acceptable|allowed|permitted|welcome|merged|considered|reviewed|tolerated|wanted)\b(?! to (?!contribute\b|submit\b|open\b|write\b|be used\b))`;
/** "must not be used". Not "is not used", which reports, or "must not be used as a shortcut". */
const NOT_TO_BE_USED = String.raw`(?:(?:must|should|shall|can|may) ?not|(?:must|should|ca)n't) be (?:\w+ )?(?:used|submitted)\b(?! as\b)`;
const REFUSED = `(?:${PROHIBITED}|${NOT_ACCEPTED}|${NOT_TO_BE_USED})`;
/**
 * Between the subject and its verdict: "to this repository", "and tests", "to
 * produce code or documentation for it", ", agents or any other tool", ",
 * including ones you edited,", "or similar technology, such as Copilot or
 * Llama,", "is presumed to be tainted content, and". Not "to claim issues":
 * that is no way to make code.
 */
const WHERE = String.raw`(?:,? including [^.;]{1,160}?)?(?:(?: or (?:similar|other) \w+)?,? such as (?:\w+ )?${ANY_AI}(?:(?:,? (?:or|and) |, )(?!(?:that|${CLAUSE})\b)[\w-]+){0,4})?(?:, \w+(?= or ))?,? (?:is (?:\w+ ){1,5}${WORK}, and )?(?:(?:in|on|for|to(?! (?:claim|request|comment|reply|review|report|post|file)\b)|at|of|from|by|and|or|anywhere|here)\b ?(?:(?!(?:that|with|using|${CLAUSE})\b)(?:${WORD}|${OTHER}),? ){0,12})?`;
/** The phrase ends here: "do not use AI." and not "does not accept AI suggestions". */
const END = String.raw`(?= ?(?:$|[.,;:!?)]|(?:at all|here|please|in this (?:repo\w*|project|codebase))\b))`;
const NOT_DOING = String.raw`(?:\bnot|n't|\bnever|\bcannot|\bno longer|\brefrain from) (?:(?!(?:hesitate|afraid|worry|need|have|required|discourage|mind|stop)\b)\w+ ){0,3}?`;
const TAKING =
  '(?:accept|merg|allow|permit|tak|welcom|want|consider|submit|open|send|contribut|post|includ|contain)(?:e|t?ing|t?ed)?';
/** An order or a rule, not a report ("I did not use AI", "if you do not use AI"). */
const MUST_NOT_USE = String.raw`(?:(?<!\b(?:i|you|they|we) )\b(?:do not|don't|never)|\b(?:must|may|should|shall|can) not|\bcannot|\b(?:must|should|ca)n't|\brefrain from|\b(?:not (?:allowed|permitted)|forbidden|prohibited) to)(?: \w+)? (?:use|using|rely on)(?: (?:an?|any))?`;
/** Between a verb and the work it takes: "accept any", "submit pull requests with", "ban all". */
const TAKEN_GAP = filler(5, 'to|which|who|if|unless|until|when|without|but|because|not');
const BANNED_GAP = filler(4, 'to|on|' + CLAUSE);
const FORBIDDEN_GAP = filler(5, 'on|for|' + CLAUSE);
const OBJECT_GAP = filler(3, 'in|to|for|on|' + CLAUSE);
const TO_WRITE = 'write|generate|create|author|implement|produce|submit|open|make|develop|build|prepare';
/** "to write code", "to fix issues", "when contributing", "in this project". */
const FOR_CODE = String.raw` (?:to (?:contribute\b|(?:${TO_WRITE}) ${OBJECT_GAP}${WORK}|(?:solve|fix|resolve|address|complete) ${OBJECT_GAP}(?:issues?\b|bugs?\b|tasks?\b|${OTHER}))|(?:for|when|while|in|on) (?:[\w-]+ ){0,3}?(?:${WORK}|contributing\b|coding\b|programming\b|development\b|this (?:repo\w*|project|codebase)\b))`;
const NO = String.raw`(?<!\b(?:contains?|includes?|has|have|uses?|used|using|requires?|needs?|with|are) )(?<!${OTHER} \()\bno (?:(?:use|usage) of )?`;
/** "no AI-generated code was used" reports, "no AI contributions policy" names a document. */
const NOT_A_REPORT = String.raw`(?! (?:(?:was|were|is|has been|have been) )?(?:used|included|present|policy|policies|guidelines?|rules?)\b)`;
const NO_END = String.raw`(?= ?(?:$|[.,;:!?)]|(?:allowed|accepted|permitted|please|at all|or (?:similar|other))\b|for (?:\w+ )?${WORK}))`;

/** The word "code" as a symbol: "this code is not made by AI" describes the code, "this PR is not" vouches for it. */
const CODE = `${symbol(SYMBOL.work, 'code')}(?!${SYMBOL.rest})`;

/** "partly": some of the work, however little. */
const SOME = String.raw`(?:part(?:ial)?(?:ly)?|slightly|lightly|minimally|somewhat)`;
const MOST = '(?:mostly|mainly|primarily|predominantly|overwhelmingly|largely|heavily|substantially)';
const ALL_OR_MOST = `(?:entirely|fully|wholly|purely|solely|completely|exclusively|${MOST})`;
const AMOUNT = `(?:${ALL_OR_MOST}|${SOME}|100%)`;

/** What a rule can narrow itself to: prose and art, or one place in the code. Not "modules", which is all of them. */
const NARROW_PLACE =
  '(?:text|body|titles?|wording|logs?|notes?|sections?|readme|wiki|newsletter|documents?|specifications?|locales?|music|sounds?|audio|assets|website|blog|module|director(?:y|ies)|folders?|packages?|crates?|components?|subsystems?|tests?|examples?|tutorials?)';
/**
 * The work a "must be" or "must not be" rule is about: "all code", "any code or
 * tests", "contributions to this project", "code you submit". Not a part of it
 * ("the text in the PR", "comments in code", "documentation changes", "blog
 * content"), and not a rule somebody denies ("we do not say that code must not").
 */
const RULED_WORK = [
  String.raw`(?<![\w${SYMBOL.other}${SYMBOL.rest}](?<!\b(?:all|any|each|every|none|majority|most|some|parts?|half|bulk|core|logic|version|lines?|that|regardless|as|now|stated)) (?:of|in|inside|within|for|on|to|with|from|about|behind|accompanying) (?:(?:${WORD}|${OTHER}) ){0,3})`,
  String.raw`(?<!(?:\bno|\bnot|n't|\bnever) (?:(?!(?:forget|ignore|doubt|question|negotiable|only)\b)[\w-]+ ){1,4}that (?:[\w'-]+ ){0,3})`,
  String.raw`(?<!${OTHER} |\b(?:blog|website|creative|marketing|locali[sz]ation|not|not (?:all|any|each|every)) )`,
  // "content" and "submissions" are work only when nothing says which: not "PR content", "homework submissions".
  String.raw`(?:${SYMBOL.work}${REST}|(?<=^|[^\w ] ?|${SYMBOL.rest} |\b(?:all|any|the|your|our|each|every|and|or|contributed|submitted|new) )${SYMBOL.vagueWork}${REST})`,
  String.raw`(?:(?:, (?:${WORD}|${OTHER})){0,3},? (?:and|or) (?:${OTHER} ${WORK}|(?:(?!(?:commit|pr|mr)\b)\w+ )?(?:${WORD}|${OTHER})))?`,
  String.raw`(?: (?:to|in|within|for|on|of|submitted|sent|contributed|proposed|(?:that )?you)(?: (?!(?:${NARROW_PLACE}|${CLAUSE})\b)${WORD}){0,6}|(?: (?!(?:${NARROW_PLACE}|no|not|never|do|does|that (?:must|should|needs?|ha(?:s|ve)))\b)\w+){1,3}?)?`,
  String.raw`(?:, (?:be they|including|such as) (?:(?!\b(?:${CLAUSE})\b)[^.;]){1,100},)?`,
].join('');
/** "must not be", "can't be". Not "may not be AI-generated, but", which guesses. */
const MUST_NOT_BE = String.raw`(?:(?:must|should|shall|can) ?not|(?:must|should|ca)n't|(?:must|should|can) never|may not(?![^.;]{0,60},? (?:(?:but|yet|though|however) (?:it|they|this|that|still|looks?|reads?|please)|in which case)\b)) (?:be|have been)`;
/** Not "AI-generated slop" or "AI-generated and unreviewed": those refuse only some of it. */
const AI_MADE_END = String.raw`(?=$|[^\w ]| (?:[^\w ]|(?:or|nor|even|because|since|due to|so|at all|at any|under any|no matter|using|(?:with|by) tools|here|please|regardless|whether|in (?:any|whole|part|full|this|our)|for (?:this|our|any)|and (?:must|should|will|needs?|ha(?:s|ve)|we|all|any)|code|content)\b))`;
/** Not "human-assisted" or "human-driven", which leave the writing to AI. */
const WRITTEN =
  '(?:written|authored|made|created|generated|produced|coded|crafted|developed|implemented|built|drafted)';
/** "must be human-written", "has to be written by a person". Not "human-written or reviewed". */
const MUST_BE_HUMAN_MADE = String.raw`(?:must|shall|should|needs? to|ha(?:s|ve) to|(?:is|are) (?:required|expected) to) (?:only )?be (?:at least )?(?:(?!(?:not|never|either)\b)[\w%]+ )?(?:human[ -]${WRITTEN}|${WRITTEN} (?:\w+ )?by (?:an? )?(?:actual |real )?(?:humans?|people|person))\b(?!,? or (?:\w+[ -]){0,3}?(?:${ANY_AI}|(?:review|verifi|check|approv|test|edit|curat|validat|vett|supervis|audit|mark|label|disclos)\w*))`;

function ban(category: AntiLLMCategory, source: string): { category: AntiLLMCategory; regex: RegExp } {
  return { category, regex: phrase(source) };
}

const BAN_PATTERNS: ReadonlyArray<{ category: AntiLLMCategory; regex: RegExp }> = [
  // "no AI-generated code", "no LLM contributions", "no AI."
  ban('explicit_ban', `${NO}(?=${SYMBOL.ai})(?:${AI_WORK}${NOT_A_REPORT}|${AI_MADE}${NO_END}|${ANY_AI}${NO_END})`),
  // "no contributions created using large language models will be accepted".
  ban(
    'explicit_ban',
    `${NO}${WORK_BY_AI} (?:will be|are) (?:\\w+ or )?(?:accepted|allowed|permitted|merged|reviewed|considered)\\b`,
  ),
  // "no Copilot", "no ChatGPT-generated PRs", "no AI coding tools". Not "no copilot-style autocomplete".
  ban(
    'tool_ban',
    String.raw`${NO}(?:(?:${SYMBOL.tool}${REST}|cursor)(?:-${MADE}\b(?: ${WORK})?)?|${SYMBOL.ai}${REST}${TOOLS})${NO_END}`,
  ),
  // "the use of AI tools is prohibited", "LLMs must not be used".
  ban('explicit_ban', `${AI_ITSELF}${WHERE}${REFUSED}`),
  // "AI-generated pull requests will be closed", "content created with AI is not accepted".
  ban('reject_framing', `${AI_WORKS}${WHERE}${REFUSED}`),
  // "content generated by an LLM must not be committed". Not "settings for Claude must not be committed".
  ban('reject_framing', String.raw`${AI_WORKS}${WHERE}(?:must|should|may|can) ?not be committed\b`),
  // "we do not accept pull requests generated by AI", "must not include AI-generated code", "we don't allow AI".
  ban(
    'reject_framing',
    `${NOT_DOING}${TAKING} (?:${TAKEN_GAP}${AI_WORKS}|(?:(?:the|any) )?${AI_ITSELF}(?:${END}|${FOR_CODE}))`,
  ),
  // "we will not review AI-generated pull requests".
  // ("review" is a noun of its own here, so it arrives as a symbol.)
  ban('reject_framing', String.raw`\b(?:will not|won't)(?: \w+)? ${OTHER} ${TAKEN_GAP}${AI_WORKS}`),
  // "if your PR was generated by AI, it will be closed", "if we suspect a PR is AI-generated, it will be closed".
  ban(
    'reject_framing',
    String.raw`${IF_AI_MADE_IT} (?:it|they|we|(?:the|your|such|that) ${WORK})(?: ${REFUSED}| will (?:\w+ )?(?:close|reject)\b)`,
  ),
  // "we have a strict no-AI policy".
  ban('explicit_ban', String.raw`\bno-${ANY_AI} (?:policy|rule)\b`),
  // "do not use AI to write code for this project", "never use LLMs."
  ban('explicit_ban', `${MUST_NOT_USE} ${ANY_AI}${TOOLS}(?:${END}|${FOR_CODE})`),
  // "reject LLM-generated contributions", "banned: AI-assisted contributions", "a ban on AI".
  ban(
    'explicit_ban',
    String.raw`(?:(?<!\b(?:be|is|are|was|were|nor) )\b${BAN_WORD}(?<!\bclos\w+)(?! uses\b)|\b(?:we|maintainers)(?: \w+){0,2} close):?(?: on)? ${BANNED_GAP}(?:${AI_WORKS}|(?:the )?${AI_ITSELF}(?:${END}|${FOR_CODE}))`,
  ),
  // "it is forbidden to contribute content created with AI tools".
  ban(
    'explicit_ban',
    String.raw`\b(?:forbidden|prohibited|not (?:allowed|permitted|acceptable)) to (?:contribute|submit|open|post|send|include) ${FORBIDDEN_GAP}${AI_WORKS}`,
  ),
  // "contributions must not be created using AI", "code must not be AI-generated".
  ban(
    'explicit_ban',
    String.raw`${RULED_WORK}(?: must be [\w-]+,? and)? ${MUST_NOT_BE} (?:(?:\w+ )?${MADE} (?:by|with|using|via) (?:an? |any )?${ANY_AI}|(?:even )?(?:${AMOUNT}(?: or ${AMOUNT})? )?${AI_MADE}${AI_MADE_END})`,
  ),
  // "this contribution has not been created with AI", "written by a human and was not generated by AI": a box to tick.
  ban(
    'explicit_ban',
    String.raw`(?:\b(?:this|my) (?!${CODE})${WORK}|\bby (?:an? )?humans?,? and) (?:has|have|is|are|was|were) not (?:been )?${MADE} ${BY} ${KIND}${ANY_AI}`,
  ),
  // "AI agents may not open pull requests here".
  ban(
    'explicit_ban',
    String.raw`${ANY_AI}${TOOLS} (?:must|may|should|shall|can) ?not (?:\w+ )?(?:contribute\b|(?:${TO_WRITE}) ${OBJECT_GAP}(?:${WORK}|${OTHER}))`,
  ),
  // "all code must be written by humans", "contributions must be human-written".
  ban('explicit_ban', `${RULED_WORK} ${MUST_BE_HUMAN_MADE}`),
  // "human-authored contributions only". Not "Summary (human written only)".
  ban('explicit_ban', String.raw`\bhuman[ -]${MADE} ${WORK} only\b|\bonly (?:accepts? |merges? )?human[ -]${MADE}\b`),
];

/** Why AI work is refused is not a condition on it: "because we cannot verify its licence". */
const REASON = /\b(?:because|since|due to|so that)\b.*/i;
/** "closed without review", "closed on sight, without review": what happens to the PR, not which PRs. */
const WITHOUT_REVIEW =
  /\b(?:closed?|reject(?:ed)?|removed|deleted|declined?)(?: \w+| on sight)?,? without (?:\w+ )?(?:review|notice|comment|warning|discussion|explanation)\b/gi;
/** "even if disclosed", "whether or not you reviewed it": the ban holds all the same. */
const CONCESSION = /\b(?:even if|even when|whether or not|regardless of)\b[^,;]*/gi;
/** "Unreviewed AI-generated code", "low-quality AI PRs": read on the symbols. */
const KIND_OF_AI_WORK = phrase(
  String.raw`\b(?:(?:unreviewed|untested|unverified|unchecked|unedited|unattended|unsupervised|low[ -](?:quality|effort)|sloppy|careless|spammy|large|big|bulk|mass)\b|(?:substantial|raw|drive-by|unsolicited|autonomous)\b(?! or (?!${ANY_AI}))),?(?: [\w-]+,?){0,3} ${ANY_AI}`,
);
/**
 * The rule refuses a kind of AI use, not AI: undisclosed work, code the author
 * does not understand, one directory, one issue label.
 */
const CONDITIONS: readonly RegExp[] = [
  // "AI-generated PRs from new accounts": who sends it, not how it was made.
  /\bfrom (?:an? )?(?:\w+ )?accounts?\b(?! (?:or|and) (?:humans?|people|persons?))/i,
  /\bdisclos|\bundisclosed/i,
  /\b(?:blindly|just|simply|merely|only) (?:submit|copy|paste|use|open|send|post)/i,
  // "that you do not understand", "that you have not locally compiled". Not "will not be reviewed", which is the ban.
  phrase(
    String.raw`(?<!\bwill |\bwo)(?:\bnot|n't|\bcannot|\bnever)(?: \w+){0,3}? (?:understand|understood|explain|review(?:ed)?|test(?:ed)?|verify|verified|check(?:ed)?|read|follow|meet|pass|compiled?|work)\b`,
  ),
  phrase(
    String.raw`\bwithout(?: [\w-]+){0,3}? (?:review\w*|understanding|comprehen\w*|test\w*|humans?|verif\w*|check\w*|permission|approval|discuss\w*|supervision|oversight|explanations?)\b`,
  ),
  /\bautonomously\b|\bunless\b|\buntil (?!further)|\bas an? (?:substitute|replacement|crutch)\b/i,
  /\b(?:if|whether)(?: [\w'/-]+){0,5} (?:not|no|\w+n't)\b/i,
  /\byou (?:do not|don't) have (?:\w+ )?access\b/i,
  /\bgood[ -]first\b|\bfirst[ -]time\b|\blabell?ed (?:as |with )?["'`]/i,
  /\b(?:issues?|tasks?|tickets?) (?:[\w-]+ ){0,3}?(?:label|labell?ed|tagged|marked)\b/i,
  /\bin (?!this\b|our\b)(?:the )?[\w/`.-]+ (?:directory|folder|module|package|subsystem)\b/i,
];
/**
 * "LLMs can not be used to make large changes", "large, complex features",
 * "AI-generated content that may infringe a licence", "PRs with AI-written code
 * and no reviewer", "GPT models cannot contribute on their own": read on the
 * symbols.
 */
const SOME_WORK = phrase(
  [
    String.raw`\b(?:large|big|major|substantial) (?:${WORK}|features? ${MADE}\b)`,
    String.raw`\b(?:large|big|major|substantial), [\w-]+ features? ${MADE}\b`,
    // "using AI to create one is": what "one" is, the sentence before says. Not "to write one line of code".
    String.raw`^[^${SYMBOL.work}${SYMBOL.vagueWork}]{0,200}\bto (?:${TO_WRITE}) one(?= ?(?:$|[.,;:!?)]|(?:is|are|will|must|should|can|may)\b))`,
    String.raw`${ANY_AI}[^,;]{0,40}? that (?:may|might|could|lacks?|breaks?|violates?|infringes?)\b`,
    String.raw`\bwith ${AI_WORK} and no (?!(?:\w+ )?${ANY_AI})`,
    String.raw`${ANY_AI}${TOOLS} (?:must|may|should|shall|can) ?not [^,;]{1,60}? on (?:its|their) own\b`,
  ].join('|'),
);
const AGENT = String.raw`(?:\w+[ -])?(?:agents?|bots?)\b`;
/** The rule refuses work because an AI agent sent it: a caution (#2225). Read on the symbols. */
const SENT_BY_AGENT = phrase(
  [
    // "PRs from an agent told to find open issues". Not "whether from bots or humans".
    String.raw`\bfrom (?:an? )?(?:${ANY_AI}[ -])?${AGENT}(?! (?:or|and) (?:humans?|people|persons?))`,
    String.raw`\bautomated ${ANY_AI}[ -]${AGENT}`,
    String.raw`${ANY_AI}[ -]${AGENT} (?:(?:is|are) not|(?:is|are)n't) (?:\w+ )?welcome to\b`,
  ].join('|'),
);
/**
 * "wholly or mostly AI generated", "solely by AI", "the majority of the code is
 * AI-generated": how much of the work AI made, up to the end of the AI noun. Not
 * "wholly or partly" or "partly or wholly", which is all of it, an aside ("AI,
 * mainly ChatGPT, is banned") or a majority of people. Read on the symbols.
 */
const AI_AMOUNT = phrase(
  String.raw`(?:(?<!, |, or |\b${SOME}(?:, \w+)?(?:,? or |/))(?:\b${ALL_OR_MOST}|\b100%)(?: or (?!${SOME})\w+)? (?:${MADE} )?(?:${BY} ${KIND})?|\bmajority of (?:(?:(?:the|a|an|any|its|your|their) )?(?:${WORK}|work|lines|diff) (?:[\w']+ ){0,4}?)?(?:${BY} )?)${ANY_AI}(?:[ -]${MADE}\b|${TOOLS})(?: or (?:by )?${ANY_AI}(?![ -]${MADE})${TOOLS})?(?! or (?:\w+ )?part)`,
  'gi',
);
/**
 * "Primarily human-written", "written by a human and an AI": the rest may be
 * AI's. "By people who signed the CLA" may be about who, and "should be written
 * by humans" only advises.
 */
const PARTLY_HUMAN = phrase(
  String.raw`\bbe (?:at least )?(?:(?:${MOST}|${SOME}) (?:human|${WRITTEN} by)|${WRITTEN} (?:${MOST}|${SOME}) by)\b|\bshould (?:only )?be (?:\w+ )?(?:human[ -]${WRITTEN}|${WRITTEN} (?:\w+ )?by)\b|\bby (?:an? )?(?:actual |real )?(?:humans?|people|person)(?= (?:who|that|other|with (?!no\b|zero\b)\w+|in (?!this\b|our\b|its\b|full\b|any\b|all\b)\w+)\b| and (?:an? )?${ANY_AI}(?: together)?(?:$|[.,;]))`,
  'gi',
);
/** The rest of a "must be human-written" or "must not be AI-generated" rule. */
const UP_TO_MAKER = String.raw`[^,;]{0,80}? be (?:\w+ )?(?:human[ -]${WRITTEN}|${MADE} (?:\w+ )?(?:by|with|using|via)\b|${AI_MADE})`;
/** "Most of the code must be human-written", "security code must not be AI-generated": only some of the work. */
const SOME_RULED_WORK = phrase(
  String.raw`(?:\b(?:majority|most|some|parts?|half|bulk|(?:core|logic)(?= of))|%)(?: of)?(?: (?:the|your|our|any|all))? ${WORK}(?=${UP_TO_MAKER})|\b(?:first|security|critical|sensitive|crypto\w*|tests?|examples?)(?:[ -](?!(?:and|or)\b)\w+)? ${WORK}(?=${UP_TO_MAKER})`,
  'gi',
);
/** "If a maintainer believes a contribution was AI generated, they may close it", "AI-generated PRs may be closed": left to a person, so a caution (#2225). Not "by the linter" or "after 30 days". */
const MAY_CLOSE = phrase(
  String.raw`(?:${IF_AI_MADE_IT} (?:it|they|we|(?:the )?maintainers|the ${WORK})|${AI_WORKS}|${WORK} (?:that|which) looks? ${AI_MADE}) (?:may|might|can|could) (?:be (?:\w+ )?(?:closed|rejected|declined)|(?:\w+ )?(?:close|reject|decline)(?= (?:it|them|the ${WORK}|such)))\b(?! (?:to|after)\b| by (?!(?:(?:the|a|an|our|any) )?(?:maintainers?|reviewers?|us)\b))`,
);
/** "other than machine translation": what the ban leaves out does not say what it is about. */
const EXCEPTION = /\bother than\b[^,;]*/i;
/**
 * "Do not use AI to respond to reviewers", "using AI to submit your PR", "must
 * not be used for communication": a rule about talking to people. Blanked with
 * its verdict; another rule after a comma still counts, and so does "to respond
 * to reviews or write code".
 */
const COMMUNICATION = phrase(
  String.raw`(?:${USE_OF_AI}|\bbe used) (?:for (?:\w+ )?communicati(?:on|ng)\b(?![^;]{0,120}(?:${WORK}|\b(?:coding|programming|development|contributing|writing|anything)\b))|to (?:\w+ )?(?:(?:respond|reply|interact|communicate|converse|talk|answer)\b|submit (?:the|your) ${WORK})(?![^,;]{0,120}\b(?:${TO_WRITE}) ${OBJECT_GAP}${WORK}))[^,;]*`,
  'gi',
);
/** "Comments must not include AI-generated content" names prose, and code nowhere. */
const NAMES_CODE = phrase(String.raw`${SYMBOL.work}|\b(?:bugs?|features?|fix|fixes)\b`);

/** The rule in `sentence` is about something narrower than AI-written code. */
function isNarrowRule(sentence: string): boolean {
  const rule = sentence
    .replace(REASON, '')
    .replace(EXCEPTION, ' ')
    .replaceAll(WITHOUT_REVIEW, ' ')
    .replaceAll(CONCESSION, ' ');
  if (CONDITIONS.some((condition) => condition.test(rule))) return true;
  const nouns = withNouns(rule);
  if (KIND_OF_AI_WORK.test(nouns) || SOME_WORK.test(nouns)) return true;
  return nouns.includes(SYMBOL.other) && !NAMES_CODE.test(nouns);
}

/** Every ban names one of these. Most sentences of a document do not, and stop here. */
const MAY_BAN = phrase(String.raw`\b(?:${ONE_AI}|cursor|vibe|humans?|people|person)\b`);

export interface Refusal {
  category: AntiLLMCategory;
  index: number;
  length: number;
  /** It refuses only some AI work, or leaves it to a maintainer: a person has to read it in context. */
  isPartial: boolean;
}

/** ", including code from AI agents": what the ban also covers. */
const ALSO_FROM = /[,;] (?:including|nor|or) (?:[^,;]* )?from [^,;]*/i;

/** `rule` without its reason, concessions and "including": an agent named there does not narrow the ban. */
function withoutAsides(rule: string): string {
  return rule.replace(REASON, '').replaceAll(CONCESSION, ' ').replace(ALSO_FROM, '');
}

function isBan(rule: string): boolean {
  return BAN_PATTERNS.some(({ regex }) => regex.test(rule));
}

/**
 * `rule` refuses only some AI work. One that still bans without the words for
 * how much ("AI-generated code is banned, even if not entirely written by AI")
 * refuses all of it.
 */
function isPartialRule(rule: string): boolean {
  if (SENT_BY_AGENT.test(withoutAsides(rule))) return true;
  if (SENT_BY_AGENT.test(rule)) return !isBan(withoutAsides(rule));
  const rest = rule.replaceAll(AI_AMOUNT, '').replaceAll(PARTLY_HUMAN, '').replaceAll(SOME_RULED_WORK, '');
  // The patterns do not cross a double space.
  return rest !== rule && !isBan(rest.replaceAll(/ {2,}/g, ' '));
}

/** Where `sentence` refuses AI-written contributions: one entry for each pattern that matches, or none. */
export function refusalsIn(sentence: string): Refusal[] {
  if (!MAY_BAN.test(sentence)) return [];
  const rule = affirmed(withNouns(affirmed(sentence, NOT_BANNED)), COMMUNICATION);
  const bans = BAN_PATTERNS.flatMap(({ category, regex }) => {
    const hit = regex.exec(rule);
    return hit ? { category, index: hit.index, length: hit[0].length } : [];
  });
  const mayClose = bans.length === 0 ? MAY_CLOSE.exec(rule) : null;
  if (mayClose) bans.push({ category: 'reject_framing', index: mayClose.index, length: mayClose[0].length });
  if (bans.length === 0 || isNarrowRule(sentence)) return [];
  const isPartial = mayClose !== null || isPartialRule(rule);
  return bans.map((hit) => ({ ...hit, isPartial }));
}

const WELCOME = '(?:welcome|allow|allowed|fine|ok|okay|permitted|accept|accepted|acceptable|encouraged?)';

/**
 * "You may use AI tools to help write code", "using AI tools to help write your
 * PR is acceptable", "use of AI coding tools is permitted", "we welcome AI-assisted development": AI-assisted code is accepted, so "AI-authored PRs are not accepted" in
 * the same text is about something narrower.
 */
const DENIES = /\b(?:no|not|none|never|cannot|without)\b|n't\b/i;
const HELPS_WITH_CODE = String.raw`(?:(?:help|assist)(?: \w+){0,3} (?:development|coding|programming)\b|(?:help (?:you )?(?:to )?)?(?:${TO_WRITE}) ${OBJECT_GAP}${WORK})`;
const CODE_WITH_AI_IS_WELCOME = phrase(
  String.raw`\b(?:you (?:may|can)|(?:free|welcome) to) (?:(?!(?:not|never|only)\b)\w+ )?use (?:\w+ ){0,3}${ANY_AI}${TOOLS} to ${HELPS_WITH_CODE}|${USE_OF_AI} to ${HELPS_WITH_CODE}[^.,;]{0,60}? is (?:(?!not\b)\w+ )?${WELCOME}\b|\buse of (?:\w+ )?${ANY_AI} coding (?:tools|assistants|agents) is (?:(?!(?:not|only|rarely|seldom|hardly)\b)\w+ )?${WELCOME}\b(?![^.;]{0,80}\bonly\b)|\b(?:we (?:accept|welcome)|accepts|welcomes) (?:(?!(?:no|only)\b)[\w-]+ ){0,2}${ANY_AI}[ -]assisted (?:\w+ )?(?:${WORK}|development\b)`,
);

export function isWelcomingAICode(sentence: string): boolean {
  const isLimited = DENIES.test(sentence) || /\bown (?:\w+ )?(?:forks?|projects?|repo\w*|time)\b/i.test(sentence);
  return MAY_BAN.test(sentence) && !isLimited && CODE_WITH_AI_IS_WELCOME.test(withNouns(sentence));
}

// ── Pick-one boxes ───────────────────────────────────────────────────────

const CHECKBOX = /^\s*(?:[*+-]|\d+[.)]) \[[ x]?\]/i;

const REFUSES = phrase(REFUSED);

/** A box that names AI and does not state a rule: "- [ ] I know that AI-generated PRs are not accepted" does. */
function isAIBox(line: string): boolean {
  const nouns = withNouns(line);
  return CHECKBOX.test(line) && NAMES_AI.test(nouns) && !REFUSES.test(nouns);
}

/** "- [ ] No AI was used", "- [ ] This PR does not include changes created by AI". */
function isNoAIBox(line: string): boolean {
  return DENIES.test(line) && isAIBox(line);
}

/** "AI-assisted", "AI was used for tests", "I used AI to write it". Not "I have read the policy on AI use". */
const AI_WAS_USED = phrase(
  String.raw`${AI_MADE}|${WORK_BY_AI}|${ANY_AI}${TOOLS} (?:(?:was|were) )?used\b|\bused ${ANY_AI}${TOOLS}(?= (?:to|for|in)\b|[.,;]|$)`,
);

/** "- [ ] AI-assisted, reviewed by a person": says that AI was used. */
function isUsedAIBox(line: string): boolean {
  return !DENIES.test(line) && isAIBox(line) && AI_WAS_USED.test(withNouns(line));
}

/** "- [ ] Partially", "- [ ] Fully (describe)": how much of it is AI-made. Not "- [ ] Fully tested". */
const HOW_MUCH_BOX = /\] (?:partially|partly|fully|mostly|entirely)(?:[.:]?\s*$| ?\()/i;
/** A line to fill in: "Tools used:". */
const TOOLS_USED = /\b(?:tools?|models?) used\b[^:\n]{0,40}:/i;
/** What a box says for when AI was used after all. */
const OR_SAY_SO: readonly RegExp[] = [
  // "or AI use is described below".
  /\bor (?:\w+ ){0,3}?(?:ai|llms?|use|usage)\b[^.;]{0,40}? (?:is|are|was|were|been|have) (?:described|disclosed|declared|listed|noted|explained|stated|mentioned)\b/i,
  // "If it was, name the tool". Not "if it was, it will be closed".
  /\bif (?:it (?:was|is|did|does)|so|not|you did)\b[^.;]{1,40}?\b(?:name|list|describe|disclose|declare|explain|state|mention|specify|indicate)\b/i,
];

/** The section leaves room to say that AI was used. */
function hasRoomForAIUse(lines: readonly string[]): boolean {
  if (lines.some((line) => isUsedAIBox(line))) return true;
  return NAMES_DISCLOSURE.test(lines[0]) && lines.some((line) => TOOLS_USED.test(line));
}

/** The lines of a section, cut where a line that is no box, or a label at the end of one, starts another list. */
function boxLists(lines: readonly string[]): string[][] {
  const lists: string[][] = [[]];
  for (const line of lines) {
    if (line.trim() !== '' && !CHECKBOX.test(line)) lists.push([]);
    lists.at(-1)?.push(line);
    if (line.trimEnd().endsWith(':')) lists.push([]);
  }
  return lists;
}

/**
 * The "no AI" boxes that ask instead of ban, each up to the end of its first
 * sentence: one of a pick-one list, with a box or a line for AI use under the
 * same heading, or one that says itself what to do when AI was used.
 */
export function pickOneNoAIBoxes(text: string): Set<string> {
  const sections = text.split(/\n(?=[ \t]*#)/).map((section) => section.split('\n'));
  const boxes = sections.flatMap((lines) => {
    const isPickOne = hasRoomForAIUse(lines);
    return boxLists(lines).flatMap((list) => {
      const isAsked = isPickOne || list.some((line) => HOW_MUCH_BOX.test(line));
      return list.filter((line) => isNoAIBox(line) && (isAsked || OR_SAY_SO.some((re) => re.test(line))));
    });
  });
  return new Set(boxes.map((line) => line.split(/(?<=[.!?]) /, 1)[0]));
}

// ── Disclosure ───────────────────────────────────────────────────────────

const DISCLOSE = String.raw`\b(?:disclos(?:e|ed|es|ing|ures?)|declar(?:e|ed|ing|ations?))\b`;
const OBLIGED = String.raw`\b(?:must|shall|required?|requires|mandatory|ha(?:ve|s) to|needs? to|obligated|expected to|not optional)\b`;
const NAMES_AI = phrase(ANY_AI);
const NAMES_DISCLOSURE = phrase(DISCLOSE);
/** "must be disclosed", "you are required to declare", "Disclosure (REQUIRED)", "disclosing it is mandatory". */
const MUST_DISCLOSE = phrase(
  String.raw`${OBLIGED}[^;]{0,60}?${DISCLOSE}|\b(?:disclos(?:ures?|ing)|declarations?)\b[^;]{0,60}?${OBLIGED}`,
);
/** "please disclose", "if you used AI, disclose it", "- Disclose AI use". */
const ASKED_TO_DISCLOSE = phrase(
  String.raw`\b(?:should|please|kindly|we (?:\w+ )?(?:ask|encourage|recommend|appreciate|expect)|be sure to|make sure)\b[^;]{0,60}?${DISCLOSE}|(?:^\W*|[,:] |\bthen |\band )(?:always |clearly |just )?(?:disclose|declare)\b`,
);
/** "AI-assisted PRs must be clearly labeled", "the use of AI must be stated in the PR". */
const MUST_BE_MARKED = phrase(
  String.raw`(?:${AI_MADE}|${USE_OF_AI}|${ANY_AI} (?:use|usage|assistance|involvement)\b|\bassistance (?:by|from) (?:an? )?${ANY_AI})[^,;]{0,80}? must (?:\w+ )?be (?:\w+ )?(?:labell?ed|marked|tagged|identified|noted|flagged|indicated|acknowledged|stated|mentioned|credited|attributed)\b`,
);
/** "If you used AI, please mention it", "if you use AI, you must say so". */
const SAY_SO =
  /\bif (?:you|ai)\b[^;]{0,80}?(?:, |\bplease |\bmust |\bshould )(?:mention|say so|note|state|indicate|tell us|let us know)\b/i;
/** A declaration is about AI use only when it says so: "AI models must declare their input schema" is not. */
const ONLY_DECLARES = /^(?!.*\bdisclos).*\bdeclar/i;
const NAMES_USE = /\b(?:use|used|usage|using|assist\w*|help|helped|generated|written|wrote)\b/i;
/** "Undisclosed AI PRs will be closed", "PRs that do not disclose AI use are rejected". */
const UNDISCLOSED = /\bundisclosed\b|(?:\bnot|n't|\bwithout|\bfail(?:s|ing|ure)? to)(?: \w+){0,2}? disclos/i;
const CONSEQUENCES: readonly RegExp[] = [
  /\b(?:closed?|reject(?:ed)?|ban(?:ned)?|removed|reverted)\b/i,
  /\bnot (?:be )?(?:accepted|allowed|merged|reviewed)\b/i,
  /(?:\bnot|n't|\bnever) (?:submit|open|send|post)\b/i,
];
/** "it" or a bare "disclosure" points back at the AI use the sentence before named. */
const POINTS_BACK = /\b(?:it|this|that|so|such|them|usage|tools?|disclosures?)\b/i;
/** Another kind of disclosure: vulnerabilities, conflicts of interest. Not "use AI responsibly and disclose it". */
const OTHER_DISCLOSURE =
  /\b(?:vulnerabilit\w*|security (?:issues?|bugs?|holes?|problems?|reports?)|secrets?|embargo\w*|responsible disclosure|conflicts? of interest|financial|confidential)\b/i;
const OPTIONAL = /(?<!\bnot )\boptional(?:ly)?\b|\b(?:feel free|welcome to|if you (?:like|want|wish))\b/i;
/** "You are not required to disclose", "disclosure is not mandatory": blanked before the patterns run. */
export const NOT_ASKED = negated(
  String.raw`(?:disclos\w*|declar\w*|require[ds]?|requirement|mandatory|necessary|need(?:ed)?|ha(?:ve|s) to|obligat\w*)\b`,
  SAME_CLAUSE,
);

/** `sentence`, or what it points back at in the one before it, is AI use, and no other thing one discloses. */
function isAboutAIUse(sentence: string, previous: string): boolean {
  if (OTHER_DISCLOSURE.test(sentence) || (ONLY_DECLARES.test(sentence) && !NAMES_USE.test(sentence))) return false;
  if (NAMES_AI.test(withNouns(sentence))) return true;
  return POINTS_BACK.test(sentence) && NAMES_AI.test(withNouns(previous));
}

/** "If you believe it is incorrect, say so" is not about AI use, whatever the sentence before it names. */
function isAskedToSaySo(sentence: string): boolean {
  return SAY_SO.test(sentence) && (NAMES_USE.test(sentence) || NAMES_AI.test(withNouns(sentence)));
}

/** What the disclosure rule in `sentence` asks for, or null. `previous` is the sentence before it. */
export function disclosureAsk(sentence: string, previous: string): AIDisclosureCategory | null {
  if (!isAboutAIUse(sentence, previous)) return null;
  if (UNDISCLOSED.test(sentence) && CONSEQUENCES.some((re) => re.test(sentence))) return 'mandatory';
  const asked = affirmed(sentence, NOT_ASKED);
  if (OPTIONAL.test(asked)) return null;
  if (MUST_DISCLOSE.test(asked) || MUST_BE_MARKED.test(withNouns(asked))) return 'mandatory';
  return ASKED_TO_DISCLOSE.test(asked) || isAskedToSaySo(asked) ? 'recommended' : null;
}

/** "This is not required", "optional": says the section it stands in may be left out. Not "tests are not required". */
function isWaiver(line: string): boolean {
  const isAboutTheSection = /\b(?:this|it|section|disclos\w*)\b|^\W*optional\b/i.test(line);
  return isAboutTheSection && (OPTIONAL.test(line) || affirmed(line, NOT_ASKED) !== line);
}

/**
 * The first of `lines` is a PR-template line that names AI and disclosure
 * ("## AI disclosure", "- [ ] AI use is disclosed below"). It is there to be
 * filled in, unless it or a line right after it, in the same section, says it
 * is optional.
 */
export function isTemplateDisclosure(lines: readonly string[]): boolean {
  const [first, ...rest] = lines;
  if (!NAMES_DISCLOSURE.test(first) || !isAboutAIUse(first, '')) return false;
  const nextHeading = rest.findIndex((line) => line.trimStart().startsWith('#'));
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  return ![first, ...section].some((line) => isWaiver(line));
}
