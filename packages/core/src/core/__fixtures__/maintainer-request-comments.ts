/**
 * Maintainer comments labelled with the demo, tests and docs hints they ask
 * for (#2171). The first three are from the issue; the others are made up in
 * the style of real reviews. The matcher was tuned on all but the group that
 * says otherwise.
 */

export type RequestHint = 'demo_requested' | 'tests_requested' | 'docs_requested';

/** `[hints, comment]`. */
export type LabeledRequest = readonly [hints: readonly RequestHint[], text: string];

const DEMO = 'demo_requested';
const TESTS = 'tests_requested';
const DOCS = 'docs_requested';

export const MAINTAINER_REQUESTS: readonly LabeledRequest[] = [
  [[], 'the screenshot shows the bug'],
  [[], 'the existing unit tests pass'],
  [[], 'the documentation confused me'],

  // Demo asks
  [[DEMO], 'Could you attach a short screen recording of the new flow?'],
  [[DEMO], 'Screenshots, please.'],
  [[DEMO], 'A before/after would be really helpful here.'],
  [[DEMO], 'Would love to see a video of this in action.'],
  [[DEMO], 'Can we get a gif of the animation?'],
  [[DEMO], 'Show me what the error state looks like.'],
  [[DEMO], 'This needs a screenshot in the description before I can review.'],
  [[DEMO], 'Any screenshots of the dark theme?'],
  // Demo mentions
  [[], 'As you can see in the screenshot, the padding is off.'],
  [[], 'Please fix the alignment shown in the screenshot.'],
  [[], 'Thanks for adding a screenshot, that helps.'],
  [[], 'The demo app crashes on startup with this branch.'],
  [[], 'Please add a video element with a fallback source.'],
  [[], 'No screenshots needed for this one.'],
  [[], "I'll record a demo for the release notes myself."],
  [[], 'This breaks the gif decoder.'],

  // Tests asks
  [[TESTS], 'Can you write a few unit tests for the empty case?'],
  [[TESTS], 'Tests are missing for the retry path.'],
  [[TESTS], "I can't merge this without tests."],
  [[TESTS], 'There are no tests for the parser change.'],
  [[TESTS], 'Please cover this with a regression test.'],
  [[TESTS], 'Any tests for this?'],
  [[TESTS], 'This could use some more test coverage.'],
  [[TESTS], 'Would you mind adding an integration test?'],
  // Tests mentions
  [[], 'I ran the unit tests locally and they all pass.'],
  [[], 'The test coverage report looks fine to me.'],
  [[], 'Tests pass, please squash the commits.'],
  [[], 'Thanks for adding tests!'],
  [[], 'Please fix the failing unit tests on Windows.'],
  [[], "This doesn't need tests, it's a typo fix."],
  [[], "I'll add tests for that in a follow-up."],
  [[], '> please add tests\n\nDone in the last commit, thanks.'],
  [[], 'Please add the output of the failing job.'],

  // Docs asks
  [[DOCS], 'Please update `README.md` with the new flag.'],
  [[DOCS], 'Can you document this option?'],
  [[DOCS], 'The docs should mention the new default.'],
  [[DOCS], 'Please add a docstring to this function.'],
  [[DOCS], 'This needs documentation before it can land.'],
  [[DOCS], 'Could you mention this in the docs?'],
  [[DOCS], 'Missing JSDoc on the exported type.'],
  [[DOCS], 'Is there documentation for the new endpoint?'],
  // Docs mentions
  [[], 'See the documentation for how hooks are ordered.'],
  [[], 'According to the README this is supported since v2.'],
  [[], 'The docs build is broken on main, ignore it.'],
  [[], 'You need to follow the documentation on commit messages.'],
  [[], "Don't worry about the docs, I can handle those."],
  [[], 'I read the readme twice and still like this approach.'],

  // Written after the matcher was tuned, and read right the first time
  [[TESTS], 'Could we have a unit test for this?'],
  [[TESTS], 'Needs tests.'],
  [[TESTS], 'Would be good to have a regression test here.'],
  [[DOCS], 'Please also update the docs.'],
  [[DOCS], 'Can you add a short note to the README about this?'],
  [[DEMO], 'Can you post a screenshot of the result?'],
  [[DEMO], 'Do you have a short video showing the fix?'],
  [[], 'The tests you added look great.'],
  [[], 'Looking at the docs, this is expected behaviour.'],
  [[], 'The video in the description was very helpful, thanks.'],
  [[], 'CI fails because the tests need a database.'],
  [[], 'You can remove the documentation comment, it is outdated.'],

  // Found in review
  [[TESTS], 'Can you add a test that fails without this change?'],
  [[TESTS], 'We should have a test for this.'],
  [[TESTS], 'Please make sure there are tests.'],
  [[TESTS], 'Would you mind writing a test?'],
  [[], 'We still need to test this on Windows.'],

  // Real comments quoted in the review of #2216. Two soft asks it names are still missed: a
  // test "that ... would cover both branches", and "they should be added in a first commit".
  [[], 'This could help make writing future tests more robust.'],
  [[DOCS], 'Can you add a small docstring - test looks weird'],

  // Several at once, and a mention beside an ask
  [[DEMO, TESTS], 'Please add a screenshot and unit tests for the changes.'],
  [[TESTS], 'The screenshot shows the bug is gone. Please add a test so it stays that way.'],
  [[TESTS, DOCS], '- add tests for the new branch\n- update the docs'],
];
