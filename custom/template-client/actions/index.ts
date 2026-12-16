// Every action of this engagement, under one roof: the live session (`npm run test:explore`) hands this module
// to the walker as `kit`. A test script imports the action it needs from its own file (`@actions/<name>`).
//
// Empty on purpose: an action is written from a walk of this client's own org, one page at a time, with a note
// beside it (`<name>.md`: how, why, limits). `custom/_examples/sample-actions/` holds actions learned
// on another org, to copy from; each must be walked here before a test uses it.
//
// When the first action exists, replace the line below with one `export * from "./<name>";` per action.
export {};
