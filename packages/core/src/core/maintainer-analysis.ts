/**
 * Maintainer Analysis - Action hint extraction from maintainer comments.
 * Extracted from PRMonitor to isolate maintainer-comment-related logic (#263).
 */

import { MaintainerActionHint, ReviewDecision } from './types.js';

// ── Human verification asks (#2101, #2103) ───────────────────────────────
//
// A sentence asks for a person's check as a question ("did you test this by
// hand?") or as a request ("please verify this in Storybook"). Statements
// ("I tested this manually") never match. Signals are scored, so one tool
// word does not veto a sentence that also says "manually": each kind of
// evidence that a hands-on check is meant adds one, and each sign that the
// sentence is about tooling or another way to run it takes one off.
// pr-responder reads the comment before handing off, so the hint has to be
// right most of the time, not always: `human-check-comments.ts` measures it.

/** Quoted lines: the maintainer quoting the contributor is not the ask. */
const QUOTED_LINE = /^[ \t]*>.*$/gm;
/** Code becomes the word `codespan`, so "run `pnpm lint`" still reads as running a command. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
/** "e.g. Safari", "i.e. on a phone": the period does not end the sentence. */
const ABBREVIATION = /\b(e\.g|i\.e|vs|etc|approx)\./g;
/** A period, `!` or `?` followed by a space, or a line break. "iOS 17.2" and "CHANGELOG.md," do not split. */
const SENTENCE_BREAK = /(?<=[.!?])\s+|\n+/;
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;
const WHO = '(?:you|anyone|anybody|someone|somebody|a human|a person)';
/** Ends in a question mark, or opens like a question to the author ("Could you load it in Firefox and check.") */
const QUESTION = new RegExp(String.raw`\?["')\]\s]*$|^(?:could|can|would|will|did|have|has|were|was) ${WHO}\b`);

/** An alternation: wrap it in a group where something follows it. */
const VERB = 'test(?:ed|ing)?|r[ua]n|running|tr(?:y|ied)|check(?:ed|ing)?|verif(?:y|ied)|confirm(?:ed)?';
const THROUGH = String.raw`(?:click|tap|step|walk|go|gone|went|play)\w* through`;
/** Running into the bug: "did you actually hit this bug", "reproduce the crash". */
const HIT_THE_BUG = String.raw`(?:hit|trigger(?:ed)?|r[ua]n into|reproduc\w+) (?:this|the|that) (?:\w+ )?(?:bug|crash|problem|error|failure|regression)`;
/** Any word that names a hands-on check: the verbs above, looking, listening, using, starting it, reporting what was seen. */
const CHECK = new RegExp(
  [
    String.raw`\b(?:${VERB}|${THROUGH}|${HIT_THE_BUG}|look(?:ed)?|see|saw|seen|watch(?:ed)?|listen(?:ed)?|hear|heard)\b`,
    String.raw`\b(?:open(?:ed)?|click(?:ed)?|tap(?:ped)?|use[ds]?|load(?:ed)?|boot(?:ed)?|launch(?:ed)?|flash(?:ed)?|start(?:ed)?)\b`,
    String.raw`\b(?:exercised?|play(?:ed)?|review(?:ed)?|reproduc\w+|eyeball\w*|sat down with)\b`,
    String.raw`\b(?:tell me|let me know) (?:what|where|how|whether|if)\b`,
  ].join('|'),
);
/** "no need to test this", "don't manually edit": the check, or doing it by hand, is negated. "confirm this doesn't break X" is not. */
const NEGATED_CHECK = new RegExp(
  String.raw`\b(?:no need|not necessary|not required|needn't|don't|do not|no longer)(?: \w+){0,3}? (?:${VERB}|manually|by hand|yourself)\b`,
);
/** The maintainer's own check, done or planned: "I tested this manually, please merge", "I'll check it locally", "let me try it first". */
const FIRST_PERSON = new RegExp(
  String.raw`\b(?:(?:i|we)(?:'ll|'m|'d|'re|'ve| will| have| am going to| are going to)?|let me|let us|let's) (?:\w+ ){0,2}?(?:${VERB}|look|looked|saw|opened|clicked|used|reviewed)\b`,
);
/**
 * Addressed to the author: "did you", "has anyone", "can you", "please",
 * "make sure", "I need you to", "wondering whether you", "let me know", a
 * bare imperative ("Run the CLI yourself"). "I need to check this myself" is
 * the maintainer's own plan.
 */
const TO_THE_AUTHOR = new RegExp(
  [
    String.raw`\b(?:did|didn't|have|haven't|has|hasn't|had|were|was|can|could|would|will) ${WHO}\b`,
    String.raw`\b(?:please|pls|kindly|make sure|you should|you need to|you must|you'll need to|if you could|would you mind)\b`,
    // A bare "if you open the page, the dropdown is cut off" describes a bug: "if you" needs "have", "did", "ever" after it.
    String.raw`\bwondering (?:if|whether)\b|\bwhether you\b|\bif you(?:'ve| have| had| did| could| ever| actually)\b`,
    String.raw`\bi (?:need|want|expect|would like) you to\b|\bi'd like (?:you to|proof|evidence|confirmation|to (?:hear|know|see))\b`,
    String.raw`\b(?:let me know|tell me|show me)\b`,
    String.raw`^(?:verify|confirm|test|try|run|check|open|load|launch|boot|install|start)\b`,
  ].join('|'),
);

/** A person doing it: "manually", "yourself", "a human", "clicked through", "someone plugged in a monitor". */
const BY_A_PERSON = new RegExp(
  [
    String.raw`\b(?:manually|manual (?:test|check|run|qa|verification)\w*|by hand|hands-on|in person|personally|physically|yourself|a human|a person)\b`,
    String.raw`\b(?:(?:your|my) own eyes|with your own|on your (?:side|end)|eyeball\w*|${THROUGH})\b`,
    String.raw`\b(?:somebody|someone|anybody|anyone) (?:actually |really |ever )?(?!reported|mentioned|asked|suggested|requested|noticed|complained|filed|commented|approved|merged|raised)\w+ed\b`,
  ].join('|'),
);
/**
 * Where a person would look or run it: a UI, a browser, a device, a real
 * environment. "page size" is not a page, and "the actual value" is not an
 * environment.
 */
const SURFACE = new RegExp(
  [
    String.raw`\b(?:ui|gui|browsers?|chrome|firefox|safari|storybook|story|stories|rendered|screens?|preview|viewport)\b`,
    String.raw`\b(?:simulator|emulator|devices?|hardware|iphone|ipad|android|ios|windows|macos|linux|mobile|tablet|phone|desktop)\b(?! (?:implementation|code|version|equivalent)\b)`,
    String.raw`\b(?:(?:dark|light) mode|modal|tooltip|dropdown|sidebar|locally|your (?:own )?(?:machine|laptop|phone|computer))\b`,
    String.raw`\b(?:real|actual|physical) (?!value|type|cause|reason|error|result|output|problem|issue|implementation|code|change|fix|bug)\w+`,
    String.raw`\b(?:clean|fresh) (?:machine|install|vm|profile|checkout|device)\b`,
    String.raw`\blive (?:data|traffic|site|server|system|environment|database|db)\b`,
    String.raw`\bpage(?! size| limit| count| number| token)\b`,
  ].join('|'),
);
/** Operating the thing, not reading it: "start the server", "ran the game", "booted a kernel", "sat down with it". */
const HANDS_ON = new RegExp(
  [
    String.raw`\b(?:r[ua]n|running|start(?:ed)?) (?:up )?(?:the|a|an|your) (?:\w+ )?(?:server|app|application|service|binary|game|daemon|container|cluster|vm|cli|program|executable|installer|extension|site|demo)\b`,
    String.raw`\b(?:launch(?:ed)?|boot(?:ed)?|flash(?:ed)?|plug(?:ged)? in|spin up|spun up|fired? up|sat down with)\b`,
    String.raw`\bplay(?:ed|ing)? (?:through|with|around with)\b|\b${HIT_THE_BUG}\b`,
  ].join('|'),
);
/**
 * The object of the check is the change itself: "test it", "tried this?",
 * "seen this working", "verify the fix". The word after it must not make it
 * something else: "test this function", "try this instead", "check this
 * handles null".
 */
const THE_CHANGE = new RegExp(
  String.raw`\b(?:${VERB}|see|saw|seen|watch(?:ed)?|load(?:ed)?|open(?:ed)?|exercised?) (?:(?:this|it|these|that)(?= (?:in|on|at|with|against|out|yourself|manually|locally|by|before|after|or|and|actually|works?|working|running|end to end)\b|[?.,!;:)]|$)|(?:the|your|this|these|those) (?:changes?|fix|feature|pr|patch|branch)\b|(?:this|these|those|your) (?:commits?|diff)\b|(?:this|your) code\b(?! (?:path|block|style|sample|example|comment)))`,
);
/** "did you review it?", "have you reviewed the diff yourself?": asked of the author, about their own change. */
const REVIEWED_IT =
  /\b(?:did|have) you (?:\w+ ){0,2}?review(?:ed)? (?:it|this|these|(?:the|this|your)(?: own)? (?:code|changes?|diff|output))\b/;
/** "did you verify that this works?" */
const THAT_IT_WORKS = new RegExp(String.raw`\b(?:${VERB}|see|seen|sure) that (?:this|it) (?:\w+ )?works?\b`);
/** Words that try the thing out, or report what it did. "use" and "open" do not: "can you use a dropdown here?" asks for code. */
const TRIES_IT = new RegExp(
  String.raw`\b(?:${VERB}|${THROUGH}|load(?:ed)?|install(?:ed)?|launch(?:ed)?|play(?:ed)?|click(?:ed)?|tap(?:ped)?|watch(?:ed)?|listen(?:ed)?|let me know|tell me)\b`,
);
/** "did you look at the page", "have you opened it": what was done, so any verb of {@link CHECK} counts. */
const WHAT_WAS_DONE = new RegExp(
  String.raw`\b(?:did|didn't|have|haven't|has|hasn't|had|was|were) ${WHO}\b|\byou(?:'ve| have)\b`,
);
/** "check whether Windows needs the same fix" asks about the code, not for a look at it. */
const CHECK_THE_NEED = /\bcheck (?:whether|if) [^?]{1,60}? (?:needs?|requires?|should)\b/;
/** "was this tested?", "is this verified in a real browser?" */
const PASSIVE =
  /\b(?:was|were|has|have|is|are) (?:this|it|these|that|the change|this change)(?: been)? (?:\w+ )?(?:tested|tried|verified|checked)\b/;
/** Reproducing the bug and seeing it gone. */
const REPRODUCED = /\breproduc\w+\b.{1,200}\b(?:fixed|confirm\w*|gone|goes away|resolved)\b/;
/**
 * The reply to a request needs looking at a result: "check that the sidebar
 * renders", "verify on a device that ...", "report how the vibration feels",
 * "let me know whether ...". The verb has to come first: "use the shared
 * Modal so that styling stays consistent" asks for a code change, and so do
 * "make sure that the dropdown uses the tokens" and "look at how the sidebar
 * handles focus".
 */
const OBSERVED = new RegExp(
  [
    String.raw`\b(?:check|verify|confirm)\b.{1,120}?\b(?:(?<!so )that\b|whether\b|how\b|if (?!you\b))`,
    String.raw`\b(?:let me know|tell me|report|describe|say|share|paste)\b.{1,60}?\b(?:what|where|how|whether|that|if (?!you\b))`,
  ].join('|'),
);
/**
 * Asked to show they understand the change, not "my point" or "the question":
 * "do you understand what this does", "do you know what this regex matches",
 * "walk me through it", "in your own words", "did you write this yourself".
 */
const UNDERSTANDS = new RegExp(
  [
    String.raw`\b(?:do|did) you (?:fully |really |actually )?understand (?:this|it|these|every|each|all|(?:the|your) (?:changes?|code|fix|patch))\b`,
    String.raw`\byou (?:fully |really |actually )?(?:understand|know) (?:what|how|why) (?:this|it|that|your|each|every)\b`,
    String.raw`\byou (?:fully |really |actually )?understand (?:what|how|why) the\b`,
    String.raw`\bwalk me through (?:this|it|what|how|why|the|your)\b|\bin your own words\b`,
    String.raw`\b(?:write|wrote|written) (?:this|it|that|the code) yourself\b`,
  ].join('|'),
);

/** Tools, automation and references: "did you run lint", "run `cmd`", "check the CI logs", "against the spec", "the existing stories". */
const TOOLING = new RegExp(
  [
    String.raw`\b(?:eslint|prettier|lint\w*|format(?:ter|ting)|ci|tsc|typecheck\w*|types|tests|suite|e2e|jest|vitest|pytest|playwright|cypress|selenium)\b`,
    String.raw`\b(?:(?:ci|build|release|deploy(?:ment)?) pipeline|(?:ci|github|actions?) workflow|workflow (?:run|file)|job|build)\b`,
    // "before pushing it" says when, not what.
    String.raw`\b(?:benchmark\w*|snapshot\w*|rebas\w+|(?<!\b(?:before|after) (?:you )?)push(?:ed|ing)?|logs?)\b`,
    String.raw`\b(?:r[ua]n|running|tr(?:y|ied)|use[ds]?) (?:the )?codespan\b`,
  ].join('|'),
);
/**
 * Words that make a sentence about something else only when nobody is asked
 * to do it by hand: "did you check this against the spec?" is, "did you
 * manually test the failure case?" is not.
 */
const REFERENCE = new RegExp(
  [
    String.raw`\b(?:fail(?:ure|ures|ing)|approach|suggest\w*|spec|rfc|schema|pattern)\b`,
    String.raw`\bexisting (?:stor(?:y|ies)|tests?|code|examples?|components?|implementation|ones?)\b`,
  ].join('|'),
);
/** What comes after is the contrast, not the topic: "or did you just rely on CI?", "rather than the unit tests". */
const CONTRAST =
  /\bor (?:did you |have you |was it )?(?:just|only|merely|simply)\b|\brather than\b|\bnot (?:just|only)\b/;
/** Another way to run it: "try it with the flag", "run it through the formatter". */
const VARIANT = /\b(?:tr(?:y|ied)|r[ua]n) (?:this|it|that) (?:with|without|using|through|via)\b/;

function countMatches(sentence: string, patterns: readonly RegExp[]): number {
  return patterns.filter((re) => re.test(sentence)).length;
}

/**
 * A tool is the topic: one is named before any contrast. "Did you test this
 * manually or just rely on CI?" is not about CI; "run the full suite rather
 * than only the unit tests" is about the suite.
 */
function isAboutTooling(sentence: string): boolean {
  const topic = sentence.split(CONTRAST, 1)[0];
  return TOOLING.test(topic) || (REFERENCE.test(topic) && !BY_A_PERSON.test(sentence));
}

/**
 * A place to look counts only when the sentence is about looking there
 * (#2132): "can you open an issue for the mobile layout?" is not.
 */
function isCheckedOnSurface(sentence: string): boolean {
  const asked = sentence.replace(CHECK_THE_NEED, ' ');
  return SURFACE.test(asked) && (TRIES_IT.test(asked) || WHAT_WAS_DONE.test(asked) || OBSERVED.test(asked));
}

/** Kinds of evidence that a person's hands-on check is meant, less the signs that the sentence is about tooling. */
function humanCheckScore(sentence: string): number {
  const hasTheChange = countMatches(sentence, [THE_CHANGE, REVIEWED_IT, THAT_IT_WORKS]) > 0;
  const isAboutTheChange = (TO_THE_AUTHOR.test(sentence) && hasTheChange) || PASSIVE.test(sentence);
  const evidence =
    countMatches(sentence, [BY_A_PERSON, HANDS_ON, REPRODUCED]) +
    Number(isCheckedOnSurface(sentence)) +
    Number(isAboutTheChange);
  return evidence - Number(isAboutTooling(sentence)) - Number(VARIANT.test(sentence));
}

/**
 * A request that is not a question counts only when it is to the author and
 * names a person, the change, operating it, or a place to look together with
 * what to look for. "Please check the existing stories" names none of them.
 */
function isRequestToTheAuthor(sentence: string): boolean {
  if (!TO_THE_AUTHOR.test(sentence) || FIRST_PERSON.test(sentence)) return false;
  if ([BY_A_PERSON, THE_CHANGE, HANDS_ON, REPRODUCED].some((re) => re.test(sentence))) return true;
  return SURFACE.test(sentence) && OBSERVED.test(sentence);
}

function isHumanCheckAsk(sentence: string): boolean {
  // "Do you know why this test is flaky on CI?" asks for a diagnosis, not whether the author understands the change.
  if (UNDERSTANDS.test(sentence) && !isAboutTooling(sentence)) return true;
  if (!CHECK.test(sentence) || NEGATED_CHECK.test(sentence)) return false;
  return (QUESTION.test(sentence) || isRequestToTheAuthor(sentence)) && humanCheckScore(sentence) >= 1;
}

/**
 * The sentence asks, or what follows a lead-in in it does: "One request: open
 * the story and click each variant yourself", "I checked the code, but please
 * verify this in Safari yourself". The whole sentence is judged too, so "Can
 * you check one thing: does the modal render on mobile?" keeps its verb and
 * its object together.
 */
function hasHumanCheckAsk(sentence: string): boolean {
  const clauses = [sentence, ...sentence.split(/: |,? but /).slice(1)];
  return clauses.some((clause) => isHumanCheckAsk(clause.replace(LIST_MARKER, '')));
}

/** The comment asks whether a person tested, ran, looked at or understands the change. */
export function hasHumanCheckQuestion(commentBody: string): boolean {
  const text = commentBody
    .replaceAll(QUOTED_LINE, ' ')
    .replaceAll(CODE, ' codespan ')
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll(ABBREVIATION, '$1')
    .replaceAll(/[ \t]+/g, ' ');
  return text.split(SENTENCE_BREAK).some((sentence) => hasHumanCheckAsk(sentence.trim()));
}

// ── Requests for a demo, tests or docs (#2171) ───────────────────────────
//
// A topic word alone is not a request: "the screenshot shows the bug" and
// "the existing unit tests pass" only mention one. A sentence asks when a
// request word stands a few words from the topic, on either side.

/** Fenced code only: "please update `README.md`" names its topic in inline code. */
const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
/** Asking for something to be done. "adds" and "added" report it instead. */
const ACT = 'add|adding|attach|attaching|include|provide|post|share|upload|write|writing|give|supply|put';
/** The writer's own plan, thanks or a remark: "I'll add tests", "thanks for adding tests", "makes writing tests easier". */
const NOT_ASKED_OF_AUTHOR = String.raw`(?<!\b(?:i|i'll|we'll|i will|we will|i can|i could|let me|i'd|for|by|when|while|after|make|makes|making) )`;
const LACKING =
  'needs?|want|missing|lacks?|requires?|could use|should have|(?:make sure|ensure) there (?:is|are)|(?:like|love|good|great|nice|helpful) to (?:see|have|get)|(?:can|could) (?:i|we) (?:get|have|see)|do you have';
/** Words after which the topic is no longer what is asked for: "add the padding shown in the screenshot". */
const NOT_THE_OBJECT =
  'shown|shows?|from|per|because|since|so|but|if|when|which|that|where|while|after|before|once|see|run|running|pass|passing|failing|as|like|than|via|not|no';

/** A lone dash ends the phrase: "add a docstring - test looks weird". */
function objectGap(stop = ''): string {
  return String.raw`(?:(?!-+ |(?:${NOT_THE_OBJECT}${stop})\b)[\w'./@#-]+,? ){0,5}?`;
}

/** The ways a sentence can ask for `topic`; `verbs` are the request verbs only this topic takes. */
function requestPatterns(topic: string, verbs: string, actStop = ''): RegExp[] {
  return [
    // "please add a screenshot", "can you write a few tests"
    String.raw`${NOT_ASKED_OF_AUTHOR}\b(?:${ACT}|${verbs}) ${objectGap(actStop)}${topic}`,
    // "this needs tests", "missing docs", "would love to see a video"
    String.raw`\b(?:${LACKING}) ${objectGap('|to|in|on|follow|read')}${topic}`,
    // "screenshots, please", "a test for the empty case please"
    String.raw`${topic}(?: (?:for|of)(?: [\w'-]+){1,4})?,? (?:please|pls)\b`,
    // "tests are missing", "a demo would help", "the docs should mention this"
    String.raw`${topic} (?:(?!(?:not|no|\w+n't)\b)[\w'-]+ ){0,4}?(?:needed|required|missing|would (?:help|be (?:\w+ )?(?:great|nice|good|helpful|useful|ideal|appreciated))|needs? (?:to be )?(?:updat|writ|add|chang)\w*|(?:should|must) (?:be (?:added|updated|included)|cover|mention|say|explain))\b`,
    // "any tests for this?", "is there a recording?"
    String.raw`^(?:any|got any|is there|are there|where (?:is|are)|do (?:we|you) have) (?:(?:an?|any|the|some) )?(?:\w+ )?${topic}[^?]{0,100}\?`,
  ].map((source) => new RegExp(source, 'g'));
}

const DEMO = String.raw`\b(?:screen ?shots?|(?:screen ?)?recordings?|screen ?casts?|demos?|gifs?|videos?|before(?:/| and |-and-)after)\b(?! (?:players?|elements?|tags?|files?|formats?|components?|codecs?|apps?|pages?|projects?|servers?|data|sites?|links?|modes?|hooks?|class|repo|directory|folder|code|tests?|scripts?|account)\b)`;
const TESTS = String.raw`\b(?:tests?(?: (?:cases?|coverage))?|coverage)\b(?! (?:output|logs?|suite|runs?|data|failures?|results?|env\w*|servers?|plan|pass(?:es)?|fail\w*)\b)`;
const DOCS = String.raw`\b(?:documentation|readmes?(?:\.md)?|jsdocs?|docstrings?|docs?)\b`;

const DEMO_REQUESTS = [
  ...requestPatterns(DEMO, 'show|record|paste|drop', '|in|on|to'),
  /\bshow (?:me|us)\b|\b(?:can|could) you show\b/g,
];
const TEST_REQUESTS = requestPatterns(TESTS, 'update|extend|expand|cover', '|to|in');
const DOCS_REQUESTS = [
  ...requestPatterns(DOCS, 'update|extend|expand|improve|mention|describe|explain|note|fix|correct'),
  /(?<!\b(?:the|this|that|an?|in|to) )\bdocument (?:this|it|these|that|the|how|why|what|your)\b/g,
  /\bneeds? to be documented\b/g,
];
/** "there are no tests for the parser", "I can't merge this without tests": the lack itself is the request. */
const NO_TESTS =
  /\b(?:no|without|lacks?) (?:any )?(?:\w+ )?tests?(?: coverage)?(?=[?.,!;]|$| (?:for|here|covering|yet)\b)/;

/**
 * What stands before `at` negates it ("don't add tests", "no need to add a
 * test"), unless a clause boundary sits between them ("no blockers, add tests").
 */
function isNegatedBefore(sentence: string, at: number): boolean {
  const lead = sentence.slice(Math.max(0, at - 40), at);
  const before = /(?:\b(?:no|not|dont|without|unnecessary|skip)|n't)\b([^.!?,;:]{0,20})$/.exec(lead);
  return before !== null && !/\b(?:and|but|until|then|so)\b/.test(before[1]);
}

/** `sentence` matches `pattern` somewhere nothing negates it. */
function hasRequest(sentence: string, pattern: RegExp): boolean {
  for (const match of sentence.matchAll(pattern)) {
    if (!isNegatedBefore(sentence, match.index)) return true;
  }
  return false;
}

function isRequested(sentences: readonly string[], patterns: readonly RegExp[]): boolean {
  return sentences.some((sentence) => patterns.some((pattern) => hasRequest(sentence, pattern)));
}

/** The maintainer's own sentences, lowercased: no quoted lines or code blocks. */
function requestSentences(commentBody: string): string[] {
  return commentBody
    .replaceAll(QUOTED_LINE, ' ')
    .replaceAll(FENCED_CODE, '\n')
    .replaceAll('`', '')
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll(ABBREVIATION, '$1')
    .replaceAll(/[ \t]+/g, ' ')
    .split(SENTENCE_BREAK)
    .map((sentence) => sentence.trim().replace(LIST_MARKER, ''));
}

/**
 * Extract action hints from a maintainer comment. Pass the whole body: a
 * request cut off by a display excerpt is lost (#2171).
 * Returns an array of hints about what the maintainer is asking for.
 */
export function extractMaintainerActionHints(
  commentBody: string | undefined,
  reviewDecision: ReviewDecision,
): MaintainerActionHint[] {
  const hints: MaintainerActionHint[] = [];

  if (reviewDecision === 'changes_requested') {
    hints.push('changes_requested');
  }

  if (!commentBody) return hints;

  const sentences = requestSentences(commentBody);
  if (isRequested(sentences, DEMO_REQUESTS)) hints.push('demo_requested');
  const isLackingTests = sentences.some((sentence) => NO_TESTS.test(sentence));
  if (isLackingTests || isRequested(sentences, TEST_REQUESTS)) hints.push('tests_requested');
  if (isRequested(sentences, DOCS_REQUESTS)) hints.push('docs_requested');

  // Asks whether a person checked the change (#2101): an automated run does not answer these.
  if (hasHumanCheckQuestion(commentBody)) {
    hints.push('human_verification_requested');
  }

  // Rebase requests.
  //
  // The `rebase` term uses a word-boundary regex so past-tense mentions like
  // "after rebasing this was fine" or "I already rebased this" don't trigger
  // a rebase_requested hint (#1057 M30). The other phrases are specific
  // enough that plain substring matching is sufficient.
  const rebase = /\brebase\b|merge conflict|out of date|behind main|behind master/;
  if (sentences.some((sentence) => rebase.test(sentence))) {
    hints.push('rebase_requested');
  }

  return hints;
}
