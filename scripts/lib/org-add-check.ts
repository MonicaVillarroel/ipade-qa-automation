// What `org:add` must know BEFORE it asks an org anything or writes a file: that the name it is about to
// give the config is one the loader will accept. The config's file name is the org's name inside the tool,
// and the loader refuses a name that is not one safe path segment. Written first and validated after, a
// refused name left a file that the next `org:add` then refused as "already exists".

import { isValidOrgId } from "@rlm/infra";

/** Names that are files of every engagement's org/ folder already: the annotated template and the placeholder. */
export const RESERVED_ORG_NAMES = ["example", "example-sandbox"];

/** Why `org` cannot name an org config, or null. */
export function orgNameRefusal(org: string): string | null {
  const valid: boolean = isValidOrgId(org);
  if (!valid) {
    return (
      `"${org.slice(0, 80)}" cannot name an org config: one path segment of letters, digits, ".", "_" or "-", ` +
      `starting with a letter or digit, at most 64 characters, no "..". It becomes the file org/<name>.json and the ` +
      `org's capture, baseline and ledger folders. Give a shorter or plainer name with --org <name>.`
    );
  }
  // Windows will not take a device name as a file name, with any extension after it: con.qa, nul.test, com1.dev.
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(org)) {
    return `"${org}" is a device name on Windows (with or without what follows the dot) and cannot name a file there. Give another name with --org <name>.`;
  }
  if (RESERVED_ORG_NAMES.includes(org.toLowerCase())) {
    return `"${org}" is the name of a file every engagement already has in org/ (the annotated template, the placeholder). Give another name with --org <name>.`;
  }
  return null;
}
