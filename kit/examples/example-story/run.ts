// EXAMPLE, on screen. A story test in its smallest complete form: two acceptance criteria, acts done through
// the screen with a box and a caption each, screenshots, checks with their sources, a finding that points at its
// screenshot and at the org's answer, a result sentence per criterion, a part left out and why.
// It creates nothing, so it runs on any org.
//
// Written from a walk (npm run test:explore -- start example-story), as every script is. What the walk
// showed, and which locator each act uses, is in NOTES.md beside this file.
//
// The story is invented. A real one takes its criteria word for word from the story (test.json → acceptance)
// and its expected values from the design or the org's own configuration.
import { test } from "@kit";

test(__dirname, async (run) => {
  // Read first: the sample is chosen by a query and kept as evidence. `door: "read"` shows in the report that
  // this step only read.
  const account = await run.step(
    "Choose the sample: the account changed last",
    async () => {
      const rows = await run.snap<{ Id: string; Name: string }>("sample account", "SELECT Id, Name FROM Account ORDER BY LastModifiedDate DESC LIMIT 1");
      const total = await run.snap<{ n: number }>("accounts in the org", "SELECT COUNT(Id) n FROM Account");
      run.data("Accounts the user can read", `${total[0]?.n ?? 0}`);
      if (rows[0]) run.data("Sample account", rows[0].Name);
      return rows[0];
    },
    { door: "read" },
  );

  // The browser: signed in as the connected user, video running.
  const page = await run.browser();

  await run.step("AC1 — find Accounts through the App Launcher", async () => {
    // Every act goes through run.click / run.type: the element is boxed, the caption says what is pressed,
    // the video holds for a moment, and the kit waits for the page's own calls to stop.
    await run.click(page.getByRole("button", { name: "App Launcher" }), "App Launcher");
    await run.type(page.getByPlaceholder("Search apps and items..."), "Accounts", "Search apps and items");
    await run.settled();
    const item = page.getByRole("option", { name: "Accounts", exact: true });
    // `ac` ties the check to its criterion; `source` says whose expectation it is.
    run.check("The App Launcher offers Accounts", { ac: "AC1", expected: 1, actual: await item.count(), source: "AC1 (this example's own criterion)" });
    // A result that matters is boxed before the screenshot, so the reader sees where to look
    // (`run.mark` stays for the screenshot; `run.show` boxes and holds for the video only).
    await run.mark(item, "Accounts is offered", "pass");
    await run.shot("App Launcher: the search for Accounts offers Accounts");
    await run.click(item, "Accounts");
    await page.waitForURL(/\/lightning\/o\/Account\//, { timeout: 30_000 });
    await run.settled();
    run.check("Pressing it opens the Accounts list", { ac: "AC1", expected: "/lightning/o/Account/…", actual: new URL(page.url()).pathname, ok: /^\/lightning\/o\/Account\//.test(new URL(page.url()).pathname), source: "AC1 (this example's own criterion)" });
    await run.shot("The Accounts list, opened from the App Launcher");
  });
  run.acResult("AC1", "Accounts is offered by the App Launcher's search and opens the Accounts list.");

  if (!account) {
    // A part that could not be covered is said, with the reason. It is INFO, never PASS.
    run.notRun("AC2: an account's page shows the account's name", { ac: "AC2", why: "the user can read no account in this org, and a test creates none to look at" });
    return;
  }

  await run.step(`AC2 — open the account "${account.Name}" and read its heading`, async () => {
    // A record page is opened by its address: it does not depend on the app the user happens to be in.
    await run.goto(run.recordPath("Account", account.Id));
    // Lightning keeps earlier pages in the DOM: `:visible` keeps the locator on the one on screen.
    const heading = page.locator("h1:visible").filter({ hasText: account.Name });
    run.check("The page's heading shows the account's name", { ac: "AC2", expected: 1, actual: await heading.count(), source: `AC2; the name is the org's own: query "sample account"` });
    if (await heading.count()) await run.mark(heading, "the account's name", "pass");
    await run.shot(`Account page: the heading reads ${account.Name}`);
    // A finding: one thing the reader should know, said once, FAIL or INFO, made in the step that shows it.
    // `screenshot` gives words of the caption of the screenshot that shows it; `queries` the kept queries behind it.
    // Its badge in the report jumps to this step and that screenshot; a second badge opens the org's answer.
    run.finding("The sample is the account changed last, whoever made it", {
      kind: "INFO",
      text: `Opened by address and only read: "${account.Name}". Seen on screen (the heading) and read through the API (query "sample account"). This test changes and deletes nothing, so another person's record may be looked at.`,
      screenshot: "Account page: the heading reads",
      queries: ["sample account"],
    });
  });
  run.acResult("AC2", `The page of "${account.Name}" shows that name in its heading.`);

  // What this test does not cover, and why: the report's Not tested section.
  run.notRun("The same as a seller", { why: "run as the connected user; another user's rights are a separate run (--persona)" });
});
