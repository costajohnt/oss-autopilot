/**
 * Maintainer review comments labeled for the `human_verification_requested`
 * hint (#2103): does the comment ask the PR author to confirm that a person
 * tested, ran, looked at or understands the change?
 *
 * Every comment was written blind: by someone given only that definition, who
 * had not seen `hasHumanCheckQuestion` or the other sets. The comments are
 * made up, in the style of real maintainers across many kinds of project.
 * Three sets were written, of 60, 80 and 100 comments.
 *
 * - {@link HUMAN_CHECK_TUNED}: the first two sets, which the matcher was
 *   then tuned on (it scored 43 of 60 and 62 of 80 on them when they were
 *   fresh), plus the 15 comments of the third set that closely resemble one
 *   of these (they share 60% or more of the shorter comment's content words;
 *   mostly stock negatives such as "Please add a unit test for the
 *   empty-array case"). The comments of #2132 at its end were not written
 *   blind: they are the issue's sentences and variations on them.
 * -{@link HUMAN_CHECK_HELD_OUT}: the other 85 comments of the third set,
 *   which nobody tuned on. The test beside the matcher states the score.
 *
 * Keep the held-out set held out. Do not read its misses to fix them one by
 * one: change the matcher for a general reason, then see where the score
 * lands, and tighten the floor in the test when it improves. If you do tune
 * on it, move it to the tuned set and have a fresh one written blind, with
 * the tuned set as a list of what not to resemble.
 */

/** `[asksForHumanCheck, comment]`. */
export type LabeledComment = readonly [asksForHumanCheck: boolean, text: string];

export const HUMAN_CHECK_TUNED: readonly LabeledComment[] = [
  [false, 'Please add a unit test covering the empty-array case.'],
  [
    true,
    'Before I merge: have you actually run this against a real Postgres 15.4 instance, or only against the mocked pool?',
  ],
  [true, 'Has this been tested at all?'],
  [
    false,
    "I pulled the branch and went through it manually on a production-like cluster this afternoon. Rolling restarts behave, the readiness probe flips when expected, and the dashboards look right. Nothing further needed from you on the verification side. Just fix the typo in the Helm values comment and I'll merge.",
  ],
  [false, "Can `user` be null at this point? `findOne` returns null on a miss and I don't see a guard."],
  [true, 'Was this tried on a physical iPhone, or just the simulator?'],
  [false, "Can you rebase onto main? There's a conflict in the lockfile, and you'll have to resolve it manually."],
  [true, "Screenshots, please. I'd like proof that somebody looked at the modal in dark mode, e.g. in Firefox 128."],
  [
    true,
    'Can you walk me through what this change does in your own words? I want to be sure you understand why the lock is released there.',
  ],
  [
    false,
    "> Did you test this manually?\n\nFor the record, answering the question above: the nightly job covers that path, so we're good.",
  ],
  [false, 'Did CI pass on the last push? I only see the lint job.'],
  [
    true,
    'Kindly test this by hand on Windows before requesting another review. Path handling there has bitten us repeatedly.',
  ],
  [
    true,
    'Thanks for the PR! One thing before approval: did you try the migration on a copy of a real database, or did you just rely on the unit tests?',
  ],
  [false, 'This will render twice because the effect depends on `props` as a whole. Depend on `props.id` instead.'],
  [
    true,
    'Please open the docs preview and check that the sidebar renders correctly at mobile widths before we land this.',
  ],
  [false, 'I ran this on my Pixel 8 this morning and the animation is smooth now. Nice work.'],
  [false, 'Have you considered a `Map` instead of the nested object? Lookups would be simpler.'],
  [true, 'Have you used this with a screen reader? VoiceOver or NVDA, either is fine.'],
  [
    true,
    'Seriously, has anyone plugged an actual USB device into a machine running this driver change? Compiling is not testing.',
  ],
  [false, 'No need to test this by hand, the snapshot tests cover it.'],
  [false, 'Could you run `cargo fmt` and push again? The formatter check is failing.'],
  [
    true,
    'Please verify on a real Android device (API 34, i.e. v14.0 or newer) that the keyboard no longer covers the input.',
  ],
  [false, 'What does the spec say about a body on a 204? I think this violates RFC 9110.'],
  [
    true,
    'CI is green, fine. But were you able to reproduce the original crash yourself and watch it go away with this patch?',
  ],
  [
    false,
    "Our PR template should probably gain a line like this:\n\n```md\n- [ ] Did you test this manually in a real browser?\n```\n\nNot part of this PR though, I'll open a separate issue.",
  ],
  [false, 'The story file is missing a default export, so the Storybook build will fail. Please fix.'],
  [
    true,
    'Could you confirm you flashed this onto an actual board and watched the LED sequence? The simulator hides timing problems like this one.',
  ],
  [true, 'Not to be rude, but do you know what this regex matches? It looks pasted in without being understood.'],
  [false, "Thanks, LGTM! I'll squash and merge once the release branch is cut."],
  [
    true,
    "I need you to confirm you've personally exercised the failover path, i.e. killed the primary and watched a replica take over.",
  ],
  [false, "Did you run the benchmark suite? I'd like to see numbers from before and after."],
  [
    true,
    'Thanks for picking this up, the refactor reads well and I like that the parser no longer allocates per token. One thing I need before approving: please confirm you ran the actual CLI against the sample configs in the repo and eyeballed the output, since the golden tests only cover two of them.',
  ],
  [true, 'Run the CLI yourself on a 2 GB input file and tell me what you see. I doubt it finishes.'],
  [false, 'Did you notice `close()` runs twice on the error path? The `finally` block already handles it.'],
  [
    false,
    "The e2e suite doesn't cover this path. Can you add a Playwright test that opens the dialog in a headless browser?",
  ],
  [
    true,
    'Would you mind checking this in Safari by hand? Our e2e suite only covers Chromium, so green checks tell me nothing here.',
  ],
  [false, 'Try it with the `--no-cache` flag; I suspect a stale layer is why the build is so slow.'],
  [
    true,
    'How was this verified? Tests pass, sure, but has anyone actually clicked through the checkout flow with a saved card?',
  ],
  [
    false,
    "Is this file edited manually or produced by the codegen script? If it's generated, the change belongs in the template.",
  ],
  [
    true,
    "Have you loaded this in an actual browser yet? From the diff I'd expect the tooltip to be clipped by the overflow container, so I'd like to hear what you saw.",
  ],
  [
    true,
    'On v2.3.1 the dropdown closed itself on first tap. Is that gone when you tap through it yourself on this branch?',
  ],
  [false, "Does the type checker complain if you drop the cast? I'd rather not keep `as any` here."],
  [false, "What's the rate limit on that endpoint? If it's 60 requests a minute we need backoff here."],
  [
    true,
    'Please confirm the fix in the running app: start the dev server, trigger the upload error, and make sure the toast shows up.',
  ],
  [
    false,
    'I tested the previous revision by hand and it deadlocked under load. I have not looked at this one yet, will get to it tomorrow.',
  ],
  [true, 'Can you say how you tested this end to end on your own machine? Not the test suite, the real binary.'],
  [false, 'Please link the docs page for this option from the changelog entry.'],
  [
    true,
    'This reads like generated code. Do you understand why the retry loop needs jitter, and have you watched it behave during a real outage?',
  ],
  [
    false,
    "Can you paste the full log from the failing job? The truncated one in the description doesn't show the stack trace.",
  ],
  [false, "Don't bother verifying on Windows yourself; our CI matrix has it covered."],
  [true, "Quick sanity question: you've booted a kernel with this patch on real hardware, right?"],
  [
    true,
    'Lint and types are happy, but that is not what I asked. Have you printed a page with this stylesheet and looked at the result?',
  ],
  [false, 'Why is the timeout hard-coded to 30 s? Targets with slow flash will need longer, so make it configurable.'],
  [false, 'Locally scoped variables would be cleaner than the module-level `let`. Otherwise fine.'],
  [
    true,
    "Let me know once you've gone through the onboarding screens manually on a tablet. I won't merge before that.",
  ],
  [
    false,
    "Long story short, we can't take a new dependency for this. Could you inline the two helper functions instead?",
  ],
  [true, 'Have you seen this working in Grafana with live data? A screenshot of the panel would do.'],
  [
    false,
    'Welcome, and thanks for your first contribution! Someone from the storage team will pick up the review this week.',
  ],
  [
    true,
    'Please try the install script on a clean VM yourself, e.g. Ubuntu 24.04, and report back whether it completes.',
  ],
  [
    true,
    "I get what the code does. What I don't know is whether you ever ran the game with this shader and looked at the water. So: did you?",
  ],
  [
    true,
    "Have you actually opened this in Safari? The sticky header used to jump on iOS 16.4 and I don't see anything here that would prevent it.",
  ],
  [false, 'Can you run `pnpm lint --fix` locally and push the result? The formatter job is failing.'],
  [false, "What happens here if `user` is null? Looks like we'd dereference it on line 42."],
  [true, 'Tested manually at all?'],
  [false, 'Looks good, thanks!'],
  [
    true,
    'CI is green, fine, but that only tells me it compiles. Has anybody flashed this onto an actual nRF52840 board and watched the LED sequence?',
  ],
  [
    true,
    'Thanks for the PR! Small nits inline. One bigger thing: could you click through the checkout flow in dark mode and tell me if the focus ring is still visible on the Pay button?',
  ],
  [
    false,
    '> Did you test this manually on a real device?\n\nAnswering the above from the other thread: that question was for the other PR, ignore it here.',
  ],
  [false, 'Have you considered using a browser-native `<dialog>` instead of this custom modal?'],
  [
    true,
    "I'm wondering whether you reproduced the original crash before the patch and then confirmed it goes away after.",
  ],
  [false, 'I tested this by hand on my Pixel 7 and it works fine, merging.'],
  [
    true,
    'You ran the migration yourself against a real Postgres 15.3 database and looked at the resulting rows, right?',
  ],
  [false, 'Please add a unit test for the empty-array case.'],
  [false, "Please don't edit the generated file by hand, change the template and rerun `make gen`."],
  [
    true,
    "Can you walk me through, in your own words, why swapping the lock order fixes the deadlock? I want to be sure you understand the change and aren't just pasting what a tool suggested.",
  ],
  [
    true,
    'Before merge:\n- squash the fixup commits\n- confirm you played through level 3 with a gamepad and the camera no longer clips through the wall\n- update the changelog',
  ],
  [
    false,
    "Could you run the full e2e suite locally before pushing again? It takes 40 minutes on CI and we're burning minutes.",
  ],
  [true, 'Kindly confirm you have tested by hand on Windows, because our runners are only Linux.'],
  [false, 'Does the spec say anything about trailing whitespace in header values? RFC 9110 section 5.5 I think.'],
  [false, "I'll pull this down and try it on my device tomorrow, then report back."],
  [false, "No need to test this manually, the snapshot tests cover it. Just rebase and we're good."],
  [
    true,
    "How does it sound with VoiceOver on? Please listen to it yourself, the axe checks don't catch reading order.",
  ],
  [
    true,
    "I'd like to hear that someone plugged in a second monitor and dragged the window across with v2.8.1 installed. Was that you?",
  ],
  [
    false,
    'Is there a benchmark showing this is faster? Run `cargo bench` on main and on your branch and post the numbers.',
  ],
  [
    true,
    'Please attach a short screen recording of the drawer opening and closing on a physical Android phone before I review further.',
  ],
  [false, 'The story for `Button` needs a new entry for the `loading` variant. Can you add one?'],
  [true, 'Not to be rude, but did a human look at the rendered docs page? The table is broken in the preview for me.'],
  [false, "What's the rate limit on that endpoint? If it's 60/min we'll blow through it with this loop."],
  [false, 'Please add a Playwright test that opens the page in a real browser and clicks the submit button.'],
  [
    true,
    'Please verify on a real cluster (kind is ok) that the pod actually gets evicted when you cordon the node, and paste what you saw.',
  ],
  [true, 'What did you observe when you ran the CLI yourself with `--dry-run` on a repo with submodules?'],
  [false, 'This page of the docs should link to the migration guide. Mind adding that?'],
  [
    false,
    'I ran this manually against staging this morning and saw the same timeout, so the bug is not in your change. Approving.',
  ],
  [
    true,
    'Do you understand why the previous implementation used a weak reference here? Please explain before we remove it.',
  ],
  [false, "Can you rebase on main? There's a conflict in `go.sum`."],
  [
    true,
    'Could you load the unpacked extension in Firefox 128 ESR and check the popup still opens. Our e2e only covers Chromium.',
  ],
  [
    true,
    'I am skeptical. Show me you ran this binary on an ARM64 machine yourself, a cross-compile succeeding proves nothing.',
  ],
  [
    false,
    '```\n$ ./manual-check.sh\nDid you test it manually? [y/N]\n```\nThis prompt in the release script is outdated, can you delete it in a follow-up?',
  ],
  [false, "Did CI pass on the Windows runner? I can't see the logs from my phone."],
  [false, 'nit: rename `tmp` to something real, like `pendingWrites`.'],
  [
    true,
    'Was this change exercised by hand on a slow connection? Throttle to 3G in devtools and watch whether the skeleton flashes.',
  ],
  [false, "Does the type checker complain if you remove the cast? I'd rather not have `as any` here."],
  [
    true,
    'Have you seen this working end to end with your own eyes, i.e. you sent a webhook from the Stripe dashboard and the order moved to paid?',
  ],
  [
    true,
    "Did anybody eyeball the Grafana dashboard after this metric rename? I'd like a confirmation from you that the panels still show data in staging.",
  ],
  [false, "You don't have to verify it yourself on Windows, I have a VM and will do it."],
  [false, 'What does this return when the screen width is exactly 768? Off-by-one between `<` and `<=` I suspect.'],
  [
    true,
    "Sorry for the delay. Code looks reasonable. Just tell me you booted the installer in a VM and got through to the desktop, and I'll merge.",
  ],
  [false, 'Could you paste the logs from the failing job? The link expired.'],
  [true, 'Is this something you checked on an actual iPad, or only in the simulator?'],
  [true, 'pls confirm u tried resizing the window below 600px by hand, the breakpoint logic looks off to me'],
  [false, 'Try `useLayoutEffect` instead of `useEffect` here, it might get rid of the extra render.'],
  [false, 'Is this covered by the existing integration tests, or do we need a new one for the retry path?'],
  [
    true,
    'Could you switch the app to Arabic yourself and tell me where the tooltip lands? A before/after screenshot would be great.',
  ],
  [false, 'The device tree binding docs say `interrupts` is required. Is that still true for rev C boards?'],
  [
    true,
    'Wondering if you have had a chance to run the pipeline by hand on the full 2024-Q3 partition and spot-check a few output rows against the source.',
  ],
  [
    false,
    'Locally the build takes 12 minutes for me now, up from 4. Is the new codegen step missing from the Turborepo cache config?',
  ],
  [
    false,
    "Please run `terraform fmt` and `tflint` yourself before pushing, I don't want to see the bot comment again.",
  ],
  [
    true,
    'Did you write this yourself and can you vouch that you know what each branch of the match does? Several PRs lately were generated and the authors could not answer questions.',
  ],
  [
    true,
    'The unit tests pass, I know. My question is another: did you start the server and call the endpoint with curl to see the 429 come back?',
  ],
  [false, 'Sorry, I manually closed this by mistake. Reopened.'],
  [
    true,
    "Please play it on a real device with haptics enabled and report how the vibration feels on the long-press; simulators can't tell us.",
  ],
  [false, 'How does this behave when two replicas apply the migration at the same time? Is there an advisory lock?'],
  [false, 'Did you regenerate the lockfile with pnpm 9? The diff has 4k lines of churn.'],
  [true, 'Has the dropdown been tried with keyboard only (Tab, arrows, Esc) by you or someone on your team?'],
  [
    true,
    'One request: open the Storybook story for `Tabs` and physically click each variant. Does the indicator animate on all of them for you?',
  ],
  [false, 'Real users on v1.x still pass a string here. Should we keep accepting both and emit a deprecation warning?'],
  [
    true,
    "I can't test on macOS. Could you install the .dmg on a clean machine and make sure Gatekeeper doesn't block the first launch?",
  ],
  [false, 'Have you run the test suite with `--race`? The data race detector usually catches this kind of thing.'],
  [true, 'Did you actually hit this bug before fixing it? Steps you used to reproduce would help me believe the fix.'],
  [false, "I'm wondering whether we should gate this behind a feature flag for one release."],
  [
    true,
    'Quick sanity question: after your change, did you try a restore from the backup it produces and check that the DB comes up?',
  ],
  [
    true,
    'Sorry for my English: you have connected the real sensor to the I2C bus and read the values, or only the simulated one is tested?',
  ],
  [false, 'This needs a changelog entry and a note in the upgrade docs, right?'],
  [false, 'Not asking you to test on every phone model. The emulator matrix in CI is enough for this change.'],
  [
    true,
    'This touches the print stylesheet. Print preview in Chrome and Firefox, please, and let me know whether the page breaks are sane.',
  ],
  [
    true,
    'Can I assume you went through the upgrade from 3.1.4 to 3.2.0-rc1 on an existing install yourself, not only a fresh one?',
  ],
  [
    false,
    '- fix the typo in the README\n- bump the minimum Node version in `engines`\n- make sure `npm test` passes on Node 18',
  ],
  [
    true,
    'Honest question: do you know what this regex does? Explain the lookbehind to me and what input you fed it by hand.',
  ],
  [
    true,
    'LGTM in principle. Before I approve, have you sat down with the game on Steam Deck and checked that the text is readable at the new scale?',
  ],
  [
    true,
    'Did you verify this manually in the admin UI with a non-superuser account? Permissions bugs love to hide there.',
  ],
  [false, 'Please add a unit test for the empty-array case.'],
  [false, 'I tested this on my Pixel 7 and it works great. Merging.'],
  [true, 'tested on a real device?'],
  [
    false,
    '> Did you test this on a real device?\n\nThat question was aimed at the previous PR, ignore it. Nothing needed from you here.',
  ],
  [false, "I'll try this on our staging cluster tomorrow and report back."],
  [false, "What happens here if `items` is `null`? Looks like we'd throw on line 42."],
  [false, 'No need to test this manually, the snapshot tests cover it. LGTM.'],
  [
    false,
    '```\n# did you test this manually?\nif not tested:\n    raise SystemExit(1)\n```\nThis block in the release script is stale, please delete it.',
  ],
  [false, 'Thanks for the contribution! Approved.'],
  [
    true,
    "Was this run on a physical iPhone or only the simulator? Haptics don't fire in the sim, so I'd like to know someone felt it.",
  ],
  [false, "Please rebase onto `main`, there's a conflict in `Cargo.lock`."],
  [false, "What's the benchmark delta? Please run `cargo bench` on both branches and post the numbers."],
  [false, 'Does the RFC say anything about trailing whitespace in the header value? I thought section 5.5 forbids it.'],
  [false, "Don't worry about verifying on Windows by hand, I have a VM and will do that myself before release."],
  [false, 'Looks good to me. Looping in the infra team for the Terraform part.'],
  // #2132: the sentences of the issue.
  [false, 'Can you use a dropdown here?'],
  [false, 'Can you open an issue for the mobile layout?'],
  [false, 'Can you check whether Windows needs the same fix?'],
  [false, 'Could you use the real path here?'],
  [false, 'Can you look at the Android implementation?'],
  [true, 'Did you actually run this code?'],
  [true, 'This looks AI generated, did you review it?'],
  [true, 'Did you verify that this works?'],
  // #2132: more of both kinds, written with the matcher in view.
  [false, 'Should we use a modal here instead?'],
  [false, 'Would you use the shared sidebar component for this?'],
  [false, 'Could you open a follow-up for the tablet breakpoint?'],
  [false, 'Can we start with the desktop layout and leave mobile for later?'],
  [false, 'Can you use the preview URL from the config instead?'],
  [false, 'Could you see if the tooltip component already supports this?'],
  [false, 'Can you check if iOS should get the same default?'],
  [false, 'Would it make sense to open the dropdown on focus?'],
  [false, 'Can you look into the Linux version of this function too?'],
  [false, 'Did you see this code path is never reached?'],
  [false, 'Could you review the comments I left on the browser module?'],
  [false, 'Can you use an actual enum here?'],
  [true, 'Have you reviewed this code yourself before opening the PR?'],
  [true, 'Did you test this code at all?'],
  [true, 'Have you confirmed that it works on Windows?'],
  [true, 'Can you check that this works in Firefox?'],
  [true, 'Did you open the page on a phone?'],
  [true, 'Could you try this on Android and tell me what you see?'],
  [true, 'Did you check that it still works after a restart?'],
  [true, 'Has anyone looked at the rendered page with this change?'],
  [true, 'This reads like model output. Have you reviewed the diff?'],
  [true, 'Can you load the preview and check the dropdown?'],
  [true, 'Did you run your code before pushing it here?'],
];

export const HUMAN_CHECK_HELD_OUT: readonly LabeledComment[] = [
  [
    true,
    'Quick sanity question before I merge: when you click through the checkout flow with this branch, does the coupon field actually keep its value after the address step?',
  ],
  [
    true,
    'Pls flash this on the actual board and report back what the LED does on brownout. I dont have the rev C hardware here.',
  ],
  [true, 'The description says "tested". Tested how? By a person, on what machine, doing what?'],
  [false, 'Have you considered using a `WeakMap` here instead? It would avoid the manual cleanup.'],
  [
    true,
    "Do you understand why swapping the order of these two passes fixes the miscompile? I'd like the explanation in your own words before we take it.",
  ],
  [false, 'Can you add a Storybook story for the disabled state?'],
  [false, 'Can you run `npm run lint` locally and push the fixes? CI is red on formatting.'],
  [false, 'Is there a rate limit on that API? I recall 100 requests per minute per token.'],
  [
    true,
    '1. Squash the fixup commits.\n2. Run the installer on a clean Windows 11 VM yourself and confirm the shortcut is created.\n3. Update the changelog.',
  ],
  [
    true,
    "Could you listen to the output on headphones and confirm the click at the loop boundary is gone? A waveform diff won't tell us that.",
  ],
  [false, 'Please regenerate the protobuf stubs with `buf generate` rather than editing them manually.'],
  [true, "You've seen this work end to end in staging with your own eyes, haven't you?"],
  [
    true,
    "On macOS, what happens when you drag the window between a retina and a non-retina display with this patch? I'm asking what you observed, not what the code should do.",
  ],
  [
    true,
    'Before this goes in I need to hear that you ran the migration against a copy of a production-sized database and watched it finish, not only against the empty test schema.',
  ],
  [false, 'This page of the docs is getting long. Split it into two?'],
  [
    true,
    "Honest question: did you write this yourself and can you walk me through what the retry loop does? The PR description doesn't match the code.",
  ],
  [
    true,
    'Switch your OS to Japanese and check the onboarding by eye, please. Pseudo-localization in CI catches overflow but not line breaks in the middle of a word.',
  ],
  [false, 'Please install the pre-commit hook (`make hooks`) so the formatter runs before every commit.'],
  [
    true,
    "Please attach a screen recording of you tabbing through the new `Combobox` in Safari. The unit tests pass but they don't exercise real focus behaviour.",
  ],
  [
    true,
    'Plug in an actual gamepad and try the remapped triggers, then report back. Our input tests mock the whole HID layer.',
  ],
  [false, 'Locally I see 3 failing tests in `test_scheduler.py`. Do they pass in CI for you?'],
  [false, 'Real numbers would be nice in the docstring example instead of `foo` and `bar`.'],
  [
    true,
    'Can you please to confirm that you tried it in real phone with Arabic language? In emulator the RTL is sometimes look fine but on phone not.',
  ],
  [false, 'Would you mind opening an issue for the Safari problem so we can track it separately?'],
  [
    true,
    'I would like you to pull a few hundred rows from the output table by hand and compare them to the source before we trust this join.',
  ],
  [
    true,
    "I'd feel better if you told me you installed the `.deb` on a fresh Ubuntu box and launched the app from the menu. Did that happen?",
  ],
  [
    true,
    'You applied this to a live cluster and watched the pods come up, right? `kubectl apply --dry-run` passing is not the same thing.',
  ],
  [false, 'Typo: `recieve` -> `receive`. Can you fix it yourself or should I push to your branch?'],
  [false, "Is the frame buffer freed when the decoder hits EOF mid-GOP? I don't see a matching `av_frame_unref`."],
  [true, 'Third time asking. Has a human being clicked the Save button with this branch checked out, yes or no?'],
  [
    true,
    "Please re-run the notebook top to bottom yourself and look at whether the confusion matrix still makes sense. I don't mean the nbval job.",
  ],
  [
    false,
    'I spent the afternoon going through this in the browser on my own laptop: created a workspace, invited a second account, revoked it, and everything behaved. So the behaviour is fine from my side. What I still want is the permission check moved out of the controller and into the policy class, plus a request spec covering the revoked-invite path.',
  ],
  [
    true,
    'Curious whether you hit this endpoint yourself with curl against a running server, or whether this is based on reading the handler. Please say which.',
  ],
  [false, 'Does mypy pass with `--strict` on this module?'],
  [
    true,
    'Please run through the dialog with VoiceOver on and describe what gets announced. axe being green tells me nothing about the reading order.',
  ],
  [
    true,
    "Is this your own code? If so, tell me in two sentences what `reconcile()` is supposed to guarantee, because I can't tell from the diff that you know.",
  ],
  [false, 'Could you bump the version in `package.json` by hand? The release script skips this package.'],
  [false, 'Does this follow the Kubernetes API conventions for condition types? `Ready` should be the last one set.'],
  [false, 'Run the e2e suite locally (`pnpm test:e2e`) before pushing again, it fails on the login spec.'],
  [
    true,
    "Two things before merge:\n\n- rename `tmp2` to something meaningful\n- tell me you actually opened the exported PDF and looked at page breaks, because I can't tell from the code",
  ],
  [
    true,
    'Rolling back matters more than rolling forward here. Did you run the `down` migration by hand on a database with data in it and check the rows afterward?',
  ],
  [false, 'Why is the device ID cast to `u16` here? The register is 32 bits wide on the newer chips.'],
  [false, 'Could you try the `--frozen-lockfile` option instead? It might fix the install step.'],
  [
    true,
    'did u actualy repro the orignal crash before the fix and then see it gone after? want to be sure were fixing the right thing',
  ],
  [false, 'Can you write an integration test that drives the real serial port emulator rather than the mock?'],
  [
    true,
    'Was the built site actually viewed in a browser? The sidebar nesting in your screenshot does not match what the config would produce, so I suspect nobody looked.',
  ],
  [false, "You don't have to try it on a phone, this code path is desktop only."],
  [
    true,
    "How long did you leave it running on the bench? If the answer is 'I didn't', I need a soak of at least an hour on real hardware before this merges, with you watching the current draw.",
  ],
  [
    true,
    'Run `tool sync --dry-run` yourself in a real Windows terminal (not the CI runner) and paste what you see, the colours matter.',
  ],
  [false, 'The preview deployment failed to build. Can you look at the Netlify log and see what broke?'],
  [
    true,
    'Scrub through the exported clip around the cut points and let me know if you see any dropped frames. ffprobe reports the right frame count either way.',
  ],
  [false, 'I played through the tutorial with this build and the camera feels much better. Nice work.'],
  [false, 'The browser support table in the README needs updating too.'],
  [
    true,
    'Explain to me, without pasting from the PR body, why the borrow checker accepted this before and rejects it now. I need to know you follow the change.',
  ],
  [
    true,
    'Can you confirm you ran `terraform apply` in a sandbox account and checked in the console that the bucket policy ended up as intended?',
  ],
  [false, 'Please update the Japanese translation file too, the key was renamed.'],
  [
    true,
    'Kindly confirm that the change has been exercised manually by you on at least one supported platform, and state which one.',
  ],
  [
    false,
    "> Please test manually on Safari before merging\n\nThat line in CONTRIBUTING is outdated, we dropped the requirement when the Playwright WebKit job landed. I'll remove it in a separate PR.",
  ],
  [true, 'wait, does this even work in an incognito window? pls try it yourself and say what happens'],
  [
    true,
    "The tests are green, fine. What I don't know is whether a person has seen the modal close on an actual iPad. Can you tell me?",
  ],
  [
    false,
    'The screen reader label should come from the `aria-label` prop, not be hardcoded. Can you thread it through?',
  ],
  [
    true,
    'Load the unpacked extension in Firefox and tell me if the popup still opens. Manifest changes like this have burned us before.',
  ],
  [false, 'We should start a discussion on the forum before changing the default. Can you kick that off?'],
  [
    false,
    'As I said in my earlier review, I already verified the fix by hand on the rev B board, so that part is settled. Only the Kconfig help text is left.',
  ],
  [
    true,
    "I'm wondering whether you reproduced the flicker on your own machine first. The issue reporter never gave us steps.",
  ],
  [
    true,
    "I'll approve once you've played through level 3 with the new collision code and can tell me the player no longer clips through the moving platforms.",
  ],
  [false, "What does `parse()` return when the input has a BOM? I can't tell from reading it."],
  [
    true,
    'The German strings look long. Open the settings screen in the running app with locale `de` and tell me whether anything is cut off.',
  ],
  [
    true,
    'Which scope or logic analyzer did you use to look at the SPI timing after this change? If you did not look, please do.',
  ],
  [
    true,
    "Can I get confirmation that you A/B'd the resampler by ear at 44.1k and 48k? Null tests pass with the old code too.",
  ],
  [false, 'Can we get a migration test that runs up and down against Postgres 14 and 16 in CI?'],
  [
    true,
    'Keyboard only, no mouse: can you get from the search box to the first result and back? Try it and let me know.',
  ],
  [
    false,
    'Does the Manifest V3 spec allow `webRequestBlocking` at all? I thought Chrome removed it for non-enterprise extensions.',
  ],
  [
    true,
    "Is this something you can explain line by line? I'm not merging 400 lines of generated parser code that the author can't reason about.",
  ],
  [
    true,
    "Happy to merge as soon as you've opened the running app yourself and posted a screenshot of the empty state.",
  ],
  [false, 'What is the plan for users on the old config format? A deprecation warning for one release, maybe?'],
  [
    true,
    'What did you see in the response when you sent a request with an expired token to a locally running instance? I want the observed status code, not the one in the test fixture.',
  ],
  [
    true,
    'Did you open the rendered notebook and eyeball the plots after this refactor? Two of the axes look swapped in the diff of the outputs.',
  ],
  [false, 'I checked it by hand in Chrome and Firefox on my end, both fine. Just waiting on the second reviewer.'],
  [
    true,
    'This is lovely work, thank you! One ask: could you spend five minutes poking at the date picker on a touch screen and tell me how it feels? I only have a laptop here.',
  ],
  [false, 'nit: prefer `const` here.'],
  [false, "A notebook cell asserting the row count isn't enough. Please add a proper pytest under `tests/pipelines/`."],
  [
    true,
    'Before I sign off: have you personally deployed this Helm chart to a kind or minikube cluster and logged into the dashboard?',
  ],
  [false, 'The screenshot in the README is 4 MB. Please compress it or link to a hosted copy.'],
  [
    true,
    'Can you read the rendered page on the deploy preview, start to finish, and confirm the tabs switch and the code samples are not clipped on a phone-width window?',
  ],
];
