// The names a client project is built on, validated ONCE, by the same rules the later steps apply.
//
// `client:new` takes a client's name and, optionally, the first org's alias. Each is used later by another
// part of the tool with its own rule: the alias reaches the Salesforce CLI's command line (`assertSafeAlias`
// in rlm-infra) and, unless `org:add --org` says otherwise, becomes the org config's NAME, which the loader
// holds to a narrower shape (`isValidOrgId`). A value accepted here and refused there fails after files
// were written. `names.contract.test.mjs` compares these rules with the engine's on the same samples.
//
// Plain ESM with no dependency: it is read before `npm ci`.

/** A client's folder under custom/: lower-case letters, digits, hyphens; 2 to 41 characters. */
export const CLIENT_NAME = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** An sf alias as the engine accepts it. */
export const SF_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,79}$/;
/** An org config's name as the loader accepts it (and no ".."). */
export const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Names the template itself ships, as a folder or as a file of org/. */
export const SHIPPED_NAMES = ["template-client", "demo-client", "example", "example-sandbox", "example-client", "template", "template-sandbox"];
/** Device names Windows will not take as a folder or file name, with or without an extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Why `name` cannot be a client's folder, or null. */
export function clientNameRefusal(name) {
  if (typeof name !== "string" || !CLIENT_NAME.test(name)) return `"${name ?? ""}" is not a usable client name: lower-case letters, digits and hyphens, 2 to 41 characters, starting with a letter or digit (it becomes the folder custom/<name>/)`;
  if (SHIPPED_NAMES.includes(name)) return `"${name}" is a name the template itself uses, never a client`;
  if (WINDOWS_RESERVED.test(name)) return `"${name}" is a device name on Windows and cannot be a folder there`;
  return null;
}

/** Why `alias` cannot be the first org's alias AND its config's name, or null. */
export function orgAliasRefusal(alias) {
  if (typeof alias !== "string" || !SF_ALIAS.test(alias)) return `"${alias ?? ""}" is not a usable sf alias: letters, digits, ".", "_", "@", "+" and "-", at most 80 characters`;
  if (!ORG_NAME.test(alias) || alias.includes("..")) return `"${alias}" is a valid sf alias but not a valid name of an org config (letters, digits, ".", "_", "-", at most 64 characters, no ".."): org:add would refuse it. Choose a plainer alias`;
  if (SHIPPED_NAMES.includes(alias.toLowerCase())) return `"${alias}" is the name of a file the template ships in org/. Choose another alias`;
  if (WINDOWS_RESERVED.test(alias)) return `"${alias}" is a device name on Windows and cannot name a file there`;
  return null;
}

/** Why `prefix` cannot be the prefix of test records, or null. One to five letters or digits, starting with a letter. */
export function prefixRefusal(prefix) {
  return typeof prefix === "string" && /^[A-Za-z][A-Za-z0-9]{0,4}$/.test(prefix) ? null : `"${prefix ?? ""}" is not a usable prefix of test records: one to five letters or digits, starting with a letter`;
}

/** Why `url` cannot be a login address, or null. */
export function loginUrlRefusal(url) {
  return typeof url === "string" && /^https:\/\/[A-Za-z0-9.-]+\/?$/.test(url) ? null : `"${url ?? ""}" is not a login address: https://<host>, nothing after it`;
}
