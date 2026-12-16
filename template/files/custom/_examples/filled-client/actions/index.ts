// EXAMPLE of a client's actions/index.ts (a made-up client) once the first action exists. Copy the shape.
//
// Every action of the engagement under one roof: the live session (`npm run test:explore`) hands this module
// to the walker as `kit`. A test script imports the action it needs from its own file (`@actions/<name>`).
// One `export *` line per action file, added when the action has been walked on this client's org.
export * from "./browse-catalog";
